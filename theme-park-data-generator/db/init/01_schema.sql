-- Theme Park Data Generator — Postgres schema
--
-- Ported from the DuckDB schema in the original 02_DataGenerator/src/server/database.js
-- (which opened ':memory:' and therefore never actually persisted anything).
--
-- Conventions:
--   * snake_case columns. Downstream consumers are NiFi -> Kafka -> Spark -> Iceberg -> Impala,
--     and Impala folds identifiers to lowercase, so quoted camelCase causes friction there.
--     The DAL (src/db/database.js) aliases back to camelCase for the JS domain objects.
--   * TIMESTAMPTZ everywhere. The original used naive TIMESTAMP but fed it .toISOString()
--     UTC strings, which silently shifts when the server timezone is not UTC.
--   * JSONB rather than JSON, for indexability.
--   * Real foreign keys. The original declared none.

BEGIN;

-- ---------------------------------------------------------------------------
-- Core park entities
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS users (
    user_id          TEXT PRIMARY KEY,
    personal_info    JSONB NOT NULL,
    social_networks  JSONB,
    visitor_profile  JSONB NOT NULL,
    loyalty_data     JSONB,
    social_posts     JSONB,
    is_active        BOOLEAN NOT NULL DEFAULT false,
    created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS visits (
    visit_id    TEXT PRIMARY KEY,
    user_id     TEXT NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
    visit_date  DATE NOT NULL,
    entry_time  TEXT,
    exit_time   TEXT,
    duration    INTEGER,
    entry_gate  TEXT,
    ticket_type TEXT,
    weather     JSONB,
    is_active   BOOLEAN NOT NULL DEFAULT true,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS movements (
    id         TEXT PRIMARY KEY,
    visit_id   TEXT NOT NULL REFERENCES visits(visit_id) ON DELETE CASCADE,
    user_id    TEXT NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
    ts         TIMESTAMPTZ NOT NULL,
    area       TEXT NOT NULL,
    activity   JSONB,
    duration   INTEGER NOT NULL DEFAULT 0,
    wait_time  INTEGER NOT NULL DEFAULT 0,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS purchases (
    id              TEXT PRIMARY KEY,
    visit_id        TEXT NOT NULL REFERENCES visits(visit_id) ON DELETE CASCADE,
    user_id         TEXT NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
    ts              TIMESTAMPTZ NOT NULL,
    purchase_type   TEXT NOT NULL,
    location        TEXT,
    items           JSONB NOT NULL,
    amount          NUMERIC(10,2) NOT NULL,
    payment_method  TEXT,
    weather_related BOOLEAN NOT NULL DEFAULT false,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS social_posts (
    id           TEXT PRIMARY KEY,
    user_id      TEXT NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
    platform     TEXT NOT NULL,
    username     TEXT,
    content      TEXT NOT NULL,
    sentiment    TEXT,
    ts           TIMESTAMPTZ NOT NULL,
    likes        INTEGER NOT NULL DEFAULT 0,
    shares       INTEGER NOT NULL DEFAULT 0,
    current_area TEXT,
    weather      TEXT,
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS weather_data (
    weather_date     DATE PRIMARY KEY,
    condition        TEXT NOT NULL,
    temperature      INTEGER NOT NULL,
    humidity         INTEGER,
    wind_speed       INTEGER,
    visibility       DOUBLE PRECISION,
    uv_index         INTEGER,
    hourly_forecast  JSONB,
    created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------
-- Live simulation state
--
-- These two tables are new. In the original, this state lived only in JS Maps
-- inside ParkSimulator, which is why a restart teleported every guest and why
-- all agent-applied operational state evaporated.
-- ---------------------------------------------------------------------------

-- Replaces ParkSimulator.activeVisitors + the in-place mutation of user.currentVisit.
CREATE TABLE IF NOT EXISTS active_visitor_positions (
    user_id           TEXT PRIMARY KEY REFERENCES users(user_id) ON DELETE CASCADE,
    visit_id          TEXT NOT NULL REFERENCES visits(visit_id) ON DELETE CASCADE,
    current_area      TEXT NOT NULL,
    current_activity  JSONB,
    entered_area_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    next_movement_at  TIMESTAMPTZ,
    visit_started_at  TIMESTAMPTZ NOT NULL,
    planned_exit_at   TIMESTAMPTZ,
    updated_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Replaces the 11 nested Maps on ParkSimulator.parkState (waitTimes, staffAllocations,
-- processingSpeed, activePromotions, energyOptimizations, maintenanceSchedule,
-- securityAlerts, pricingAdjustments, emergencyProcedures, socialMediaBoosts,
-- areaPopulation). JSON.stringify(new Map()) is '{}', so every one of these was
-- persisted as an empty object in the original.
--
-- This is also the cross-process control channel: the agent system (now in the
-- Application repo) writes here, and the simulator reads it each tick.
CREATE TABLE IF NOT EXISTS park_operational_state (
    control_type TEXT NOT NULL,
    scope_key    TEXT NOT NULL,          -- area name, attraction id, or '*' for park-wide
    payload      JSONB NOT NULL,
    source       TEXT NOT NULL DEFAULT 'simulator',  -- 'simulator' | 'agent:<id>' | 'operator'
    expires_at   TIMESTAMPTZ,
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (control_type, scope_key)
);

-- Park-wide scalar snapshot. total_visitors / revenue_today are kept here only as a
-- cached snapshot; revenue is authoritatively derived from SUM(purchases.amount).
CREATE TABLE IF NOT EXISTS park_state (
    id             INTEGER PRIMARY KEY DEFAULT 1 CHECK (id = 1),
    is_open        BOOLEAN NOT NULL DEFAULT true,
    total_visitors INTEGER NOT NULL DEFAULT 0,
    revenue_today  NUMERIC(10,2) NOT NULL DEFAULT 0,
    status         JSONB NOT NULL DEFAULT '{}'::jsonb,
    last_update    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------
-- IoT
--
-- Entirely new. IotSimulator held 9 in-memory collections and the original
-- schema had no IoT tables at all, so none of this data was ever queryable.
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS iot_devices (
    device_id     TEXT PRIMARY KEY,
    device_type   TEXT NOT NULL,          -- camera | weather_station | ride_sensor | smart_trash | energy_meter
    zone          TEXT NOT NULL,          -- IoT-native zone label, e.g. 'Parking Lot A'
    -- Canonical park area, NULL for devices outside guest-facing areas
    -- (parking, perimeter, back of house). Analytics joining IoT to movements
    -- filter on area IS NOT NULL.
    area          TEXT,
    location      TEXT,
    status        TEXT NOT NULL DEFAULT 'online',
    metadata      JSONB,
    installed_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    last_seen_at  TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS iot_readings (
    id          BIGSERIAL PRIMARY KEY,
    device_id   TEXT NOT NULL REFERENCES iot_devices(device_id) ON DELETE CASCADE,
    device_type TEXT NOT NULL,
    zone        TEXT NOT NULL,
    area        TEXT,
    ts          TIMESTAMPTZ NOT NULL,
    metric      TEXT NOT NULL,
    value       DOUBLE PRECISION,
    unit        TEXT,
    payload     JSONB,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS iot_anomalies (
    id            TEXT PRIMARY KEY,
    device_id     TEXT REFERENCES iot_devices(device_id) ON DELETE SET NULL,
    area          TEXT,
    ts            TIMESTAMPTZ NOT NULL,
    anomaly_type  TEXT NOT NULL,
    severity      TEXT NOT NULL,          -- LOW | MEDIUM | HIGH | CRITICAL
    metric        TEXT,
    observed      DOUBLE PRECISION,
    expected      DOUBLE PRECISION,
    sigma         DOUBLE PRECISION,
    details       JSONB,
    resolved_at   TIMESTAMPTZ,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS camera_analytics (
    id             TEXT PRIMARY KEY,
    device_id      TEXT NOT NULL REFERENCES iot_devices(device_id) ON DELETE CASCADE,
    zone           TEXT NOT NULL,
    area           TEXT,
    ts             TIMESTAMPTZ NOT NULL,
    people_count   INTEGER,
    dwell_seconds  INTEGER,
    queue_length   INTEGER,
    sentiment      TEXT,
    demographics   JSONB,
    created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS security_events (
    id          TEXT PRIMARY KEY,
    zone        TEXT NOT NULL,
    area        TEXT,
    ts          TIMESTAMPTZ NOT NULL,
    event_type  TEXT NOT NULL,
    severity    TEXT NOT NULL,
    description TEXT,
    details     JSONB,
    resolved_at TIMESTAMPTZ,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS maintenance_alerts (
    id              TEXT PRIMARY KEY,
    device_id       TEXT REFERENCES iot_devices(device_id) ON DELETE SET NULL,
    attraction      TEXT,
    area            TEXT,
    ts              TIMESTAMPTZ NOT NULL,
    alert_type      TEXT NOT NULL,
    severity        TEXT NOT NULL,
    predicted_fail  TIMESTAMPTZ,
    confidence      DOUBLE PRECISION,
    details         JSONB,
    resolved_at     TIMESTAMPTZ,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------
-- Cruise
--
-- Also entirely new. CruiseService held 5 Maps and persisted nothing.
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS cruise_ships (
    ship_id      TEXT PRIMARY KEY,
    ship_name    TEXT NOT NULL,
    cruise_line  TEXT NOT NULL,
    tonnage      DOUBLE PRECISION,
    passengers   DOUBLE PRECISION,
    length_m     DOUBLE PRECISION,
    cabins       DOUBLE PRECISION,
    crew         DOUBLE PRECISION,
    attributes   JSONB,
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS cruise_operations (
    id               TEXT PRIMARY KEY,
    ship_id          TEXT NOT NULL REFERENCES cruise_ships(ship_id) ON DELETE CASCADE,
    ts               TIMESTAMPTZ NOT NULL,
    status           TEXT NOT NULL,
    occupancy_pct    DOUBLE PRECISION,
    satisfaction     DOUBLE PRECISION,
    revenue          NUMERIC(12,2),
    fuel_efficiency  DOUBLE PRECISION,
    details          JSONB,
    created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS cruise_movements (
    id          BIGSERIAL PRIMARY KEY,
    ship_id     TEXT NOT NULL REFERENCES cruise_ships(ship_id) ON DELETE CASCADE,
    ts          TIMESTAMPTZ NOT NULL,
    latitude    DOUBLE PRECISION,
    longitude   DOUBLE PRECISION,
    heading     DOUBLE PRECISION,
    speed_knots DOUBLE PRECISION,
    destination TEXT,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS cruise_issues (
    id           TEXT PRIMARY KEY,
    ship_id      TEXT NOT NULL REFERENCES cruise_ships(ship_id) ON DELETE CASCADE,
    ts           TIMESTAMPTZ NOT NULL,
    issue_type   TEXT NOT NULL,
    severity     TEXT NOT NULL,
    description  TEXT,
    details      JSONB,
    resolved_at  TIMESTAMPTZ,
    resolved_by  TEXT,
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS cruise_passengers (
    id            TEXT PRIMARY KEY,
    ship_id       TEXT NOT NULL REFERENCES cruise_ships(ship_id) ON DELETE CASCADE,
    user_id       TEXT REFERENCES users(user_id) ON DELETE SET NULL,
    embarked_at   TIMESTAMPTZ,
    disembarked_at TIMESTAMPTZ,
    cabin_class   TEXT,
    party_size    INTEGER,
    visited_park  BOOLEAN NOT NULL DEFAULT false,
    details       JSONB,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------
-- Operational / config
-- ---------------------------------------------------------------------------

-- Composite PK fixes a real bug: the original PK was (metric) alone while every
-- read filtered on (metric, period), so ON CONFLICT (metric) clobbered across periods.
CREATE TABLE IF NOT EXISTS analytics_cache (
    metric     TEXT NOT NULL,
    period     TEXT NOT NULL,
    data       JSONB NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (metric, period)
);

CREATE TABLE IF NOT EXISTS user_settings (
    user_id      TEXT PRIMARY KEY,
    settings     JSONB NOT NULL,
    version      TEXT NOT NULL DEFAULT '1.0',
    last_updated TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS configurations (
    category   TEXT NOT NULL,
    config_key TEXT NOT NULL,
    value      TEXT,
    encrypted  BOOLEAN NOT NULL DEFAULT false,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (category, config_key)
);

CREATE TABLE IF NOT EXISTS api_keys (
    service    TEXT PRIMARY KEY,
    api_key    TEXT NOT NULL,
    endpoint   TEXT,
    model      TEXT,
    enabled    BOOLEAN NOT NULL DEFAULT true,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Revenue that agent actions create without a corresponding guest purchase.
--
-- In the original, nine agent handlers did `parkState.revenueToday += boost`
-- (adjustTicketPrices up to ~$16k, targetedPromotions ~$12k, upsellOpportunities
-- ~$9k, and six more — ~$55k per full sweep worst case). That lived only in an
-- in-memory counter snapshotted every 5 minutes, so it was lost on restart and
-- could never be reconciled against the purchases table.
--
-- Keeping it as rows means revenue stays derivable rather than counted, carries
-- attribution to the agent and dice roll that produced it, and survives restart.
CREATE TABLE IF NOT EXISTS revenue_adjustments (
    id          TEXT PRIMARY KEY,
    ts          TIMESTAMPTZ NOT NULL,
    source      TEXT NOT NULL,          -- 'agent:<id>' | 'operator' | 'simulator'
    action_type TEXT NOT NULL,          -- e.g. 'adjustTicketPrices'
    scope_key   TEXT,                   -- area / attraction, or NULL for park-wide
    amount      NUMERIC(12,2) NOT NULL,
    dice_roll   INTEGER,                -- the d20 that scaled the effect
    details     JSONB,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Records each generation run so verify-dataset can assert reproducibility.
CREATE TABLE IF NOT EXISTS generation_runs (
    run_id         TEXT PRIMARY KEY,
    seed           BIGINT NOT NULL,
    backfill_days  INTEGER NOT NULL,
    target_users   INTEGER NOT NULL,
    started_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    completed_at   TIMESTAMPTZ,
    row_counts     JSONB,
    status         TEXT NOT NULL DEFAULT 'running'
);

COMMIT;
