-- Indexes. The first ten are ports of the originals from database.js:205-216;
-- the rest support the new tables and the incremental-pull queries NiFi issues.

BEGIN;

-- Ported from the original schema
CREATE INDEX IF NOT EXISTS idx_users_active            ON users(is_active);
CREATE INDEX IF NOT EXISTS idx_visits_user_date        ON visits(user_id, visit_date);
CREATE INDEX IF NOT EXISTS idx_visits_active           ON visits(is_active);
CREATE INDEX IF NOT EXISTS idx_movements_ts            ON movements(ts);
CREATE INDEX IF NOT EXISTS idx_movements_user          ON movements(user_id);
CREATE INDEX IF NOT EXISTS idx_purchases_ts            ON purchases(ts);
CREATE INDEX IF NOT EXISTS idx_purchases_user          ON purchases(user_id);
CREATE INDEX IF NOT EXISTS idx_social_posts_ts         ON social_posts(ts);
CREATE INDEX IF NOT EXISTS idx_social_posts_sentiment  ON social_posts(sentiment);
CREATE INDEX IF NOT EXISTS idx_weather_date            ON weather_data(weather_date);

-- Area rollups are the hottest analytics dimension
CREATE INDEX IF NOT EXISTS idx_movements_area_ts       ON movements(area, ts);
CREATE INDEX IF NOT EXISTS idx_movements_visit         ON movements(visit_id);
CREATE INDEX IF NOT EXISTS idx_purchases_visit         ON purchases(visit_id);
CREATE INDEX IF NOT EXISTS idx_purchases_type_ts       ON purchases(purchase_type, ts);
CREATE INDEX IF NOT EXISTS idx_social_posts_user       ON social_posts(user_id);

-- Live state
CREATE INDEX IF NOT EXISTS idx_avp_next_movement       ON active_visitor_positions(next_movement_at);
CREATE INDEX IF NOT EXISTS idx_avp_area                ON active_visitor_positions(current_area);
CREATE INDEX IF NOT EXISTS idx_pos_expires             ON park_operational_state(expires_at)
    WHERE expires_at IS NOT NULL;

-- IoT
CREATE INDEX IF NOT EXISTS idx_iot_readings_ts         ON iot_readings(ts);
CREATE INDEX IF NOT EXISTS idx_iot_readings_device_ts  ON iot_readings(device_id, ts);
CREATE INDEX IF NOT EXISTS idx_iot_readings_area_ts    ON iot_readings(area, ts);
CREATE INDEX IF NOT EXISTS idx_iot_devices_type        ON iot_devices(device_type);
CREATE INDEX IF NOT EXISTS idx_iot_devices_zone        ON iot_devices(zone);
CREATE INDEX IF NOT EXISTS idx_iot_readings_zone_ts    ON iot_readings(zone, ts);
CREATE INDEX IF NOT EXISTS idx_iot_anomalies_ts        ON iot_anomalies(ts);
CREATE INDEX IF NOT EXISTS idx_iot_anomalies_severity  ON iot_anomalies(severity, ts);
CREATE INDEX IF NOT EXISTS idx_iot_anomalies_open      ON iot_anomalies(resolved_at) WHERE resolved_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_camera_analytics_ts     ON camera_analytics(ts);
CREATE INDEX IF NOT EXISTS idx_camera_analytics_area   ON camera_analytics(area, ts);
CREATE INDEX IF NOT EXISTS idx_security_events_ts      ON security_events(ts);
CREATE INDEX IF NOT EXISTS idx_maintenance_ts          ON maintenance_alerts(ts);

-- Cruise
CREATE INDEX IF NOT EXISTS idx_cruise_ships_line       ON cruise_ships(cruise_line);
CREATE INDEX IF NOT EXISTS idx_cruise_ops_ship_ts      ON cruise_operations(ship_id, ts);
CREATE INDEX IF NOT EXISTS idx_cruise_ops_ts           ON cruise_operations(ts);
CREATE INDEX IF NOT EXISTS idx_cruise_moves_ship_ts    ON cruise_movements(ship_id, ts);
CREATE INDEX IF NOT EXISTS idx_cruise_issues_ship      ON cruise_issues(ship_id, ts);
CREATE INDEX IF NOT EXISTS idx_cruise_issues_open      ON cruise_issues(resolved_at) WHERE resolved_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_cruise_pax_ship         ON cruise_passengers(ship_id);
CREATE INDEX IF NOT EXISTS idx_cruise_pax_user         ON cruise_passengers(user_id);

CREATE INDEX IF NOT EXISTS idx_revadj_ts             ON revenue_adjustments(ts);
CREATE INDEX IF NOT EXISTS idx_revadj_source         ON revenue_adjustments(source, ts);

-- NiFi QueryDatabaseTableRecord pulls on created_at for the append-only tables.
-- Without these the incremental pull degrades to a full scan every cycle.
CREATE INDEX IF NOT EXISTS idx_movements_created       ON movements(created_at);
CREATE INDEX IF NOT EXISTS idx_purchases_created       ON purchases(created_at);
CREATE INDEX IF NOT EXISTS idx_social_posts_created    ON social_posts(created_at);
CREATE INDEX IF NOT EXISTS idx_iot_readings_created    ON iot_readings(created_at);
CREATE INDEX IF NOT EXISTS idx_revadj_created          ON revenue_adjustments(created_at);

COMMIT;
