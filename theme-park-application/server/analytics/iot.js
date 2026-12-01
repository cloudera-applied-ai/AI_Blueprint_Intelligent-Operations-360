'use strict';

/**
 * IoT analytics.
 *
 * Replaces the ~40 prediction and analysis heuristics in the original
 * iot-simulator.js (predictRain, calculateFailureProbability,
 * analyzeWaterSafety, calculateComfortScore, predictPeakLoad and the rest),
 * which read nine in-memory collections. Nothing was persisted and the schema
 * had no IoT tables at all, so none of it could be queried, trended or verified.
 *
 * Crowd density can now be joined to visitor movements by area and day, which
 * was impossible before: the IoT layer used its own zone vocabulary with no
 * mapping to park areas.
 */

const { sql, limit, periodDays } = require('../db/sql');
const d = require('../db/dialect');
const { round1, round2, num } = require('./util');

/** Device inventory and liveness. */
async function devices(engine) {
  const rows = await engine.query(sql`
    SELECT device_type, zone, area, status, COUNT(*) AS devices, MAX(last_seen_at) AS last_seen
    FROM iot_devices
    GROUP BY device_type, zone, area, status
    ORDER BY device_type, zone`, { label: 'iot.devices' });

  return rows.map((r) => ({
    deviceType: r.device_type,
    zone: r.zone,
    area: r.area,
    status: r.status,
    devices: num(r.devices),
    lastSeen: r.last_seen || null,
  }));
}

/** Devices that have stopped reporting. */
async function staleDevices(engine, { minutes = 10 } = {}) {
  const cutoff = new Date(Date.now() - Math.max(1, Number(minutes) || 10) * 60_000);

  const rows = await engine.query(sql`
    SELECT device_id, device_type, zone, area, last_seen_at
    FROM iot_devices
    WHERE last_seen_at IS NULL OR last_seen_at < ${cutoff}
    ORDER BY last_seen_at`, { label: 'iot.staleDevices', cache: false });

  return rows.map((r) => ({
    deviceId: r.device_id,
    deviceType: r.device_type,
    zone: r.zone,
    area: r.area,
    lastSeen: r.last_seen_at || null,
  }));
}

/**
 * Latest reading per metric per device.
 *
 * Windowed to the `hours` before the newest reading. Ranking the whole table
 * took over two seconds at 1.3M rows on Postgres and is a full Iceberg scan on
 * Impala; devices sample every minute, so anything older than the window is
 * not a "latest" reading but a silent device, which staleDevices reports. The
 * window is anchored on the newest row rather than the clock, so a paused
 * simulation still shows its last readings.
 */
async function latestReadings(engine, { deviceType = null, top = 200, hours = 6 } = {}) {
  const newest = await engine.one(sql`SELECT MAX(ts) AS latest FROM iot_readings`,
    { label: 'iot.latestReadings.newest', cache: false });
  if (!newest?.latest) return [];
  const windowMs = Math.min(Math.max(Number(hours) || 6, 1), 168) * 3_600_000;
  const cutoff = new Date(new Date(newest.latest).getTime() - windowMs);
  const typeFilter = deviceType ? sql`AND device_type = ${deviceType}` : '';

  // One window function rather than a correlated subquery; both engines support it.
  const rows = await engine.query(sql`
    SELECT device_id, device_type, zone, area, metric, value, unit, ts
    FROM (
      SELECT device_id, device_type, zone, area, metric, value, unit, ts,
             ROW_NUMBER() OVER (PARTITION BY device_id, metric ORDER BY ts DESC) AS rn
      FROM iot_readings
      WHERE ts >= ${cutoff}
      ${require('../db/sql').raw(typeFilter)}
    ) t
    WHERE rn = 1
    ORDER BY device_type, device_id, metric
    LIMIT ${limit(top, 200, 2000)}`, { label: 'iot.latestReadings', cache: false });

  return rows.map((r) => ({
    deviceId: r.device_id,
    deviceType: r.device_type,
    zone: r.zone,
    area: r.area,
    metric: r.metric,
    value: r.value == null ? null : Number(r.value),
    unit: r.unit,
    timestamp: r.ts,
  }));
}

/** Metric series for charting. */
async function metricSeries(engine, { metric, deviceId = null, hours = 24 } = {}) {
  if (!metric) throw Object.assign(new Error('metric is required'), { code: 'BAD_REQUEST' });
  const cutoff = new Date(Date.now() - Math.min(Number(hours) || 24, 720) * 3_600_000);
  const hour = d.hourOf('ts');
  const day = d.dayOf('ts');
  const deviceFilter = deviceId ? sql`AND device_id = ${deviceId}` : '';

  const rows = await engine.query(sql`
    SELECT ${day} AS day, ${hour} AS hour,
           AVG(value) AS avg_value, MIN(value) AS min_value, MAX(value) AS max_value,
           COUNT(*) AS samples
    FROM iot_readings
    WHERE metric = ${metric} AND ts >= ${cutoff}
      ${require('../db/sql').raw(deviceFilter)}
    GROUP BY ${day}, ${hour}
    ORDER BY day, hour`, { label: 'iot.metricSeries' });

  return rows.map((r) => ({
    day: String(r.day).slice(0, 10),
    hour: num(r.hour),
    avg: round2(r.avg_value),
    min: round2(r.min_value),
    max: round2(r.max_value),
    samples: num(r.samples),
  }));
}

/**
 * Crowd density per area, from camera analytics joined to actual visitor
 * movements — the cross-domain join the zone/area mapping made possible.
 */
async function crowdDensity(engine, { hours = 4 } = {}) {
  const cutoff = new Date(Date.now() - Math.min(Number(hours) || 4, 168) * 3_600_000);

  const cameras = await engine.query(sql`
    SELECT area,
           AVG(people_count) AS avg_people,
           MAX(people_count) AS peak_people,
           AVG(queue_length) AS avg_queue,
           MAX(queue_length) AS peak_queue,
           COUNT(*) AS samples
    FROM camera_analytics
    WHERE ts >= ${cutoff} AND area IS NOT NULL
    GROUP BY area`, { label: 'iot.crowdDensity.cameras' });

  const movements = await engine.query(sql`
    SELECT area, COUNT(*) AS movements, COUNT(DISTINCT user_id) AS visitors,
           AVG(wait_time) AS avg_wait
    FROM movements
    WHERE ts >= ${cutoff}
    GROUP BY area`, { label: 'iot.crowdDensity.movements' });

  const movementByArea = new Map(movements.map((r) => [r.area, r]));

  return cameras.map((c) => {
    const m = movementByArea.get(c.area);
    return {
      area: c.area,
      camera: {
        avgPeople: round1(c.avg_people),
        peakPeople: num(c.peak_people),
        avgQueue: round1(c.avg_queue),
        peakQueue: num(c.peak_queue),
        samples: num(c.samples),
      },
      movement: {
        movements: num(m?.movements),
        uniqueVisitors: num(m?.visitors),
        avgWaitMinutes: round1(m?.avg_wait),
      },
      // Camera headcount vs tracked visitors. A large gap suggests either
      // untracked guests or a miscalibrated camera.
      coverageRatio: num(m?.visitors) && num(c.avg_people)
        ? round2(num(c.avg_people) / num(m.visitors))
        : null,
    };
  }).sort((a, b) => b.camera.avgPeople - a.camera.avgPeople);
}

/** Open anomalies, most severe first. */
async function anomalies(engine, { period = 'today', severity = null, top = 100 } = {}) {
  const cutoff = d.daysAgo(periodDays(period));
  const severityFilter = severity ? sql`AND severity = ${severity}` : '';

  const rows = await engine.query(sql`
    SELECT a.id, a.device_id, a.area, a.ts, a.anomaly_type, a.severity,
           a.metric, a.observed, a.expected, a.sigma, a.resolved_at,
           dv.zone AS zone, dv.device_type AS device_type
    FROM iot_anomalies a
    LEFT JOIN iot_devices dv ON dv.device_id = a.device_id
    WHERE a.ts >= ${cutoff}
      ${require('../db/sql').raw(severityFilter)}
    ORDER BY CASE a.severity WHEN 'CRITICAL' THEN 1 WHEN 'HIGH' THEN 2
                             WHEN 'MEDIUM' THEN 3 ELSE 4 END, a.ts DESC
    LIMIT ${limit(top, 100, 1000)}`, { label: 'iot.anomalies' });

  return rows.map((r) => ({
    id: r.id,
    deviceId: r.device_id,
    deviceType: r.device_type,
    zone: r.zone,
    area: r.area,
    timestamp: r.ts,
    anomalyType: r.anomaly_type,
    severity: r.severity,
    metric: r.metric,
    observed: r.observed == null ? null : Number(r.observed),
    expected: r.expected == null ? null : Number(r.expected),
    sigma: r.sigma == null ? null : Number(r.sigma),
    resolved: r.resolved_at != null,
  }));
}

/** Anomaly counts by severity and type. */
async function anomalySummary(engine, { period = 'week' } = {}) {
  const cutoff = d.daysAgo(periodDays(period));

  const [bySeverity, byType] = await Promise.all([
    engine.query(sql`
      SELECT severity, COUNT(*) AS count,
             SUM(CASE WHEN resolved_at IS NULL THEN 1 ELSE 0 END) AS open
      FROM iot_anomalies WHERE ts >= ${cutoff}
      GROUP BY severity`, { label: 'iot.anomalySummary.severity' }),

    engine.query(sql`
      SELECT anomaly_type, COUNT(*) AS count, AVG(sigma) AS avg_sigma
      FROM iot_anomalies WHERE ts >= ${cutoff}
      GROUP BY anomaly_type ORDER BY count DESC LIMIT 20`,
    { label: 'iot.anomalySummary.type' }),
  ]);

  return {
    period,
    bySeverity: bySeverity.map((r) => ({
      severity: r.severity, count: num(r.count), open: num(r.open),
    })),
    byType: byType.map((r) => ({
      anomalyType: r.anomaly_type, count: num(r.count), avgSigma: round2(r.avg_sigma),
    })),
  };
}

/** Predictive maintenance queue. */
async function maintenance(engine, { top = 50 } = {}) {
  const rows = await engine.query(sql`
    SELECT m.id, m.device_id, m.attraction, m.area, m.ts, m.alert_type,
           m.severity, m.predicted_fail, m.confidence, m.resolved_at,
           dv.zone AS zone, dv.device_type AS device_type
    FROM maintenance_alerts m
    LEFT JOIN iot_devices dv ON dv.device_id = m.device_id
    WHERE m.resolved_at IS NULL
    ORDER BY m.predicted_fail
    LIMIT ${limit(top, 50, 500)}`, { label: 'iot.maintenance' });

  return rows.map((r) => ({
    id: r.id,
    deviceId: r.device_id,
    deviceType: r.device_type,
    zone: r.zone,
    area: r.area,
    attraction: r.attraction,
    raisedAt: r.ts,
    alertType: r.alert_type,
    severity: r.severity,
    predictedFailure: r.predicted_fail,
    confidence: r.confidence == null ? null : Number(r.confidence),
    daysUntilPredictedFailure: r.predicted_fail
      ? Math.round((new Date(r.predicted_fail).getTime() - Date.now()) / 86_400_000)
      : null,
  }));
}

/** Security events. */
async function security(engine, { period = 'week', top = 100 } = {}) {
  const cutoff = d.daysAgo(periodDays(period));

  const rows = await engine.query(sql`
    SELECT id, zone, area, ts, event_type, severity, description, resolved_at
    FROM security_events
    WHERE ts >= ${cutoff}
    ORDER BY CASE severity WHEN 'CRITICAL' THEN 1 WHEN 'HIGH' THEN 2
                           WHEN 'MEDIUM' THEN 3 ELSE 4 END, ts DESC
    LIMIT ${limit(top, 100, 500)}`, { label: 'iot.security' });

  return rows.map((r) => ({
    id: r.id,
    zone: r.zone,
    area: r.area,
    timestamp: r.ts,
    eventType: r.event_type,
    severity: r.severity,
    description: r.description,
    resolved: r.resolved_at != null,
  }));
}

/** Energy draw by zone. */
async function energy(engine, { period = 'week' } = {}) {
  const cutoff = d.daysAgo(periodDays(period));
  const day = d.dayOf('ts');

  const rows = await engine.query(sql`
    SELECT ${day} AS day, zone, AVG(value) AS avg_kw, MAX(value) AS peak_kw, SUM(value) AS total
    FROM iot_readings
    WHERE metric = 'power_draw' AND ts >= ${cutoff}
    GROUP BY ${day}, zone
    ORDER BY day, zone`, { label: 'iot.energy' });

  return rows.map((r) => ({
    day: String(r.day).slice(0, 10),
    zone: r.zone,
    avgKw: round2(r.avg_kw),
    peakKw: round2(r.peak_kw),
    totalKwh: round2(r.total),
  }));
}

module.exports = {
  devices, staleDevices, latestReadings, metricSeries, crowdDensity,
  anomalies, anomalySummary, maintenance, security, energy,
};
