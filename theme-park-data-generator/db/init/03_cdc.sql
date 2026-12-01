-- Logical replication setup, from when NiFi read Postgres directly.
--
-- Unused: Postgres is not reachable from the cluster, so NiFi pulls the
-- generator's /api/export change feed instead (src/db/change-feed.js). Kept
-- because existing databases already have it and nothing is gained by
-- diverging new ones; a publication without a slot holds no WAL.
--
-- Per the plan, tables split by shape:
--   CDC (here)            — tables that receive UPDATEs, which an incremental
--                           timestamp query would silently miss.
--   Incremental query     — append-only, high-volume: movements, purchases,
--                           social_posts, iot_readings. NiFi uses
--                           QueryDatabaseTableRecord on created_at instead.
--
-- Requires wal_level=logical, set via the postgres command in docker-compose.yml.

BEGIN;

-- REPLICA IDENTITY FULL so UPDATE/DELETE events carry old values, not just the key.
-- Without this, NiFi sees the new row but cannot tell what changed.
ALTER TABLE users                   REPLICA IDENTITY FULL;
ALTER TABLE visits                  REPLICA IDENTITY FULL;
ALTER TABLE park_operational_state  REPLICA IDENTITY FULL;
ALTER TABLE active_visitor_positions REPLICA IDENTITY FULL;
ALTER TABLE park_state              REPLICA IDENTITY FULL;

COMMIT;

-- CREATE PUBLICATION is not transactional in all PG versions; keep it separate.
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_publication WHERE pubname = 'themepark_cdc') THEN
        CREATE PUBLICATION themepark_cdc FOR TABLE
            users,
            visits,
            park_operational_state,
            active_visitor_positions,
            park_state;
    END IF;
END $$;

-- A replication slot is created by the consumer (NiFi / Debezium) on connect rather
-- than here, so that a slot is never left behind holding WAL when nothing consumes it.
-- To create one manually for testing:
--   SELECT pg_create_logical_replication_slot('themepark_slot', 'pgoutput');
-- And to inspect lag:
--   SELECT slot_name, active, pg_size_pretty(
--              pg_wal_lsn_diff(pg_current_wal_lsn(), confirmed_flush_lsn)) AS lag
--   FROM pg_replication_slots;
