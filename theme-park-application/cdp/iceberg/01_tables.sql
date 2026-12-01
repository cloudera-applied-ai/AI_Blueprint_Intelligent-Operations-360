-- Iceberg tables for the theme park warehouse.
--
-- Run in Impala (CDW). These mirror the generator's Postgres schema with three
-- deliberate differences:
--
--   1. JSON columns become STRING. Impala has no JSON type; extraction uses
--      get_json_object(), which is what server/db/dialect.js emits when
--      QUERY_ENGINE=impala.
--   2. Event tables are partitioned by day. Every analytics query filters on a
--      timestamp cutoff, so day partitioning is what makes those filters prune.
--   3. No foreign keys. Iceberg does not enforce them; referential integrity is
--      guaranteed upstream by Postgres and asserted by the generator's
--      verify-dataset.
--
-- Partition choice: DAY on the event tables, unpartitioned on the small
-- dimension tables. Hour partitioning would produce ~8,760 partitions a year per
-- table with only a few thousand rows each — the small-file problem that makes
-- Impala slower, not faster.

CREATE DATABASE IF NOT EXISTS theme_park;
USE theme_park;

-- ---------------------------------------------------------------------------
-- Dimensions (small, unpartitioned)
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS users (
    user_id         STRING,
    personal_info   STRING,   -- JSON
    social_networks STRING,   -- JSON
    visitor_profile STRING,   -- JSON
    loyalty_data    STRING,   -- JSON
    social_posts    STRING,   -- JSON
    is_active       BOOLEAN,
    created_at      TIMESTAMP,
    updated_at      TIMESTAMP,
    change_seq      BIGINT    -- change-feed version: newest wins (cdp/kafka/topics.md)
)
STORED BY ICEBERG
TBLPROPERTIES ('format-version' = '2');

CREATE TABLE IF NOT EXISTS visits (
    visit_id    STRING,
    user_id     STRING,
    visit_date  DATE,
    entry_time  STRING,
    exit_time   STRING,
    duration    INT,
    entry_gate  STRING,
    ticket_type STRING,
    weather     STRING,   -- JSON
    is_active   BOOLEAN,
    created_at  TIMESTAMP,
    updated_at  TIMESTAMP,
    change_seq      BIGINT    -- change-feed version: newest wins (cdp/kafka/topics.md)
)
PARTITIONED BY SPEC (DAY(created_at))
STORED BY ICEBERG
TBLPROPERTIES ('format-version' = '2');

CREATE TABLE IF NOT EXISTS weather_data (
    weather_date    DATE,
    condition       STRING,
    temperature     INT,
    humidity        INT,
    wind_speed      INT,
    visibility      DOUBLE,
    uv_index        INT,
    hourly_forecast STRING,   -- JSON
    created_at      TIMESTAMP,
    change_seq      BIGINT    -- change-feed version: newest wins (cdp/kafka/topics.md)
)
STORED BY ICEBERG
TBLPROPERTIES ('format-version' = '2');

CREATE TABLE IF NOT EXISTS iot_devices (
    device_id    STRING,
    device_type  STRING,
    zone         STRING,
    area         STRING,   -- NULL for devices outside guest-facing areas
    location     STRING,
    status       STRING,
    metadata     STRING,   -- JSON
    installed_at TIMESTAMP,
    last_seen_at TIMESTAMP,
    change_seq      BIGINT    -- change-feed version: newest wins (cdp/kafka/topics.md)
)
STORED BY ICEBERG
TBLPROPERTIES ('format-version' = '2');

CREATE TABLE IF NOT EXISTS cruise_ships (
    ship_id     STRING,
    ship_name   STRING,
    cruise_line STRING,
    tonnage     DOUBLE,
    passengers  DOUBLE,
    length_m    DOUBLE,
    cabins      DOUBLE,
    crew        DOUBLE,
    attributes  STRING,   -- JSON
    created_at  TIMESTAMP,
    change_seq      BIGINT    -- change-feed version: newest wins (cdp/kafka/topics.md)
)
STORED BY ICEBERG
TBLPROPERTIES ('format-version' = '2');

-- ---------------------------------------------------------------------------
-- Events (high volume, day-partitioned)
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS movements (
    id         STRING,
    visit_id   STRING,
    user_id    STRING,
    ts         TIMESTAMP,
    area       STRING,
    activity   STRING,   -- JSON
    duration   INT,
    wait_time  INT,
    created_at TIMESTAMP,
    change_seq      BIGINT    -- change-feed version: newest wins (cdp/kafka/topics.md)
)
PARTITIONED BY SPEC (DAY(ts))
STORED BY ICEBERG
TBLPROPERTIES (
    'format-version' = '2',
    -- Targets roughly 128 MB files; the streaming job commits every few minutes,
    -- so compaction matters here more than anywhere else.
    'write.target-file-size-bytes' = '134217728'
);

CREATE TABLE IF NOT EXISTS purchases (
    id              STRING,
    visit_id        STRING,
    user_id         STRING,
    ts              TIMESTAMP,
    purchase_type   STRING,
    location        STRING,
    items           STRING,   -- JSON
    amount          DECIMAL(10,2),
    payment_method  STRING,
    weather_related BOOLEAN,
    created_at      TIMESTAMP,
    change_seq      BIGINT    -- change-feed version: newest wins (cdp/kafka/topics.md)
)
PARTITIONED BY SPEC (DAY(ts))
STORED BY ICEBERG
TBLPROPERTIES ('format-version' = '2', 'write.target-file-size-bytes' = '134217728');

CREATE TABLE IF NOT EXISTS social_posts (
    id           STRING,
    user_id      STRING,
    platform     STRING,
    username     STRING,
    content      STRING,
    sentiment    STRING,
    ts           TIMESTAMP,
    likes        INT,
    shares       INT,
    current_area STRING,
    weather      STRING,
    created_at   TIMESTAMP,
    change_seq      BIGINT    -- change-feed version: newest wins (cdp/kafka/topics.md)
)
PARTITIONED BY SPEC (DAY(ts))
STORED BY ICEBERG
TBLPROPERTIES ('format-version' = '2');

CREATE TABLE IF NOT EXISTS iot_readings (
    id          BIGINT,
    device_id   STRING,
    device_type STRING,
    zone        STRING,
    area        STRING,
    ts          TIMESTAMP,
    metric      STRING,
    value       DOUBLE,
    unit        STRING,
    payload     STRING,   -- JSON
    created_at  TIMESTAMP,
    change_seq      BIGINT    -- change-feed version: newest wins (cdp/kafka/topics.md)
)
PARTITIONED BY SPEC (DAY(ts))
STORED BY ICEBERG
TBLPROPERTIES (
    'format-version' = '2',
    -- The highest-volume table by an order of magnitude: ~1,500 rows/minute at
    -- a 60s sampling interval across 64 devices.
    'write.target-file-size-bytes' = '268435456'
);

CREATE TABLE IF NOT EXISTS camera_analytics (
    id            STRING,
    device_id     STRING,
    zone          STRING,
    area          STRING,
    ts            TIMESTAMP,
    people_count  INT,
    dwell_seconds INT,
    queue_length  INT,
    sentiment     STRING,
    demographics  STRING,   -- JSON
    created_at    TIMESTAMP,
    change_seq      BIGINT    -- change-feed version: newest wins (cdp/kafka/topics.md)
)
PARTITIONED BY SPEC (DAY(ts))
STORED BY ICEBERG
TBLPROPERTIES ('format-version' = '2');

CREATE TABLE IF NOT EXISTS iot_anomalies (
    id           STRING,
    device_id    STRING,
    area         STRING,
    ts           TIMESTAMP,
    anomaly_type STRING,
    severity     STRING,
    metric       STRING,
    observed     DOUBLE,
    expected     DOUBLE,
    sigma        DOUBLE,
    details      STRING,   -- JSON
    resolved_at  TIMESTAMP,
    created_at   TIMESTAMP,
    change_seq      BIGINT    -- change-feed version: newest wins (cdp/kafka/topics.md)
)
PARTITIONED BY SPEC (DAY(ts))
STORED BY ICEBERG
TBLPROPERTIES ('format-version' = '2');

CREATE TABLE IF NOT EXISTS security_events (
    id          STRING,
    zone        STRING,
    area        STRING,
    ts          TIMESTAMP,
    event_type  STRING,
    severity    STRING,
    description STRING,
    details     STRING,
    resolved_at TIMESTAMP,
    created_at  TIMESTAMP,
    change_seq      BIGINT    -- change-feed version: newest wins (cdp/kafka/topics.md)
)
PARTITIONED BY SPEC (DAY(ts))
STORED BY ICEBERG
TBLPROPERTIES ('format-version' = '2');

CREATE TABLE IF NOT EXISTS maintenance_alerts (
    id             STRING,
    device_id      STRING,
    attraction     STRING,
    area           STRING,
    ts             TIMESTAMP,
    alert_type     STRING,
    severity       STRING,
    predicted_fail TIMESTAMP,
    confidence     DOUBLE,
    details        STRING,
    resolved_at    TIMESTAMP,
    created_at     TIMESTAMP,
    change_seq      BIGINT    -- change-feed version: newest wins (cdp/kafka/topics.md)
)
PARTITIONED BY SPEC (DAY(ts))
STORED BY ICEBERG
TBLPROPERTIES ('format-version' = '2');

CREATE TABLE IF NOT EXISTS cruise_operations (
    id              STRING,
    ship_id         STRING,
    ts              TIMESTAMP,
    status          STRING,
    occupancy_pct   DOUBLE,
    satisfaction    DOUBLE,
    revenue         DECIMAL(12,2),
    fuel_efficiency DOUBLE,
    details         STRING,
    created_at      TIMESTAMP,
    change_seq      BIGINT    -- change-feed version: newest wins (cdp/kafka/topics.md)
)
PARTITIONED BY SPEC (DAY(ts))
STORED BY ICEBERG
TBLPROPERTIES ('format-version' = '2');

CREATE TABLE IF NOT EXISTS cruise_movements (
    id          BIGINT,
    ship_id     STRING,
    ts          TIMESTAMP,
    latitude    DOUBLE,
    longitude   DOUBLE,
    heading     DOUBLE,
    speed_knots DOUBLE,
    destination STRING,
    created_at  TIMESTAMP,
    change_seq      BIGINT    -- change-feed version: newest wins (cdp/kafka/topics.md)
)
PARTITIONED BY SPEC (DAY(ts))
STORED BY ICEBERG
TBLPROPERTIES ('format-version' = '2');

CREATE TABLE IF NOT EXISTS cruise_issues (
    id          STRING,
    ship_id     STRING,
    ts          TIMESTAMP,
    issue_type  STRING,
    severity    STRING,
    description STRING,
    details     STRING,
    resolved_at TIMESTAMP,
    resolved_by STRING,
    created_at  TIMESTAMP,
    change_seq      BIGINT    -- change-feed version: newest wins (cdp/kafka/topics.md)
)
PARTITIONED BY SPEC (DAY(ts))
STORED BY ICEBERG
TBLPROPERTIES ('format-version' = '2');

CREATE TABLE IF NOT EXISTS cruise_passengers (
    id             STRING,
    ship_id        STRING,
    user_id        STRING,   -- links a cruise guest to a park visitor
    embarked_at    TIMESTAMP,
    disembarked_at TIMESTAMP,
    cabin_class    STRING,
    party_size     INT,
    visited_park   BOOLEAN,
    details        STRING,
    created_at     TIMESTAMP,
    change_seq      BIGINT    -- change-feed version: newest wins (cdp/kafka/topics.md)
)
PARTITIONED BY SPEC (DAY(embarked_at))
STORED BY ICEBERG
TBLPROPERTIES ('format-version' = '2');

-- ---------------------------------------------------------------------------
-- Control-plane and derived state
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS park_operational_state (
    control_type STRING,
    scope_key    STRING,
    payload      STRING,   -- JSON
    source       STRING,
    expires_at   TIMESTAMP,
    created_at   TIMESTAMP,
    updated_at   TIMESTAMP,
    change_seq      BIGINT    -- change-feed version: newest wins (cdp/kafka/topics.md)
)
STORED BY ICEBERG
TBLPROPERTIES ('format-version' = '2');

CREATE TABLE IF NOT EXISTS revenue_adjustments (
    id          STRING,
    ts          TIMESTAMP,
    source      STRING,
    action_type STRING,
    scope_key   STRING,
    amount      DECIMAL(12,2),
    dice_roll   INT,
    details     STRING,
    created_at  TIMESTAMP,
    change_seq      BIGINT    -- change-feed version: newest wins (cdp/kafka/topics.md)
)
PARTITIONED BY SPEC (DAY(ts))
STORED BY ICEBERG
TBLPROPERTIES ('format-version' = '2');

-- Field operations (the generator's src/db/field-ops-store.js).
CREATE TABLE IF NOT EXISTS staff (
    staff_id    STRING,
    name        STRING,
    team        STRING,
    role        STRING,
    home_area   STRING,
    shift       STRING,
    created_at  TIMESTAMP,
    updated_at  TIMESTAMP,
    change_seq      BIGINT    -- change-feed version: newest wins (cdp/kafka/topics.md)
)
STORED BY ICEBERG
TBLPROPERTIES ('format-version' = '2');

CREATE TABLE IF NOT EXISTS field_responses (
    id             STRING,
    source_type    STRING,
    source_id      STRING,
    team           STRING,
    staff_id       STRING,
    staff_name     STRING,
    zone           STRING,
    area           STRING,
    severity       STRING,
    status         STRING,
    requested_by   STRING,
    requested_at   TIMESTAMP,
    dispatched_at  TIMESTAMP,
    on_scene_at    TIMESTAMP,
    resolved_at    TIMESTAMP,
    outcome        STRING,
    details        STRING,   -- JSON
    created_at     TIMESTAMP,
    updated_at     TIMESTAMP,
    change_seq      BIGINT    -- change-feed version: newest wins (cdp/kafka/topics.md)
)
PARTITIONED BY SPEC (DAY(requested_at))
STORED BY ICEBERG
TBLPROPERTIES ('format-version' = '2');

CREATE TABLE IF NOT EXISTS ride_events (
    id               STRING,
    ts               TIMESTAMP,
    attraction       STRING,
    area             STRING,
    status           STRING,
    previous_status  STRING,
    reason           STRING,
    details          STRING,   -- JSON
    created_at       TIMESTAMP,
    change_seq      BIGINT    -- change-feed version: newest wins (cdp/kafka/topics.md)
)
PARTITIONED BY SPEC (DAY(ts))
STORED BY ICEBERG
TBLPROPERTIES ('format-version' = '2');

CREATE TABLE IF NOT EXISTS active_visitor_positions (
    user_id          STRING,
    visit_id         STRING,
    current_area     STRING,
    current_activity STRING,
    entered_area_at  TIMESTAMP,
    next_movement_at TIMESTAMP,
    visit_started_at TIMESTAMP,
    planned_exit_at  TIMESTAMP,
    updated_at       TIMESTAMP,
    change_seq      BIGINT    -- change-feed version: newest wins (cdp/kafka/topics.md)
)
STORED BY ICEBERG
TBLPROPERTIES ('format-version' = '2');

-- Impala needs statistics to choose a sensible join order. Without these, the
-- customer-facing joins in server/analytics/customers.js will plan badly.
-- Re-run after the initial backfill and then on a schedule.
--
--   COMPUTE STATS theme_park.users;
--   COMPUTE STATS theme_park.visits;
--   COMPUTE STATS theme_park.movements;
--   COMPUTE STATS theme_park.purchases;
--   COMPUTE STATS theme_park.social_posts;
--   COMPUTE STATS theme_park.iot_readings;
--   COMPUTE STATS theme_park.cruise_passengers;
