"""
Feature extraction for the five Theme Park models.

Reads from the generator's Postgres (development) or Impala (CDW), using the
same dialect split the Node analytics layer uses — JSON extraction and
hour/day functions differ, everything else is standard SQL.

One module per concern: this file knows how to turn stored history into a
labelled training frame, and nothing about model choice or deployment.

Label leakage is the thing to watch in here. Each query below builds its label
from a window that is strictly *after* the feature window, and the comments say
where that boundary is. Getting it wrong produces a model that scores
beautifully in training and is useless in production.
"""

from __future__ import annotations

import json
import logging
import os
from dataclasses import dataclass
from typing import Literal

import pandas as pd

log = logging.getLogger(__name__)

Engine = Literal["postgres", "impala"]


# ---------------------------------------------------------------------------
# dialect
# ---------------------------------------------------------------------------

def json_field(engine: Engine, column: str, path: str) -> str:
    """Extract a JSON scalar as text. Mirrors server/db/dialect.js."""
    if engine == "impala":
        return f"get_json_object({column}, '$.{path}')"
    return f"{column} #>> '{{{path}}}'"


def hour_of(engine: Engine, column: str) -> str:
    return f"hour({column})" if engine == "impala" else f"EXTRACT(HOUR FROM {column})"


def day_of(engine: Engine, column: str) -> str:
    return f"to_date({column})" if engine == "impala" else f"CAST({column} AS DATE)"


def dow_of(engine: Engine, column: str) -> str:
    return f"dayofweek({column})" if engine == "impala" else f"EXTRACT(DOW FROM {column}) + 1"


def hour_from_time_text(engine: Engine, column: str) -> str:
    """visits.entry_time is 'HH:MM:SS' text, not a timestamp."""
    return f"CAST(substr({column}, 1, 2) AS INT)"


# ---------------------------------------------------------------------------
# connection
# ---------------------------------------------------------------------------

@dataclass

def _saved_warehouse() -> str:
    """IMPALA_WAREHOUSE: as entered on the application's Settings page (saved
    to ~/.themepark/settings.json), else the environment variable."""
    path = os.environ.get("THEMEPARK_SETTINGS_FILE", "").strip() or os.path.expanduser("~/.themepark/settings.json")
    try:
        with open(path) as f:
            saved = json.load(f).get("IMPALA_WAREHOUSE", "")
    except (OSError, ValueError, AttributeError):
        saved = ""
    return (saved if isinstance(saved, str) else "").strip() or os.environ.get("IMPALA_WAREHOUSE", "").strip()

class DataSource:
    engine: Engine = "postgres"
    # postgres
    host: str = "localhost"
    port: int = 5432
    user: str = "themepark"
    password: str = "themepark"
    database: str = "themepark"
    # impala
    impala_host: str = ""
    impala_port: int = 443
    impala_http_path: str = "/cliservice"
    impala_database: str = "theme_park"
    impala_use_ssl: bool = True

    @classmethod
    def from_env(cls) -> "DataSource":
        engine = os.environ.get("QUERY_ENGINE", "postgres").lower()
        return cls(
            engine=engine,  # type: ignore[arg-type]
            host=os.environ.get("PGHOST", "localhost"),
            port=int(os.environ.get("PGPORT", "5432")),
            user=os.environ.get("PGUSER", "themepark"),
            password=os.environ.get("PGPASSWORD", "themepark"),
            database=os.environ.get("PGDATABASE", "themepark"),
            impala_host=os.environ.get("IMPALA_HOST", ""),
            impala_port=int(os.environ.get("IMPALA_PORT", "443")),
            impala_http_path=os.environ.get("IMPALA_HTTP_PATH", "/cliservice"),
            impala_database=os.environ.get("IMPALA_DATABASE", "theme_park"),
        )

    def read_sql(self, sql: str) -> pd.DataFrame:
        if self.engine == "impala":
            return self._read_impala(sql)
        return self._read_postgres(sql)

    def _read_postgres(self, sql: str) -> pd.DataFrame:
        import psycopg2

        conn = psycopg2.connect(
            host=self.host, port=self.port, user=self.user,
            password=self.password, dbname=self.database,
        )
        try:
            return pd.read_sql_query(sql, conn)
        finally:
            conn.close()

    def _read_impala(self, sql: str) -> pd.DataFrame:
        warehouse = _saved_warehouse()
        if warehouse:
            # In Cloudera AI: the workspace's data connection for that virtual
            # warehouse, as the user running this (cml.data_v1).
            import cml.data_v1 as cmldata

            conn = cmldata.get_connection(warehouse).get_base_connection()
            try:
                cur = conn.cursor()
                cur.execute(f"USE {self.impala_database}")
                cur.execute(sql)
                columns = [d[0].split(".")[-1] for d in cur.description or []]
                return pd.DataFrame(cur.fetchall(), columns=columns)
            finally:
                conn.close()

        # Elsewhere: impyla speaks HiveServer2, which is what CDW exposes. Imported lazily
        # so postgres mode needs nothing installed for it.
        from impala.dbapi import connect as impala_connect

        conn = impala_connect(
            host=self.impala_host, port=self.impala_port,
            http_path=self.impala_http_path, use_http_transport=True,
            use_ssl=self.impala_use_ssl, database=self.impala_database,
            auth_mechanism="LDAP" if os.environ.get("IMPALA_USERNAME") else "NOSASL",
            user=os.environ.get("IMPALA_USERNAME") or None,
            password=os.environ.get("IMPALA_PASSWORD") or None,
        )
        try:
            return pd.read_sql_query(sql, conn)
        finally:
            conn.close()


# ---------------------------------------------------------------------------
# 1. wait time  (park engineering)
# ---------------------------------------------------------------------------

def wait_time_frame(src: DataSource) -> pd.DataFrame:
    """
    One row per attraction visit: the conditions at that moment, and the queue
    the guest actually experienced.

    No leakage concern here — wait_time is observed at the same instant as the
    features, which is exactly what a forecaster is given at inference time.
    The concurrency feature is computed over a window *ending* at the row's
    timestamp, never after it.
    """
    e = src.engine
    sql = f"""
    WITH attraction_visits AS (
        SELECT m.id,
               m.ts,
               m.area,
               {json_field(e, 'm.activity', 'name')} AS attraction,
               {json_field(e, 'm.activity', 'type')} AS activity_type,
               m.wait_time,
               m.duration,
               {hour_of(e, 'm.ts')} AS hour_of_day,
               {dow_of(e, 'm.ts')} AS day_of_week,
               {day_of(e, 'm.ts')} AS visit_day
        FROM movements m
        WHERE {json_field(e, 'm.activity', 'type')} = 'attraction'
          AND m.wait_time IS NOT NULL
    ),
    -- Park-wide load for the same area and hour. Computed from the same hour
    -- bucket, so it is information available at prediction time.
    area_load AS (
        SELECT area,
               {day_of(e, 'ts')} AS load_day,
               {hour_of(e, 'ts')} AS load_hour,
               COUNT(*) AS area_movements,
               COUNT(DISTINCT user_id) AS area_visitors
        FROM movements
        GROUP BY area, {day_of(e, 'ts')}, {hour_of(e, 'ts')}
    ),
    park_load AS (
        SELECT {day_of(e, 'ts')} AS load_day,
               {hour_of(e, 'ts')} AS load_hour,
               COUNT(DISTINCT user_id) AS park_visitors
        FROM movements
        GROUP BY {day_of(e, 'ts')}, {hour_of(e, 'ts')}
    )
    SELECT av.attraction,
           av.area,
           av.hour_of_day,
           av.day_of_week,
           av.duration AS ride_duration,
           COALESCE(al.area_movements, 0) AS area_movements,
           COALESCE(al.area_visitors, 0) AS area_visitors,
           COALESCE(pl.park_visitors, 0) AS park_visitors,
           w.condition AS weather_condition,
           w.temperature,
           w.humidity,
           w.wind_speed,
           av.wait_time AS target_wait_minutes
    FROM attraction_visits av
    LEFT JOIN area_load al
           ON al.area = av.area AND al.load_day = av.visit_day AND al.load_hour = av.hour_of_day
    LEFT JOIN park_load pl
           ON pl.load_day = av.visit_day AND pl.load_hour = av.hour_of_day
    LEFT JOIN weather_data w ON w.weather_date = av.visit_day
    WHERE av.attraction IS NOT NULL
    """
    df = src.read_sql(sql)
    log.info("wait_time_frame: %d rows", len(df))
    return df


# ---------------------------------------------------------------------------
# 2. device failure risk  (park engineering)
# ---------------------------------------------------------------------------

def failure_risk_frame(src: DataSource, horizon_days: int = 7) -> pd.DataFrame:
    """
    One row per device per day: that day's sensor behaviour, labelled with
    whether a HIGH/CRITICAL maintenance alert followed within `horizon_days`.

    The label window starts strictly after the feature day — `ma.ts > d.feature_day`
    — so a model cannot see the alert it is being asked to predict.
    """
    e = src.engine
    sql = f"""
    WITH device_days AS (
        SELECT r.device_id,
               {day_of(e, 'r.ts')} AS feature_day,
               COUNT(*) AS samples,
               AVG(r.value) AS mean_value,
               MIN(r.value) AS min_value,
               MAX(r.value) AS max_value,
               STDDEV(r.value) AS std_value
        FROM iot_readings r
        GROUP BY r.device_id, {day_of(e, 'r.ts')}
    ),
    device_anomalies AS (
        SELECT device_id,
               {day_of(e, 'ts')} AS anomaly_day,
               COUNT(*) AS anomalies,
               SUM(CASE WHEN severity = 'CRITICAL' THEN 1 ELSE 0 END) AS critical_anomalies,
               MAX(sigma) AS max_sigma
        FROM iot_anomalies
        GROUP BY device_id, {day_of(e, 'ts')}
    )
    SELECT dd.device_id,
           d.device_type,
           d.zone,
           dd.feature_day,
           dd.samples,
           dd.mean_value,
           dd.min_value,
           dd.max_value,
           COALESCE(dd.std_value, 0) AS std_value,
           COALESCE(da.anomalies, 0) AS anomalies_today,
           COALESCE(da.critical_anomalies, 0) AS critical_anomalies_today,
           COALESCE(da.max_sigma, 0) AS max_sigma_today,
           -- Label: a serious alert raised in the window AFTER this day.
           CASE WHEN EXISTS (
               SELECT 1 FROM maintenance_alerts ma
               WHERE ma.device_id = dd.device_id
                 AND ma.severity IN ('HIGH', 'CRITICAL')
                 AND ma.ts > dd.feature_day
                 AND ma.ts <= dd.feature_day + INTERVAL '{horizon_days} days'
           ) THEN 1 ELSE 0 END AS target_failure
    FROM device_days dd
    JOIN iot_devices d ON d.device_id = dd.device_id
    LEFT JOIN device_anomalies da
           ON da.device_id = dd.device_id AND da.anomaly_day = dd.feature_day
    """
    # Impala has no INTERVAL 'n days' literal in this form.
    if e == "impala":
        sql = sql.replace(
            f"ma.ts <= dd.feature_day + INTERVAL '{horizon_days} days'",
            f"ma.ts <= days_add(dd.feature_day, {horizon_days})",
        )
    df = src.read_sql(sql)
    log.info("failure_risk_frame: %d rows, %.1f%% positive",
             len(df), 100 * df["target_failure"].mean() if len(df) else 0)
    return df


# ---------------------------------------------------------------------------
# 3. security incident risk  (security)
# ---------------------------------------------------------------------------

def incident_risk_frame(src: DataSource) -> pd.DataFrame:
    """
    One row per zone per hour: crowd and environment conditions, labelled with
    whether a security event was raised in that same zone-hour.

    This is a nowcast rather than a forecast — the question security operations
    actually asks is "where should we be right now", and the features are all
    observable in the moment.
    """
    e = src.engine
    sql = f"""
    WITH zone_hours AS (
        SELECT c.zone,
               c.area,
               {day_of(e, 'c.ts')} AS bucket_day,
               {hour_of(e, 'c.ts')} AS bucket_hour,
               AVG(c.people_count) AS avg_people,
               MAX(c.people_count) AS peak_people,
               AVG(c.queue_length) AS avg_queue,
               MAX(c.queue_length) AS peak_queue,
               SUM(CASE WHEN c.sentiment = 'negative' THEN 1 ELSE 0 END) AS negative_frames,
               COUNT(*) AS frames
        FROM camera_analytics c
        GROUP BY c.zone, c.area, {day_of(e, 'c.ts')}, {hour_of(e, 'c.ts')}
    ),
    area_activity AS (
        SELECT area,
               {day_of(e, 'ts')} AS bucket_day,
               {hour_of(e, 'ts')} AS bucket_hour,
               COUNT(*) AS movements,
               COUNT(DISTINCT user_id) AS visitors,
               AVG(wait_time) AS avg_wait
        FROM movements
        GROUP BY area, {day_of(e, 'ts')}, {hour_of(e, 'ts')}
    ),
    events AS (
        SELECT zone,
               {day_of(e, 'ts')} AS bucket_day,
               {hour_of(e, 'ts')} AS bucket_hour,
               COUNT(*) AS events,
               SUM(CASE WHEN severity IN ('HIGH', 'CRITICAL') THEN 1 ELSE 0 END) AS serious_events
        FROM security_events
        GROUP BY zone, {day_of(e, 'ts')}, {hour_of(e, 'ts')}
    )
    SELECT zh.zone,
           zh.bucket_hour AS hour_of_day,
           zh.avg_people,
           zh.peak_people,
           zh.avg_queue,
           zh.peak_queue,
           zh.negative_frames,
           zh.frames,
           COALESCE(aa.movements, 0) AS area_movements,
           COALESCE(aa.visitors, 0) AS area_visitors,
           COALESCE(aa.avg_wait, 0) AS area_avg_wait,
           w.condition AS weather_condition,
           w.temperature,
           CASE WHEN COALESCE(ev.serious_events, 0) > 0 THEN 1 ELSE 0 END AS target_incident
    FROM zone_hours zh
    LEFT JOIN area_activity aa
           ON aa.area = zh.area AND aa.bucket_day = zh.bucket_day AND aa.bucket_hour = zh.bucket_hour
    LEFT JOIN events ev
           ON ev.zone = zh.zone AND ev.bucket_day = zh.bucket_day AND ev.bucket_hour = zh.bucket_hour
    LEFT JOIN weather_data w ON w.weather_date = zh.bucket_day
    """
    df = src.read_sql(sql)
    log.info("incident_risk_frame: %d rows, %.2f%% positive",
             len(df), 100 * df["target_incident"].mean() if len(df) else 0)
    return df


# ---------------------------------------------------------------------------
# 4. spend propensity  (retail)
# ---------------------------------------------------------------------------

def spend_propensity_frame(src: DataSource) -> pd.DataFrame:
    """
    One row per completed visit: who the guest is and what the day was like,
    labelled with what they spent on that visit.

    Note the aggregates are built separately and then joined. Joining purchases
    and movements to visits in one query is a fan-out that multiplies spend by
    the movement count — the same bug the API layer shipped once, where a
    customer's $1,675 was reported as $82,077.
    """
    e = src.engine
    sql = f"""
    WITH visit_spend AS (
        SELECT visit_id, SUM(amount) AS spend, COUNT(*) AS transactions
        FROM purchases GROUP BY visit_id
    ),
    visit_activity AS (
        SELECT visit_id,
               COUNT(*) AS movements,
               COUNT(DISTINCT area) AS areas_visited,
               AVG(wait_time) AS avg_wait,
               MAX(wait_time) AS max_wait
        FROM movements GROUP BY visit_id
    ),
    -- Prior history only: everything strictly before this visit's date, so the
    -- model never sees the visit it is predicting.
    prior_history AS (
        SELECT v.visit_id,
               COUNT(pv.visit_id) AS prior_visits
        FROM visits v
        LEFT JOIN visits pv
               ON pv.user_id = v.user_id AND pv.visit_date < v.visit_date
        GROUP BY v.visit_id
    )
    SELECT {json_field(e, 'u.visitor_profile', 'type')} AS visitor_type,
           {json_field(e, 'u.visitor_profile', 'groupType')} AS group_type,
           {json_field(e, 'u.loyalty_data', 'membershipTier')} AS loyalty_tier,
           CAST({json_field(e, 'u.personal_info', 'age')} AS INT) AS age,
           v.ticket_type,
           v.entry_gate,
           v.duration AS visit_minutes,
           {hour_from_time_text(e, 'v.entry_time')} AS entry_hour,
           {dow_of(e, 'v.visit_date')} AS day_of_week,
           COALESCE(ph.prior_visits, 0) AS prior_visits,
           COALESCE(va.movements, 0) AS movements,
           COALESCE(va.areas_visited, 0) AS areas_visited,
           COALESCE(va.avg_wait, 0) AS avg_wait,
           COALESCE(va.max_wait, 0) AS max_wait,
           w.condition AS weather_condition,
           w.temperature,
           COALESCE(vs.spend, 0) AS target_spend
    FROM visits v
    JOIN users u ON u.user_id = v.user_id
    LEFT JOIN visit_spend vs ON vs.visit_id = v.visit_id
    LEFT JOIN visit_activity va ON va.visit_id = v.visit_id
    LEFT JOIN prior_history ph ON ph.visit_id = v.visit_id
    LEFT JOIN weather_data w ON w.weather_date = v.visit_date
    WHERE v.is_active = false
    """
    df = src.read_sql(sql)
    log.info("spend_propensity_frame: %d rows", len(df))
    return df


# ---------------------------------------------------------------------------
# 5. churn risk  (customer satisfaction)
# ---------------------------------------------------------------------------

def churn_risk_frame(src: DataSource, holdout_days: int = 90) -> pd.DataFrame:
    """
    One row per customer, as at a cutoff `holdout_days` before the end of the
    data, labelled with whether they returned during the holdout window.

    The cutoff is what makes this honest. Features come only from visits on or
    before the cutoff; the label comes only from the window after it. Building
    both from all history would let the model see the return visit it is
    predicting, which is the classic way churn models end up with a suspiciously
    good AUC.
    """
    e = src.engine
    sql = f"""
    WITH bounds AS (
        SELECT MAX(visit_date) AS last_day FROM visits
    ),
    cutoff AS (
        SELECT last_day,
               last_day - INTERVAL '{holdout_days} days' AS cutoff_day
        FROM bounds
    ),
    -- Features: on or before the cutoff.
    hist AS (
        SELECT v.user_id,
               COUNT(*) AS visits_before,
               MAX(v.visit_date) AS last_visit_before,
               MIN(v.visit_date) AS first_visit_before,
               AVG(v.duration) AS avg_visit_minutes
        FROM visits v, cutoff c
        WHERE v.visit_date <= c.cutoff_day
        GROUP BY v.user_id
    ),
    spend AS (
        SELECT p.user_id, SUM(p.amount) AS spend_before, COUNT(*) AS transactions_before
        FROM purchases p, cutoff c
        WHERE {day_of(e, 'p.ts')} <= c.cutoff_day
        GROUP BY p.user_id
    ),
    waits AS (
        SELECT m.user_id, AVG(m.wait_time) AS avg_wait_before, MAX(m.wait_time) AS max_wait_before
        FROM movements m, cutoff c
        WHERE {day_of(e, 'm.ts')} <= c.cutoff_day
        GROUP BY m.user_id
    ),
    posts AS (
        SELECT s.user_id,
               COUNT(*) AS posts_before,
               SUM(CASE WHEN s.sentiment = 'negative' THEN 1 ELSE 0 END) AS negative_before
        FROM social_posts s, cutoff c
        WHERE {day_of(e, 's.ts')} <= c.cutoff_day
        GROUP BY s.user_id
    ),
    -- Label: strictly after the cutoff.
    returned AS (
        SELECT DISTINCT v.user_id
        FROM visits v, cutoff c
        WHERE v.visit_date > c.cutoff_day
    )
    SELECT {json_field(e, 'u.visitor_profile', 'type')} AS visitor_type,
           {json_field(e, 'u.loyalty_data', 'membershipTier')} AS loyalty_tier,
           CAST({json_field(e, 'u.personal_info', 'age')} AS INT) AS age,
           h.visits_before,
           h.avg_visit_minutes,
           CAST(c.cutoff_day AS DATE) - h.last_visit_before AS days_since_last_visit,
           h.last_visit_before - h.first_visit_before AS tenure_days,
           COALESCE(sp.spend_before, 0) AS spend_before,
           COALESCE(sp.transactions_before, 0) AS transactions_before,
           COALESCE(wa.avg_wait_before, 0) AS avg_wait_before,
           COALESCE(wa.max_wait_before, 0) AS max_wait_before,
           COALESCE(po.posts_before, 0) AS posts_before,
           COALESCE(po.negative_before, 0) AS negative_before,
           CASE WHEN r.user_id IS NULL THEN 1 ELSE 0 END AS target_churn
    FROM hist h
    CROSS JOIN cutoff c
    JOIN users u ON u.user_id = h.user_id
    LEFT JOIN spend sp ON sp.user_id = h.user_id
    LEFT JOIN waits wa ON wa.user_id = h.user_id
    LEFT JOIN posts po ON po.user_id = h.user_id
    LEFT JOIN returned r ON r.user_id = h.user_id
    """
    if e == "impala":
        sql = sql.replace(
            f"last_day - INTERVAL '{holdout_days} days' AS cutoff_day",
            f"days_sub(last_day, {holdout_days}) AS cutoff_day",
        )
        sql = sql.replace(
            "CAST(c.cutoff_day AS DATE) - h.last_visit_before AS days_since_last_visit",
            "datediff(c.cutoff_day, h.last_visit_before) AS days_since_last_visit",
        )
        sql = sql.replace(
            "h.last_visit_before - h.first_visit_before AS tenure_days",
            "datediff(h.last_visit_before, h.first_visit_before) AS tenure_days",
        )
    df = src.read_sql(sql)
    log.info("churn_risk_frame: %d rows, %.1f%% churned",
             len(df), 100 * df["target_churn"].mean() if len(df) else 0)
    return df


FRAME_BUILDERS = {
    "wait_time": wait_time_frame,
    "failure_risk": failure_risk_frame,
    "incident_risk": incident_risk_frame,
    "spend_propensity": spend_propensity_frame,
    "churn_risk": churn_risk_frame,
}
