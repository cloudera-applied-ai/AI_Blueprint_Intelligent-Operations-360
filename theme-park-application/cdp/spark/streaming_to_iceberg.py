#!/usr/bin/env python3
"""
Kafka -> Iceberg: the change feed into the warehouse, via Spark Structured
Streaming. One long-running job for every table.

NiFi publishes the generator's change feed (theme-park-data-generator
src/db/change-feed.js) to one topic per table, <prefix>.<table-with-dashes>.
Each message is one row version:

    {"_op": "u" | "d", "_key": "...", "change_seq": 123, <the table's columns>}

Every micro-batch is MERGEd into the Iceberg table on the table's key:

  * only the newest version of each key in the batch is kept (largest
    change_seq), and it only replaces a stored row with a smaller change_seq,
    so redelivered or out-of-order batches change nothing;
  * "d" deletes the row (visitor positions, expired controls);
  * event tables add a predicate on their partition column, so a MERGE reads
    only the days the batch touches rather than the whole table.

Values are parsed as strings and then cast to the target column's type, which
is read from the Iceberg table itself: the DDL in cdp/iceberg/01_tables.sql is
the one schema, and a column the generator adds later is ignored until the
table has it.

Latency: the trigger is minutes on purpose. Each commit is an Iceberg snapshot
plus data files; committing every few seconds makes thousands of small files a
day. The dashboard's sub-second views come from the generator directly.

Usage (CDE sets the Iceberg catalog confs on the job):
  spark-submit \
    --packages org.apache.spark:spark-sql-kafka-0-10_2.12:3.5.1 \
    streaming_to_iceberg.py \
      --brokers broker1:9093,broker2:9093 \
      --security-protocol SASL_SSL --sasl-mechanism PLAIN \
      --truststore-pem /app/mount/env-ca.pem \
      --database theme_park --trigger "2 minutes"

The Kafka password is read from the Spark conf spark.themepark.kafka.password
(Spark redacts conf keys containing "password" in its UI) or from the
THEMEPARK_KAFKA_PASSWORD environment variable; never pass it as an argument.
"""

import argparse
import os
import sys
from datetime import datetime

from pyspark.sql import SparkSession, Window
from pyspark.sql import functions as F
from pyspark.sql.types import StringType, StructField, StructType, TimestampType

try:
    from pyspark.sql.types import TimestampNTZType
except ImportError:  # Spark < 3.4
    TimestampNTZType = None

# table -> merge key, and the partition column a MERGE can prune on (None for
# the small unpartitioned tables). Matches FEED_TABLES in the generator's
# src/db/change-feed.js and the partition specs in cdp/iceberg/01_tables.sql.
TABLES = {
    "users":                    {"key": ["user_id"],                    "partition": None},
    "visits":                   {"key": ["visit_id"],                   "partition": "created_at"},
    "weather_data":             {"key": ["weather_date"],               "partition": None},
    "iot_devices":              {"key": ["device_id"],                  "partition": None},
    "cruise_ships":             {"key": ["ship_id"],                    "partition": None},
    "movements":                {"key": ["id"],                         "partition": "ts"},
    "purchases":                {"key": ["id"],                         "partition": "ts"},
    "social_posts":             {"key": ["id"],                         "partition": "ts"},
    "iot_readings":             {"key": ["id"],                         "partition": "ts"},
    "camera_analytics":         {"key": ["id"],                         "partition": "ts"},
    "iot_anomalies":            {"key": ["id"],                         "partition": "ts"},
    "security_events":          {"key": ["id"],                         "partition": "ts"},
    "maintenance_alerts":       {"key": ["id"],                         "partition": "ts"},
    "cruise_operations":        {"key": ["id"],                         "partition": "ts"},
    "cruise_movements":         {"key": ["id"],                         "partition": "ts"},
    "cruise_issues":            {"key": ["id"],                         "partition": "ts"},
    "cruise_passengers":        {"key": ["id"],                         "partition": "embarked_at"},
    "revenue_adjustments":      {"key": ["id"],                         "partition": "ts"},
    "staff":                    {"key": ["staff_id"],                   "partition": None},
    "field_responses":          {"key": ["id"],                         "partition": "requested_at"},
    "ride_events":              {"key": ["id"],                         "partition": "ts"},
    "park_operational_state":   {"key": ["control_type", "scope_key"], "partition": None},
    "active_visitor_positions": {"key": ["user_id"],                    "partition": None},
}


def topic_for(prefix, table):
    return f"{prefix}.{table.replace('_', '-')}"


def kafka_options(args, password):
    opts = {
        "kafka.bootstrap.servers": args.brokers,
        "startingOffsets": args.starting_offsets,
        # Bound each micro-batch so a backlog (the first load is the whole
        # history) does not become one batch that times out and retries forever.
        "maxOffsetsPerTrigger": str(args.max_offsets),
        "failOnDataLoss": "false",
        "kafka.security.protocol": args.security_protocol,
    }
    if args.security_protocol.startswith("SASL"):
        if not args.sasl_username or not password:
            raise SystemExit("SASL needs --sasl-username and the password conf/env")
        module = ("org.apache.kafka.common.security.plain.PlainLoginModule"
                  if args.sasl_mechanism == "PLAIN"
                  else "org.apache.kafka.common.security.scram.ScramLoginModule")
        opts["kafka.sasl.mechanism"] = args.sasl_mechanism
        opts["kafka.sasl.jaas.config"] = (
            f'{module} required username="{args.sasl_username}" password="{password}";')
    if args.truststore_pem:
        # Kafka 2.7+ reads a PEM truststore directly; no keytool in the image.
        opts["kafka.ssl.truststore.type"] = "PEM"
        opts["kafka.ssl.truststore.location"] = args.truststore_pem
    return opts


class Merger:
    """MERGEs one micro-batch into every table it touches."""

    def __init__(self, spark, args):
        self.spark = spark
        self.catalog = args.catalog
        self.database = args.database
        self.prefix = args.topic_prefix
        self.by_topic = {topic_for(self.prefix, t): t for t in TABLES}
        self.schemas = {}

    def target(self, table):
        return f"{self.catalog}.{self.database}.{table}"

    def schema(self, table):
        if table not in self.schemas:
            self.schemas[table] = self.spark.table(self.target(table)).schema
        return self.schemas[table]

    @staticmethod
    def cast(column, data_type):
        col = F.col(column)
        if TimestampNTZType is not None and isinstance(data_type, TimestampNTZType):
            # "...Z" is UTC; the session is UTC, so this keeps the wall clock.
            return col.cast(TimestampType()).cast(data_type).alias(column)
        return col.cast(data_type).alias(column)

    def __call__(self, batch, batch_id):
        batch = batch.select("topic", F.col("value").cast("string").alias("json")).persist()
        try:
            topics = [r.topic for r in batch.select("topic").distinct().collect()]
            for topic in sorted(topics):
                table = self.by_topic.get(topic)
                if table:
                    self.merge(batch.where(F.col("topic") == topic), table, batch_id)
        finally:
            batch.unpersist()

    def merge(self, rows, table, batch_id):
        spec = TABLES[table]
        target_schema = self.schema(table)
        columns = [f.name for f in target_schema.fields]
        keys = spec["key"]

        # Everything arrives as a string and is cast to the column's type.
        parse_schema = StructType(
            [StructField("_op", StringType())]
            + [StructField(c, StringType()) for c in columns])
        parsed = (rows.select(F.from_json("json", parse_schema).alias("r")).select("r.*")
                  .select(F.col("_op"), *[self.cast(f.name, f.dataType) for f in target_schema.fields]))

        valid = F.col("_op").isin("u", "d") & F.col("change_seq").isNotNull()
        for k in keys:
            valid = valid & F.col(k).isNotNull()
        newest = Window.partitionBy(*keys).orderBy(F.col("change_seq").desc())
        latest = (parsed.where(valid)
                  .withColumn("_rank", F.row_number().over(newest))
                  .where("_rank = 1").drop("_rank")
                  .persist())
        try:
            if latest.isEmpty():
                return
            on = " AND ".join(f"t.{k} = s.{k}" for k in keys)
            part = spec["partition"]
            if part:
                lowest = latest.agg(F.min(part)).first()[0]
                if isinstance(lowest, datetime):
                    on += f" AND t.{part} >= TIMESTAMP '{lowest.strftime('%Y-%m-%d %H:%M:%S')}'"

            view = f"themepark_batch_{table}"
            latest.createOrReplaceTempView(view)
            newer = "(t.change_seq IS NULL OR s.change_seq > t.change_seq)"
            assignments = ", ".join(f"t.{c} = s.{c}" for c in columns)
            names = ", ".join(columns)
            values = ", ".join(f"s.{c}" for c in columns)
            latest.sparkSession.sql(f"""
                MERGE INTO {self.target(table)} t
                USING {view} s
                ON {on}
                WHEN MATCHED AND s._op = 'd' AND {newer} THEN DELETE
                WHEN MATCHED AND s._op = 'u' AND {newer} THEN UPDATE SET {assignments}
                WHEN NOT MATCHED AND s._op = 'u' THEN INSERT ({names}) VALUES ({values})
            """)
            print(f"[batch {batch_id}] {table}: merged", flush=True)
        finally:
            latest.unpersist()


def default_checkpoint(spark, catalog, database):
    """Beside the tables: the one location the job is known to be able to write."""
    rows = spark.sql(f"DESCRIBE TABLE EXTENDED {catalog}.{database}.users").collect()
    location = next((r.data_type for r in rows if r.col_name.strip() == "Location"), None)
    if not location:
        raise SystemExit("cannot find the users table location; pass --checkpoint")
    return location.rstrip("/").rsplit("/", 1)[0] + "/_checkpoints/themepark-stream"


def main():
    ap = argparse.ArgumentParser(description=__doc__,
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--brokers", required=True)
    ap.add_argument("--topic-prefix", default="themepark")
    ap.add_argument("--tables", default="all", help="comma-separated table names, or 'all'")
    ap.add_argument("--catalog", default="spark_catalog")
    ap.add_argument("--database", default="theme_park")
    ap.add_argument("--checkpoint", default=None,
                    help="default: _checkpoints/themepark-stream beside the tables")
    ap.add_argument("--trigger", default="2 minutes",
                    help="Iceberg commit cadence. Below ~1 minute the small-file "
                         "cost outweighs the latency gain.")
    ap.add_argument("--starting-offsets", default="earliest", choices=["latest", "earliest"])
    ap.add_argument("--max-offsets", type=int, default=200000)
    ap.add_argument("--security-protocol", default="SASL_SSL",
                    choices=["SASL_SSL", "SASL_PLAINTEXT", "SSL", "PLAINTEXT"])
    ap.add_argument("--sasl-mechanism", default="PLAIN")
    ap.add_argument("--sasl-username", default=None)
    ap.add_argument("--truststore-pem", default=None,
                    help="PEM file with the CDP environment's root CA")
    args = ap.parse_args()

    tables = sorted(TABLES) if args.tables == "all" else [t.strip() for t in args.tables.split(",")]
    unknown = [t for t in tables if t not in TABLES]
    if unknown:
        print(f"Unknown table(s): {', '.join(unknown)}; known: {', '.join(sorted(TABLES))}",
              file=sys.stderr)
        return 2

    spark = SparkSession.builder.appName("themepark-stream").getOrCreate()
    spark.sparkContext.setLogLevel("WARN")
    # Timestamps arrive as UTC and the warehouse stores UTC wall-clock time.
    spark.conf.set("spark.sql.session.timeZone", "UTC")

    password = (spark.conf.get("spark.themepark.kafka.password", None)
                or os.environ.get("THEMEPARK_KAFKA_PASSWORD"))
    checkpoint = args.checkpoint or default_checkpoint(spark, args.catalog, args.database)

    missing = [t for t in tables
               if not spark.catalog.tableExists(f"{args.catalog}.{args.database}.{t}")]
    if missing:
        print(f"Missing Iceberg tables: {', '.join(missing)} — run cdp/iceberg/01_tables.sql",
              file=sys.stderr)
        return 2

    merger = Merger(spark, args)
    query = (
        spark.readStream.format("kafka")
        .options(**kafka_options(args, password))
        .option("subscribe", ",".join(topic_for(args.topic_prefix, t) for t in tables))
        .load()
        .writeStream
        .foreachBatch(merger)
        .option("checkpointLocation", checkpoint)
        .trigger(processingTime=args.trigger)
        .queryName("themepark-stream")
        .start()
    )
    print(f"{len(tables)} tables from {args.brokers} -> {args.catalog}.{args.database} "
          f"(trigger {args.trigger}, checkpoint {checkpoint})", flush=True)
    query.awaitTermination()
    return 0


if __name__ == "__main__":
    sys.exit(main())
