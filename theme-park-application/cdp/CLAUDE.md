# cdp/

The ingest pipeline: generator change feed -> NiFi (DataFlow) -> Kafka -> Spark
(CDE) -> Iceberg -> Impala (CDW), as reference material. The running
application does not deploy or use it: the Cloudera services are mock
connectors (`server/services/cloudera-platform.js`) and the analytics read the
generator's read-only SQL endpoint. The deploy scripts that used to live in
`cml/` are in git history before the Operations 360 change. Keep these files in
step with the generator's exported tables all the same, so the pipeline stays
a working description of the architecture.

- `nifi/build_flow.py` generates `nifi/flow-definition.json`. Edit the builder
  and regenerate; `--check` fails when the JSON is stale. Property names are
  NiFi 2.x's, verified against a live NiFi 2.6.0.
- `kafka/topics.md` is the message contract: one topic per exported table, one
  JSON row version per message (`_op`, `_key`, `change_seq`).
- `spark/streaming_to_iceberg.py` is one long-running job for every topic. It
  MERGEs each micro-batch on the table key, keeping the largest `change_seq`;
  `_op = 'd'` deletes. Its `TABLES` must cover every table the generator
  exports (the deploy job checks this).
- `iceberg/01_tables.sql` is the one schema: the Spark job reads column types
  from the tables. Columns must match the generator's Postgres columns by name.
  Every table has `change_seq`. `02_maintenance.sql` runs nightly from the
  "Warehouse maintenance" job.

Three things keep the pipeline correct and are easy to break:

1. **The feed horizon.** The generator only exports rows whose transaction is
   older than every running transaction. A plain timestamp or sequence cursor
   loses rows that commit late.
2. **Newest wins by `change_seq`, never by arrival.** Redelivery and replays
   are normal: `POST /api/export/reset` re-sends everything, and the tables must
   not change.
3. **Partition pruning in the MERGE.** Event tables add `t.<partition column> >=
   <batch minimum>` to the join. Without it, every micro-batch scans the whole
   table. That is only correct because those columns never change after insert.

Tested end to end locally (Postgres, generator, NiFi 2.6.0, Kafka 3.8, Spark
3.5.1 + Iceberg 1.6.1, a Hadoop catalog). Postgres and Iceberg matched exactly,
by count and `change_seq` sum, after updates, deletes and a full replay. Not
yet run against DataFlow, CDE or CDW themselves.
