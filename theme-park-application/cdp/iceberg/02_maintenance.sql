-- Iceberg table maintenance, in Impala (CDW).
--
-- The streaming job commits every few minutes, which is the right latency but
-- produces many small files and one snapshot per commit. Without this, scans
-- slow down steadily and the metadata itself becomes a cost.
--
-- Run by the "Warehouse maintenance" job of the Cloudera AI project
-- (cml/warehouse_maintenance.py), which runs each statement in turn and keeps
-- going past a failure. Schedule it nightly.

USE theme_park;

-- Rewrite small files into target-sized ones (Impala 4.3+).
OPTIMIZE TABLE iot_readings;
OPTIMIZE TABLE camera_analytics;
OPTIMIZE TABLE cruise_movements;
OPTIMIZE TABLE movements;
OPTIMIZE TABLE purchases;
OPTIMIZE TABLE social_posts;
OPTIMIZE TABLE iot_anomalies;
OPTIMIZE TABLE cruise_operations;
OPTIMIZE TABLE visits;
OPTIMIZE TABLE users;
OPTIMIZE TABLE active_visitor_positions;
OPTIMIZE TABLE park_operational_state;

-- Expire snapshots older than a week; a week of time travel is kept.
ALTER TABLE iot_readings             EXECUTE expire_snapshots(now() - interval 7 days);
ALTER TABLE camera_analytics         EXECUTE expire_snapshots(now() - interval 7 days);
ALTER TABLE cruise_movements         EXECUTE expire_snapshots(now() - interval 7 days);
ALTER TABLE movements                EXECUTE expire_snapshots(now() - interval 7 days);
ALTER TABLE purchases                EXECUTE expire_snapshots(now() - interval 7 days);
ALTER TABLE social_posts             EXECUTE expire_snapshots(now() - interval 7 days);
ALTER TABLE iot_anomalies            EXECUTE expire_snapshots(now() - interval 7 days);
ALTER TABLE cruise_operations        EXECUTE expire_snapshots(now() - interval 7 days);
ALTER TABLE visits                   EXECUTE expire_snapshots(now() - interval 7 days);
ALTER TABLE users                    EXECUTE expire_snapshots(now() - interval 7 days);
ALTER TABLE active_visitor_positions EXECUTE expire_snapshots(now() - interval 7 days);
ALTER TABLE park_operational_state   EXECUTE expire_snapshots(now() - interval 7 days);

-- Statistics for join planning; the customer queries plan badly without them.
COMPUTE STATS users;
COMPUTE STATS visits;
COMPUTE STATS movements;
COMPUTE STATS purchases;
COMPUTE STATS social_posts;
COMPUTE STATS iot_readings;
COMPUTE STATS iot_devices;
COMPUTE STATS cruise_passengers;
COMPUTE STATS cruise_ships;
