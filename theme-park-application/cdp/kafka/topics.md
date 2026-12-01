# Kafka topics

One topic per table the generator exports: `<prefix>.<table-with-dashes>`, with
prefix `KAFKA_TOPIC_PREFIX` (default `themepark`). The generator's
`GET /api/export/tables` lists them. NiFi produces to them and the Spark job
consumes them. Reference material: the running application shows Kafka as a
mock connector (see `../CLAUDE.md`).

| Topic | Table | Key |
|---|---|---|
| `themepark.users` | `users` | `user_id` |
| `themepark.visits` | `visits` | `visit_id` |
| `themepark.weather-data` | `weather_data` | `weather_date` |
| `themepark.iot-devices` | `iot_devices` | `device_id` |
| `themepark.cruise-ships` | `cruise_ships` | `ship_id` |
| `themepark.movements` | `movements` | `id` |
| `themepark.purchases` | `purchases` | `id` |
| `themepark.social-posts` | `social_posts` | `id` |
| `themepark.iot-readings` | `iot_readings` | `id` |
| `themepark.camera-analytics` | `camera_analytics` | `id` |
| `themepark.iot-anomalies` | `iot_anomalies` | `id` |
| `themepark.security-events` | `security_events` | `id` |
| `themepark.maintenance-alerts` | `maintenance_alerts` | `id` |
| `themepark.cruise-operations` | `cruise_operations` | `id` |
| `themepark.cruise-movements` | `cruise_movements` | `id` |
| `themepark.cruise-issues` | `cruise_issues` | `id` |
| `themepark.cruise-passengers` | `cruise_passengers` | `id` |
| `themepark.revenue-adjustments` | `revenue_adjustments` | `id` |
| `themepark.staff` | `staff` | `staff_id` |
| `themepark.field-responses` | `field_responses` | `id` |
| `themepark.ride-events` | `ride_events` | `id` |
| `themepark.park-operational-state` | `park_operational_state` | `control_type` + `scope_key` |
| `themepark.active-visitor-positions` | `active_visitor_positions` | `user_id` |

Partitions: 6 for the busy tables (IoT readings, camera analytics, cruise
movements, movements) and 3 for the rest. Retention is 7 days
(`KAFKA_RETENTION_DAYS`); the warehouse is the store, not Kafka.

## Messages

Each message is one version of one row, as a flat JSON object:

```json
{"_op": "u", "_key": "PUR_1791968695372_2OErUYnq", "change_seq": 6242,
 "id": "PUR_1791968695372_2OErUYnq", "visit_id": "...", "ts": "2026-10-14T09:04:55.372000Z",
 "items": "[{\"name\": \"Photo Package\", ...}]", "amount": 120, ...}
```

- `_op` is `u` for an insert or update, and `d` for a delete. A delete carries only
  the key columns. Only the two state tables delete rows (visitor positions,
  expired controls). Retention purges in Postgres are not propagated.
- `_key` is the key columns joined with `|`, and is also the Kafka message key, so one
  row's versions stay in order on one partition.
- `change_seq` orders versions of a row: the larger one is newer. The Spark job
  keeps the newest, and the Iceberg tables store it.
- Timestamps are ISO-8601 UTC, dates `YYYY-MM-DD`, and JSON columns JSON strings
  (Iceberg keeps JSON in `STRING`).
- Column names are the generator's Postgres columns, which are the Iceberg
  columns.

Delivery is at least once. The same version can arrive twice (a redelivered
batch, a reset cursor), and applying it twice changes nothing.

## Access

The workload user (the Cloudera AI user running the AMP) needs Ranger rights on
`<prefix>.*`: create and describe (deploy job), publish (NiFi), consume
(Spark).
