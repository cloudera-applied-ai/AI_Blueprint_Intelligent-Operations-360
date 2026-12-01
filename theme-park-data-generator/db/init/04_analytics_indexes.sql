-- Indexes for the Application's analytics and ops-overview queries.
--
-- 02_indexes.sql covers the ts columns of the high-volume tables. These fill the
-- remaining gaps: filters the analytics apply on columns that are only indexed
-- as the second key of a composite (so the index cannot serve them), and the
-- MAX(ts) freshness probes the ops overview runs against every key table.
--
-- Safe to re-run against a live database: every statement is IF NOT EXISTS.
--   docker exec -i tp-postgres psql -U themepark -d themepark < db/init/04_analytics_indexes.sql

BEGIN;

-- Freshness probe and fleet position lookups. Only (ship_id, ts) existed, which
-- cannot answer MAX(ts) across ships or a ts range without a full scan.
CREATE INDEX IF NOT EXISTS idx_cruise_moves_ts         ON cruise_movements(ts);

-- Cruise issue and passenger windows filter on time alone.
CREATE INDEX IF NOT EXISTS idx_cruise_issues_ts        ON cruise_issues(ts);
CREATE INDEX IF NOT EXISTS idx_cruise_pax_embarked     ON cruise_passengers(embarked_at);

-- Visitor analytics filter on visit_date alone; idx_visits_user_date leads with
-- user_id and so cannot serve a date range.
CREATE INDEX IF NOT EXISTS idx_visits_date             ON visits(visit_date);

-- Metric series and energy rollups filter on metric and a time window.
CREATE INDEX IF NOT EXISTS idx_iot_readings_metric_ts  ON iot_readings(metric, ts);

-- The maintenance queue: unresolved alerts ordered by predicted failure.
CREATE INDEX IF NOT EXISTS idx_maintenance_open_fail   ON maintenance_alerts(predicted_fail)
    WHERE resolved_at IS NULL;

COMMIT;
