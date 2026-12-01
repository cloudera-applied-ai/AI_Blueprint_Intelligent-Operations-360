'use strict';

/**
 * Park 360 — one view of the whole park per operating persona.
 *
 *   safetyHealth  Worldwide Safety & Health: incidents and their rate per guest,
 *                 environmental exposure (water, air, noise, heat), crowding,
 *                 and anomalies on safety-critical sensors.
 *   engineering   Asset health, the predictive-maintenance horizon, anomaly
 *                 load, ride throughput and energy demand.
 *   sourcing      Demand for what the park buys and resells: item velocity for
 *                 merchandise and F&B, weather-driven lines, and consumables.
 *
 * Each persona is one call returning everything its page renders. All of it is
 * SQL over the generator's tables, so it runs on Postgres and Impala alike. Live
 * state (park open, guests in the park now, active agent controls) is not here:
 * the browser reads that from the generator's /api/live/state.
 *
 * The generator never resolves security events, anomalies or maintenance alerts
 * — resolved_at is always null — so nothing below reports an "open" count as if
 * it meant something. Maintenance is split by whether the predicted failure date
 * has passed instead.
 */

const { sql, raw, periodDays } = require('../db/sql');
const d = require('../db/dialect');
const park = require('./park');
const { round1, round2, num, asDay, delta } = require('./util');

const SERIOUS = ['HIGH', 'CRITICAL'];

/**
 * Environmental limits for guest-facing exposure. Readings are point samples,
 * so a breach is "a sample outside the limit", not a regulatory exceedance.
 */
const LIMITS = {
  chlorine: { min: 1, max: 4, unit: 'ppm', label: 'Free chlorine', basis: 'CDC MAHC minimum 1 ppm; EPA 4 ppm ceiling' },
  ph: { min: 7.0, max: 7.8, unit: 'pH', label: 'Pool pH', basis: 'CDC Model Aquatic Health Code' },
  pm25: { max: 35, unit: 'ug/m3', label: 'PM2.5', basis: 'EPA 24-hour standard' },
  co2: { max: 1000, unit: 'ppm', label: 'Indoor CO2', basis: 'Indoor ventilation guideline' },
  sound_level: { max: 85, unit: 'dB', label: 'Noise', basis: 'NIOSH recommended exposure limit' },
};
const ENV_METRICS = Object.keys(LIMITS);

/** A day is a heat-risk day at or above either value. */
const HEAT = { temperatureF: 90, uvIndex: 8 };

/** Device types whose readings describe ride and structure condition. */
const RIDE_ASSET_TYPES = ['ride_sensor', 'structural_sensor', 'safety_sensor', 'hydraulic_sensor'];
/** The primary condition metric each ride asset type reports. */
const CONDITION_METRICS = ['vibration', 'strain', 'brake_pressure', 'fluid_pressure'];

/** Anomalies on these types matter to guest safety, not just to uptime. */
const SAFETY_CRITICAL_TYPES = [
  'safety_sensor', 'structural_sensor', 'hydraulic_sensor', 'perimeter_sensor', 'water_quality', 'air_quality',
];

/** Consumables service thresholds. */
const CONSUMABLES = {
  supply_level: { below: 20, label: 'Restroom supplies', action: 'restock' },
  fill_level: { atOrAbove: 85, label: 'Waste bins', action: 'empty' },
};

/** A device is reporting if it has been seen this recently. */
const REPORTING_MINUTES = 15;

/** Days of cover the sourcing forecast plans for. */
const COVER_DAYS = 14;

/**
 * purchases.items never holds more than three lines: the generator picks one to
 * three merchandise or food items per purchase. The sourcing queries unroll
 * that many elements, and report any purchase with a fourth so a change in the
 * generator cannot silently drop demand.
 */
const MAX_ITEMS_PER_PURCHASE = 3;

/**
 * Current and previous windows of the same length.
 *
 * `now` is floored to the minute so repeated polls render identical SQL and hit
 * the query cache. A millisecond cutoff would make every request unique.
 */
function windowFor(period) {
  const days = periodDays(period);
  const now = new Date(Math.floor(Date.now() / 60_000) * 60_000);
  const from = d.daysAgo(days, now);
  return {
    period: String(period).toLowerCase(),
    days,
    now,
    from,
    prevFrom: d.daysAgo(days * 2, now),
    fromDay: from.toISOString().slice(0, 10),
  };
}

function per1000(count, guests) {
  return num(guests) > 0 ? round2((num(count) / num(guests)) * 1000) : null;
}

function pct(part, whole) {
  return num(whole) > 0 ? round1((num(part) / num(whole)) * 100) : null;
}

/** Distinct guests in the current and previous windows. One DISTINCT, bucketed. */
async function guestsByWindow(engine, w, label) {
  // Built from sql`` and spliced with raw(): it is trusted SQL, not a value.
  const bucket = raw(sql`CASE WHEN ts >= ${w.from} THEN 'current' ELSE 'previous' END`);
  const rows = await engine.query(sql`
    SELECT ${bucket} AS bucket, COUNT(DISTINCT user_id) AS guests
    FROM movements
    WHERE ts >= ${w.prevFrom}
    GROUP BY ${bucket}`, { label });
  const by = Object.fromEntries(rows.map((r) => [r.bucket, num(r.guests)]));
  return { current: by.current || 0, previous: by.previous || 0 };
}

// ---------------------------------------------------------------------------
// Worldwide Safety & Health
// ---------------------------------------------------------------------------

async function safetyHealth(engine, { period = 'month', eventTypes = null } = {}) {
  const w = windowFor(period);
  // The Safety page counts only guest-safety events; Park 360 counts them all.
  const types = eventTypes && eventTypes.length
    ? raw(sql`AND event_type IN ${eventTypes}`) : raw('');
  const day = d.dayOf('ts');
  // "Latest" readings only need the recent tail: sensors sample every minute,
  // and ranking a whole period of readings to keep one per sensor was the
  // slowest query in the persona (300ms+ at 30 days on Postgres).
  const latestFrom = new Date(Math.max(w.from.getTime(), w.now.getTime() - 24 * 3_600_000));

  const [
    incidentRows, incidentAreaRows, incidentDailyRows, recentSerious,
    guests, areaGuestRows, dailyGuestRows, envRows, envLatestRows,
    weatherRows, crowdRows, safetyAnomalyRows,
  ] = await Promise.all([
    engine.query(sql`
      SELECT event_type, severity,
             SUM(CASE WHEN ts >= ${w.from} THEN 1 ELSE 0 END) AS current_count,
             SUM(CASE WHEN ts < ${w.from} THEN 1 ELSE 0 END) AS previous_count
      FROM security_events
      WHERE ts >= ${w.prevFrom} ${types}
      GROUP BY event_type, severity`, { label: 'park360.safety.incidents' }),

    engine.query(sql`
      SELECT area, zone, COUNT(*) AS incidents,
             SUM(CASE WHEN severity IN ${SERIOUS} THEN 1 ELSE 0 END) AS serious,
             SUM(CASE WHEN event_type = 'medical_assist' THEN 1 ELSE 0 END) AS medical
      FROM security_events
      WHERE ts >= ${w.from} ${types}
      GROUP BY area, zone`, { label: 'park360.safety.incidentAreas' }),

    engine.query(sql`
      SELECT ${day} AS day, COUNT(*) AS incidents,
             SUM(CASE WHEN severity IN ${SERIOUS} THEN 1 ELSE 0 END) AS serious
      FROM security_events
      WHERE ts >= ${w.from} ${types}
      GROUP BY ${day}
      ORDER BY day`, { label: 'park360.safety.incidentDaily' }),

    engine.query(sql`
      SELECT id, ts, event_type, severity, zone, area, description
      FROM security_events
      WHERE ts >= ${w.from} AND severity IN ${SERIOUS} ${types}
      ORDER BY ts DESC
      LIMIT 15`, { label: 'park360.safety.recentSerious' }),

    guestsByWindow(engine, w, 'park360.safety.guests'),

    // Guests per area, aggregated on its own and merged in JS. Joining
    // movements to security_events directly would multiply both counts.
    engine.query(sql`
      SELECT area, COUNT(DISTINCT user_id) AS guests
      FROM movements
      WHERE ts >= ${w.from}
      GROUP BY area`, { label: 'park360.safety.areaGuests' }),

    engine.query(sql`
      SELECT ${day} AS day, COUNT(DISTINCT user_id) AS guests
      FROM movements
      WHERE ts >= ${w.from}
      GROUP BY ${day}`, { label: 'park360.safety.dailyGuests' }),

    engine.query(sql`
      SELECT device_id, zone, area, metric, COUNT(*) AS samples,
             AVG(value) AS avg_value, MIN(value) AS min_value, MAX(value) AS max_value,
             SUM(CASE
                   WHEN metric = 'chlorine' AND (value < ${LIMITS.chlorine.min} OR value > ${LIMITS.chlorine.max}) THEN 1
                   WHEN metric = 'ph' AND (value < ${LIMITS.ph.min} OR value > ${LIMITS.ph.max}) THEN 1
                   WHEN metric = 'pm25' AND value > ${LIMITS.pm25.max} THEN 1
                   WHEN metric = 'co2' AND value > ${LIMITS.co2.max} THEN 1
                   WHEN metric = 'sound_level' AND value > ${LIMITS.sound_level.max} THEN 1
                   ELSE 0 END) AS breaches
      FROM iot_readings
      WHERE ts >= ${w.from} AND metric IN ${ENV_METRICS}
      GROUP BY device_id, zone, area, metric`, { label: 'park360.safety.environment' }),

    engine.query(sql`
      SELECT device_id, metric, value, ts
      FROM (
        SELECT device_id, metric, value, ts,
               ROW_NUMBER() OVER (PARTITION BY device_id, metric ORDER BY ts DESC) AS rn
        FROM iot_readings
        WHERE ts >= ${latestFrom} AND metric IN ${ENV_METRICS}
      ) t
      WHERE rn = 1`, { label: 'park360.safety.environmentLatest' }),

    engine.query(sql`
      SELECT weather_date, condition, temperature, uv_index
      FROM weather_data
      WHERE weather_date >= ${w.fromDay}
      ORDER BY weather_date`, { label: 'park360.safety.weather' }),

    engine.query(sql`
      SELECT zone, area, MAX(people_count) AS peak_people, AVG(people_count) AS avg_people,
             MAX(queue_length) AS peak_queue
      FROM camera_analytics
      WHERE ts >= ${w.from}
      GROUP BY zone, area
      ORDER BY avg_people DESC`, { label: 'park360.safety.crowding' }),

    engine.query(sql`
      SELECT a.id, a.ts, a.severity, a.metric, a.observed, a.expected, a.sigma,
             dv.device_id AS device_id, dv.device_type AS device_type, dv.zone AS zone
      FROM iot_anomalies a
      JOIN iot_devices dv ON dv.device_id = a.device_id
      WHERE a.ts >= ${w.from} AND dv.device_type IN ${SAFETY_CRITICAL_TYPES}
      ORDER BY CASE a.severity WHEN 'CRITICAL' THEN 1 ELSE 2 END, a.ts DESC
      LIMIT 200`, { label: 'park360.safety.anomalies' }),
  ]);

  // ---- incidents ----------------------------------------------------------
  const sumWhere = (pred, key) => incidentRows.filter(pred).reduce((s, r) => s + num(r[key]), 0);
  const all = () => true;
  const isSerious = (r) => SERIOUS.includes(r.severity);
  const ofType = (t) => (r) => r.event_type === t;

  const incidentsNow = sumWhere(all, 'current_count');
  const byType = new Map();
  for (const r of incidentRows) {
    const t = byType.get(r.event_type) || { eventType: r.event_type, total: 0, previous: 0, bySeverity: {} };
    t.total += num(r.current_count);
    t.previous += num(r.previous_count);
    t.bySeverity[r.severity] = (t.bySeverity[r.severity] || 0) + num(r.current_count);
    byType.set(r.event_type, t);
  }

  const areaGuests = new Map(areaGuestRows.map((r) => [r.area, num(r.guests)]));
  const byLocation = new Map();
  for (const r of incidentAreaRows) {
    // Parking, perimeter and back-of-house have no guest area; keep their zone.
    const key = r.area || r.zone;
    const loc = byLocation.get(key) || {
      location: key, guestArea: Boolean(r.area), incidents: 0, serious: 0, medical: 0,
    };
    loc.incidents += num(r.incidents);
    loc.serious += num(r.serious);
    loc.medical += num(r.medical);
    byLocation.set(key, loc);
  }
  const incidentsByLocation = [...byLocation.values()].map((l) => ({
    ...l,
    guests: l.guestArea ? (areaGuests.get(l.location) || 0) : null,
    per1000Guests: l.guestArea ? per1000(l.incidents, areaGuests.get(l.location)) : null,
  })).sort((a, b) => b.incidents - a.incidents);

  // ---- environment --------------------------------------------------------
  const latest = new Map(envLatestRows.map((r) => [`${r.device_id}:${r.metric}`, r]));
  const environment = envRows.map((r) => {
    const limit = LIMITS[r.metric];
    const last = latest.get(`${r.device_id}:${r.metric}`);
    const lastValue = last && last.value != null ? Number(last.value) : null;
    const inLimit = lastValue == null ? null
      : (limit.min == null || lastValue >= limit.min) && (limit.max == null || lastValue <= limit.max);
    return {
      deviceId: r.device_id,
      zone: r.zone,
      area: r.area,
      metric: r.metric,
      label: limit.label,
      unit: limit.unit,
      limit: { min: limit.min ?? null, max: limit.max ?? null, basis: limit.basis },
      samples: num(r.samples),
      avg: round2(r.avg_value),
      min: round2(r.min_value),
      max: round2(r.max_value),
      breaches: num(r.breaches),
      breachPercent: pct(r.breaches, r.samples),
      latest: lastValue == null ? null : round2(lastValue),
      latestAt: last ? last.ts : null,
      latestWithinLimit: inLimit,
    };
  }).sort((a, b) => (b.breachPercent ?? 0) - (a.breachPercent ?? 0));

  const envSamples = environment.reduce((s, e) => s + e.samples, 0);
  const envBreaches = environment.reduce((s, e) => s + e.breaches, 0);

  // ---- daily: incidents, guests and weather on one axis --------------------
  const dailyGuests = new Map(dailyGuestRows.map((r) => [asDay(r.day), num(r.guests)]));
  const dailyIncidents = new Map(incidentDailyRows.map((r) => [asDay(r.day), r]));
  const weatherByDay = new Map(weatherRows.map((r) => [asDay(r.weather_date), r]));
  const days = [...new Set([...dailyGuests.keys(), ...dailyIncidents.keys(), ...weatherByDay.keys()])]
    .filter((x) => x >= w.fromDay)
    .sort();
  const daily = days.map((dayKey) => {
    const inc = dailyIncidents.get(dayKey);
    const wx = weatherByDay.get(dayKey);
    const g = dailyGuests.get(dayKey) || 0;
    const temperature = wx ? num(wx.temperature) : null;
    const uvIndex = wx && wx.uv_index != null ? num(wx.uv_index) : null;
    return {
      day: dayKey,
      guests: g,
      incidents: num(inc?.incidents),
      serious: num(inc?.serious),
      per1000Guests: per1000(inc?.incidents, g),
      condition: wx ? wx.condition : null,
      temperature,
      uvIndex,
      heatRisk: wx ? (temperature >= HEAT.temperatureF || (uvIndex ?? 0) >= HEAT.uvIndex) : null,
    };
  });
  const heatDays = daily.filter((x) => x.heatRisk);

  // ---- safety-critical anomalies ------------------------------------------
  const anomalyByType = new Map();
  for (const a of safetyAnomalyRows) {
    const t = anomalyByType.get(a.device_type) || { deviceType: a.device_type, count: 0, critical: 0 };
    t.count += 1;
    if (a.severity === 'CRITICAL') t.critical += 1;
    anomalyByType.set(a.device_type, t);
  }

  return {
    persona: 'safety-health',
    period: w.period,
    window: { from: w.from.toISOString(), to: w.now.toISOString(), days: w.days },
    kpis: {
      incidents: delta(incidentsNow, sumWhere(all, 'previous_count')),
      seriousIncidents: delta(sumWhere(isSerious, 'current_count'), sumWhere(isSerious, 'previous_count')),
      medicalAssists: delta(sumWhere(ofType('medical_assist'), 'current_count'), sumWhere(ofType('medical_assist'), 'previous_count')),
      lostChildren: delta(sumWhere(ofType('lost_child'), 'current_count'), sumWhere(ofType('lost_child'), 'previous_count')),
      guests: delta(guests.current, guests.previous),
      incidentsPer1000Guests: per1000(incidentsNow, guests.current),
      environmentalCompliancePercent: envSamples ? round1(100 - (envBreaches / envSamples) * 100) : null,
      heatRiskDays: heatDays.length,
      safetyCriticalAnomalies: safetyAnomalyRows.length,
      // The anomaly list is capped; say so rather than under-report silently.
      safetyCriticalAnomaliesCapped: safetyAnomalyRows.length >= 200,
    },
    incidentsByType: [...byType.values()].sort((a, b) => b.total - a.total),
    incidentsByLocation,
    recentSeriousIncidents: recentSerious.map((r) => ({
      id: r.id,
      timestamp: r.ts,
      eventType: r.event_type,
      severity: r.severity,
      zone: r.zone,
      area: r.area,
      description: r.description,
    })),
    environment,
    daily,
    heat: { thresholds: HEAT, days: heatDays.map((x) => x.day) },
    crowding: crowdRows.map((r) => ({
      zone: r.zone,
      area: r.area,
      peakPeople: num(r.peak_people),
      avgPeople: round1(r.avg_people),
      peakQueue: num(r.peak_queue),
    })),
    safetyCriticalAnomalies: {
      byDeviceType: [...anomalyByType.values()].sort((a, b) => b.count - a.count),
      recent: safetyAnomalyRows.slice(0, 15).map((r) => ({
        id: r.id,
        timestamp: r.ts,
        severity: r.severity,
        deviceId: r.device_id,
        deviceType: r.device_type,
        zone: r.zone,
        metric: r.metric,
        observed: r.observed == null ? null : round2(r.observed),
        expected: r.expected == null ? null : round2(r.expected),
        sigma: r.sigma == null ? null : round2(r.sigma),
      })),
    },
    limits: LIMITS,
  };
}

// ---------------------------------------------------------------------------
// Engineering
// ---------------------------------------------------------------------------

/**
 * Asset health, 0-100. A transparent heuristic, not a reliability model: it
 * exists to rank assets for attention, and returns the drivers behind each score.
 */
function healthScore({ critical, high, pending, driftPercent }) {
  const drivers = [];
  const anomalyPenalty = Math.min(40, critical * 10 + high * 4);
  if (anomalyPenalty) drivers.push(`${critical} critical / ${high} high anomalies`);

  let alertPenalty = 0;
  for (const a of pending) {
    const weight = a.severity === 'HIGH' ? 20 : a.severity === 'MEDIUM' ? 10 : 5;
    alertPenalty += a.daysUntil <= 7 ? weight * 1.5 : weight;
  }
  alertPenalty = Math.min(40, alertPenalty);
  if (pending.length) {
    const soonest = Math.min(...pending.map((a) => a.daysUntil));
    drivers.push(`${pending.length} pending alert${pending.length > 1 ? 's' : ''}, soonest in ${soonest}d`);
  }

  const driftPenalty = driftPercent != null && Math.abs(driftPercent) > 10 ? 10 : 0;
  if (driftPenalty) drivers.push(`condition metric drifted ${driftPercent > 0 ? '+' : ''}${driftPercent}%`);

  return { score: Math.max(0, Math.round(100 - anomalyPenalty - alertPenalty - driftPenalty)), drivers };
}

function horizonBucket(daysUntil) {
  if (daysUntil <= 7) return '0-7 days';
  if (daysUntil <= 14) return '8-14 days';
  if (daysUntil <= 30) return '15-30 days';
  return '31+ days';
}
const HORIZON_ORDER = ['0-7 days', '8-14 days', '15-30 days', '31+ days'];

async function engineering(engine, { period = 'month' } = {}) {
  const w = windowFor(period);
  const day = d.dayOf('ts');
  const reportingCutoff = new Date(w.now.getTime() - REPORTING_MINUTES * 60_000);

  const [
    deviceRows, anomalyWindowRows, anomalyByDeviceRows, anomalyDailyRows, anomalyTypeRows,
    pendingRows, overdueRows, conditionRows, cycleRows, energyRows, attractions,
  ] = await Promise.all([
    engine.query(sql`
      SELECT device_id, device_type, zone, area, status, last_seen_at,
             CASE WHEN last_seen_at >= ${reportingCutoff} THEN 1 ELSE 0 END AS reporting
      FROM iot_devices`, { label: 'park360.eng.devices' }),

    engine.query(sql`
      SELECT severity,
             SUM(CASE WHEN ts >= ${w.from} THEN 1 ELSE 0 END) AS current_count,
             SUM(CASE WHEN ts < ${w.from} THEN 1 ELSE 0 END) AS previous_count
      FROM iot_anomalies
      WHERE ts >= ${w.prevFrom}
      GROUP BY severity`, { label: 'park360.eng.anomalyWindows' }),

    engine.query(sql`
      SELECT device_id,
             SUM(CASE WHEN severity = 'CRITICAL' THEN 1 ELSE 0 END) AS critical,
             SUM(CASE WHEN severity = 'HIGH' THEN 1 ELSE 0 END) AS high,
             MAX(sigma) AS max_sigma,
             MAX(ts) AS last_anomaly
      FROM iot_anomalies
      WHERE ts >= ${w.from}
      GROUP BY device_id`, { label: 'park360.eng.anomalyByDevice' }),

    engine.query(sql`
      SELECT ${day} AS day, COUNT(*) AS anomalies,
             SUM(CASE WHEN severity = 'CRITICAL' THEN 1 ELSE 0 END) AS critical
      FROM iot_anomalies
      WHERE ts >= ${w.from}
      GROUP BY ${day}
      ORDER BY day`, { label: 'park360.eng.anomalyDaily' }),

    // Aggregate anomalies per device first; the device dimension then adds one
    // row per device, so the join cannot fan out.
    engine.query(sql`
      SELECT dv.device_type AS device_type, SUM(x.anomalies) AS anomalies,
             SUM(x.critical) AS critical, MAX(x.max_sigma) AS max_sigma
      FROM (
        SELECT device_id, COUNT(*) AS anomalies,
               SUM(CASE WHEN severity = 'CRITICAL' THEN 1 ELSE 0 END) AS critical,
               MAX(sigma) AS max_sigma
        FROM iot_anomalies
        WHERE ts >= ${w.from}
        GROUP BY device_id
      ) x
      JOIN iot_devices dv ON dv.device_id = x.device_id
      GROUP BY dv.device_type
      ORDER BY anomalies DESC`, { label: 'park360.eng.anomalyByType' }),

    engine.query(sql`
      SELECT id, device_id, area, ts, alert_type, severity, predicted_fail, confidence
      FROM maintenance_alerts
      WHERE predicted_fail >= ${w.now} AND resolved_at IS NULL
      ORDER BY predicted_fail`, { label: 'park360.eng.pending' }),

    engine.query(sql`
      SELECT alert_type, severity, COUNT(*) AS alerts
      FROM maintenance_alerts
      WHERE predicted_fail >= ${w.from} AND predicted_fail < ${w.now} AND resolved_at IS NULL
      GROUP BY alert_type, severity`, { label: 'park360.eng.overdue' }),

    engine.query(sql`
      SELECT device_id, metric,
             AVG(CASE WHEN ts >= ${w.from} THEN value END) AS current_avg,
             AVG(CASE WHEN ts < ${w.from} THEN value END) AS previous_avg,
             MAX(CASE WHEN ts >= ${w.from} THEN value END) AS current_max
      FROM iot_readings
      WHERE ts >= ${w.prevFrom} AND metric IN ${CONDITION_METRICS}
      GROUP BY device_id, metric`, { label: 'park360.eng.condition' }),

    engine.query(sql`
      SELECT device_id, AVG(value) AS avg_cycles, MAX(value) AS peak_cycles
      FROM iot_readings
      WHERE ts >= ${w.from} AND metric = 'cycle_count'
      GROUP BY device_id`, { label: 'park360.eng.cycles' }),

    engine.query(sql`
      SELECT ${day} AS day, device_id, zone, AVG(value) AS avg_kw, MAX(value) AS peak_kw
      FROM iot_readings
      WHERE ts >= ${w.from} AND metric = 'power_draw'
      GROUP BY ${day}, device_id, zone
      ORDER BY day`, { label: 'park360.eng.energy' }),

    park.attractions(engine, { period: w.period, top: 25 }),
  ]);

  // ---- fleet --------------------------------------------------------------
  const fleetByType = new Map();
  for (const r of deviceRows) {
    const t = fleetByType.get(r.device_type) || { deviceType: r.device_type, devices: 0, reporting: 0 };
    t.devices += 1;
    t.reporting += num(r.reporting);
    fleetByType.set(r.device_type, t);
  }
  const reporting = deviceRows.reduce((s, r) => s + num(r.reporting), 0);
  const lastSeen = deviceRows.reduce((m, r) => (r.last_seen_at && (!m || new Date(r.last_seen_at) > m)
    ? new Date(r.last_seen_at) : m), null);

  // ---- maintenance horizon ------------------------------------------------
  const pending = pendingRows.map((r) => ({
    id: r.id,
    deviceId: r.device_id,
    area: r.area,
    raisedAt: r.ts,
    alertType: r.alert_type,
    severity: r.severity,
    predictedFailure: r.predicted_fail,
    confidence: r.confidence == null ? null : round2(r.confidence),
    daysUntil: Math.max(0, Math.ceil((new Date(r.predicted_fail).getTime() - w.now.getTime()) / 86_400_000)),
  }));
  const horizon = HORIZON_ORDER.map((bucket) => {
    const inBucket = pending.filter((a) => horizonBucket(a.daysUntil) === bucket);
    return {
      bucket,
      alerts: inBucket.length,
      high: inBucket.filter((a) => a.severity === 'HIGH').length,
    };
  });
  const pendingByType = new Map();
  for (const a of pending) {
    const t = pendingByType.get(a.alertType) || { alertType: a.alertType, pending: 0, high: 0, overdue: 0 };
    t.pending += 1;
    if (a.severity === 'HIGH') t.high += 1;
    pendingByType.set(a.alertType, t);
  }
  for (const r of overdueRows) {
    const t = pendingByType.get(r.alert_type) || { alertType: r.alert_type, pending: 0, high: 0, overdue: 0 };
    t.overdue += num(r.alerts);
    pendingByType.set(r.alert_type, t);
  }
  const overdueTotal = overdueRows.reduce((s, r) => s + num(r.alerts), 0);

  // ---- asset health -------------------------------------------------------
  const anomaliesByDevice = new Map(anomalyByDeviceRows.map((r) => [r.device_id, r]));
  const conditionByDevice = new Map(conditionRows.map((r) => [r.device_id, r]));
  const cyclesByDevice = new Map(cycleRows.map((r) => [r.device_id, r]));
  const pendingByDevice = new Map();
  for (const a of pending) {
    if (!pendingByDevice.has(a.deviceId)) pendingByDevice.set(a.deviceId, []);
    pendingByDevice.get(a.deviceId).push(a);
  }

  const assets = deviceRows
    .filter((r) => RIDE_ASSET_TYPES.includes(r.device_type))
    .map((r) => {
      const an = anomaliesByDevice.get(r.device_id);
      const cond = conditionByDevice.get(r.device_id);
      const cyc = cyclesByDevice.get(r.device_id);
      const alerts = pendingByDevice.get(r.device_id) || [];
      const currentAvg = cond?.current_avg == null ? null : Number(cond.current_avg);
      const previousAvg = cond?.previous_avg == null ? null : Number(cond.previous_avg);
      const driftPercent = currentAvg != null && previousAvg
        ? round1(((currentAvg - previousAvg) / previousAvg) * 100)
        : null;
      const health = healthScore({
        critical: num(an?.critical), high: num(an?.high), pending: alerts, driftPercent,
      });
      return {
        deviceId: r.device_id,
        deviceType: r.device_type,
        zone: r.zone,
        area: r.area,
        reporting: num(r.reporting) === 1,
        lastSeen: r.last_seen_at || null,
        condition: cond ? {
          metric: cond.metric,
          currentAvg: round2(currentAvg),
          previousAvg: previousAvg == null ? null : round2(previousAvg),
          currentMax: round2(cond.current_max),
          driftPercent,
        } : null,
        cycles: cyc ? { avg: round1(cyc.avg_cycles), peak: round1(cyc.peak_cycles) } : null,
        anomalies: { critical: num(an?.critical), high: num(an?.high), maxSigma: an ? round2(an.max_sigma) : null },
        pendingAlerts: alerts.length,
        nextPredictedFailure: alerts.length ? alerts[0].predictedFailure : null,
        daysToNextFailure: alerts.length ? alerts[0].daysUntil : null,
        healthScore: health.score,
        drivers: health.drivers,
      };
    })
    .sort((a, b) => a.healthScore - b.healthScore);

  // ---- energy -------------------------------------------------------------
  const meters = new Map();
  const energyDaily = new Map();
  for (const r of energyRows) {
    const m = meters.get(r.device_id) || { deviceId: r.device_id, zone: r.zone, sumAvg: 0, days: 0, peakKw: 0 };
    m.sumAvg += num(r.avg_kw);
    m.days += 1;
    m.peakKw = Math.max(m.peakKw, num(r.peak_kw));
    meters.set(r.device_id, m);

    const dayKey = asDay(r.day);
    const e = energyDaily.get(dayKey) || { day: dayKey, avgKw: 0, peakKw: 0 };
    // Meters measure separate feeds, so the park-wide figure is their sum.
    e.avgKw += num(r.avg_kw);
    e.peakKw += num(r.peak_kw);
    energyDaily.set(dayKey, e);
  }
  const meterSummary = [...meters.values()].map((m) => {
    const avgKw = m.days ? m.sumAvg / m.days : 0;
    return {
      deviceId: m.deviceId,
      zone: m.zone,
      avgKw: round1(avgKw),
      peakKw: round1(m.peakKw),
      // Average over peak. Low means capacity sized for short spikes.
      loadFactorPercent: m.peakKw ? round1((avgKw / m.peakKw) * 100) : null,
    };
  }).sort((a, b) => b.avgKw - a.avgKw);
  const dailyEnergy = [...energyDaily.values()]
    .sort((a, b) => a.day.localeCompare(b.day))
    .map((e) => ({ day: e.day, avgKw: round1(e.avgKw), peakKw: round1(e.peakKw) }));

  // ---- KPIs ---------------------------------------------------------------
  const anomaliesNow = anomalyWindowRows.reduce((s, r) => s + num(r.current_count), 0);
  const anomaliesPrev = anomalyWindowRows.reduce((s, r) => s + num(r.previous_count), 0);
  const criticalRow = anomalyWindowRows.find((r) => r.severity === 'CRITICAL');
  const avgHealth = assets.length
    ? Math.round(assets.reduce((s, a) => s + a.healthScore, 0) / assets.length)
    : null;

  return {
    persona: 'engineering',
    period: w.period,
    window: { from: w.from.toISOString(), to: w.now.toISOString(), days: w.days },
    kpis: {
      devices: deviceRows.length,
      reportingDevices: reporting,
      reportingPercent: pct(reporting, deviceRows.length),
      lastTelemetryAt: lastSeen ? lastSeen.toISOString() : null,
      anomalies: delta(anomaliesNow, anomaliesPrev),
      criticalAnomalies: delta(num(criticalRow?.current_count), num(criticalRow?.previous_count)),
      pendingMaintenance: pending.length,
      dueWithin7Days: pending.filter((a) => a.daysUntil <= 7).length,
      predictedFailuresPassed: overdueTotal,
      avgAssetHealth: avgHealth,
      assetsBelow70: assets.filter((a) => a.healthScore < 70).length,
      parkPeakKw: dailyEnergy.length ? Math.max(...dailyEnergy.map((e) => e.peakKw)) : null,
    },
    fleet: [...fleetByType.values()].sort((a, b) => b.devices - a.devices),
    assets,
    maintenance: {
      horizon,
      byAlertType: [...pendingByType.values()].sort((a, b) => (b.pending + b.overdue) - (a.pending + a.overdue)),
      queue: pending.slice(0, 25),
    },
    anomalies: {
      daily: anomalyDailyRows.map((r) => ({
        day: asDay(r.day), anomalies: num(r.anomalies), critical: num(r.critical),
      })),
      byDeviceType: anomalyTypeRows.map((r) => ({
        deviceType: r.device_type,
        anomalies: num(r.anomalies),
        critical: num(r.critical),
        maxSigma: round2(r.max_sigma),
      })),
    },
    rides: attractions,
    energy: { meters: meterSummary, daily: dailyEnergy },
    notes: {
      reportingWindowMinutes: REPORTING_MINUTES,
      healthScore: 'Ranking heuristic: anomalies, pending alerts weighted by severity and urgency, and condition drift vs the previous period.',
      predictedFailuresPassed: 'Alerts whose predicted failure date fell in this period. The generator records no resolutions, so these are not known to be unaddressed.',
    },
  };
}

// ---------------------------------------------------------------------------
// Sourcing
// ---------------------------------------------------------------------------

/** One SELECT branch per purchase line, unioned. */
function itemLines(w) {
  const branches = [];
  for (let i = 0; i < MAX_ITEMS_PER_PURCHASE; i += 1) {
    branches.push(sql`
      SELECT ${d.jsonArrayField('items', i, 'name')} AS item,
             ${d.jsonArrayField('items', i, 'category')} AS category,
             ${d.jsonArrayNumber('items', i, 'quantity')} AS qty,
             ${d.jsonArrayNumber('items', i, 'price')} AS price,
             purchase_type, location, ts
      FROM purchases
      WHERE ts >= ${w.prevFrom}`);
  }
  return branches.join('\n      UNION ALL\n');
}

/**
 * The generator records no venue name on shop movements, so every merchandise
 * purchase has a null location. Label that honestly rather than as an outlet.
 */
const UNATTRIBUTED = 'Merchandise (no shop recorded)';

function categoryOf(row) {
  return row.purchase_type === 'food' ? 'food & beverage' : (row.category || 'uncategorised');
}

async function sourcing(engine, { period = 'month' } = {}) {
  const w = windowFor(period);
  const lines = itemLines(w);
  const lineDay = d.dayOf('ts');
  const fourthLine = d.jsonArrayField('items', MAX_ITEMS_PER_PURCHASE, 'name');

  const [spendRows, itemRows, dailyRows, weatherRows, consumableRows, consumableLatestRows] = await Promise.all([
    engine.query(sql`
      SELECT purchase_type,
             SUM(CASE WHEN ts >= ${w.from} THEN 1 ELSE 0 END) AS tx,
             SUM(CASE WHEN ts < ${w.from} THEN 1 ELSE 0 END) AS prev_tx,
             SUM(CASE WHEN ts >= ${w.from} THEN amount ELSE 0 END) AS revenue,
             SUM(CASE WHEN ts < ${w.from} THEN amount ELSE 0 END) AS prev_revenue,
             SUM(CASE WHEN ts >= ${w.from} AND weather_related THEN amount ELSE 0 END) AS weather_revenue,
             SUM(CASE WHEN ${fourthLine} IS NOT NULL THEN 1 ELSE 0 END) AS beyond_cap
      FROM purchases
      WHERE ts >= ${w.prevFrom}
      GROUP BY purchase_type`, { label: 'park360.sourcing.spend' }),

    engine.query(sql`
      SELECT item, category, purchase_type, location,
             SUM(CASE WHEN ts >= ${w.from} THEN qty ELSE 0 END) AS units,
             SUM(CASE WHEN ts < ${w.from} THEN qty ELSE 0 END) AS prev_units,
             SUM(CASE WHEN ts >= ${w.from} THEN qty * price ELSE 0 END) AS list_revenue
      FROM (${raw(lines)}) li
      WHERE item IS NOT NULL
      GROUP BY item, category, purchase_type, location`, { label: 'park360.sourcing.items' }),

    engine.query(sql`
      SELECT ${lineDay} AS day, item, category, purchase_type, SUM(qty) AS units
      FROM (${raw(lines)}) li
      WHERE item IS NOT NULL AND ts >= ${w.from}
      GROUP BY ${lineDay}, item, category, purchase_type`, { label: 'park360.sourcing.daily' }),

    engine.query(sql`
      SELECT weather_date, condition, temperature
      FROM weather_data
      WHERE weather_date >= ${w.fromDay}`, { label: 'park360.sourcing.weather' }),

    engine.query(sql`
      SELECT device_id, zone, metric, COUNT(*) AS samples,
             AVG(value) AS avg_value, MIN(value) AS min_value, MAX(value) AS max_value,
             SUM(CASE
                   WHEN metric = 'supply_level' AND value < ${CONSUMABLES.supply_level.below} THEN 1
                   WHEN metric = 'fill_level' AND value >= ${CONSUMABLES.fill_level.atOrAbove} THEN 1
                   ELSE 0 END) AS service_events
      FROM iot_readings
      WHERE ts >= ${w.from} AND metric IN ('supply_level', 'fill_level')
      GROUP BY device_id, zone, metric`, { label: 'park360.sourcing.consumables' }),

    engine.query(sql`
      SELECT device_id, metric, value, ts
      FROM (
        SELECT device_id, metric, value, ts,
               ROW_NUMBER() OVER (PARTITION BY device_id, metric ORDER BY ts DESC) AS rn
        FROM iot_readings
        WHERE ts >= ${w.from} AND metric IN ('supply_level', 'fill_level')
      ) t
      WHERE rn = 1`, { label: 'park360.sourcing.consumablesLatest' }),
  ]);

  // ---- spend --------------------------------------------------------------
  const spendFor = (type) => spendRows.find((r) => r.purchase_type === type) || {};
  const merch = spendFor('merchandise');
  const food = spendFor('food');
  const beyondCap = spendRows.reduce((s, r) => s + num(r.beyond_cap), 0);

  // ---- items: velocity, trend and a run-rate forecast ----------------------
  const items = new Map();
  const locations = new Map();
  const categories = new Map();
  for (const r of itemRows) {
    const category = categoryOf(r);
    const key = `${r.purchase_type}:${r.item}`;
    const it = items.get(key) || {
      item: r.item, category, purchaseType: r.purchase_type, units: 0, previousUnits: 0, listRevenue: 0, locations: 0,
    };
    it.units += num(r.units);
    it.previousUnits += num(r.prev_units);
    it.listRevenue += num(r.list_revenue);
    if (num(r.units) > 0 && r.location) it.locations += 1;
    items.set(key, it);

    const locKey = r.location || UNATTRIBUTED;
    const loc = locations.get(locKey) || {
      location: locKey, attributed: Boolean(r.location), purchaseType: r.purchase_type,
      units: 0, listRevenue: 0, topItem: null, topUnits: 0,
    };
    loc.units += num(r.units);
    loc.listRevenue += num(r.list_revenue);
    if (num(r.units) > loc.topUnits) { loc.topUnits = num(r.units); loc.topItem = r.item; }
    locations.set(locKey, loc);

    const cat = categories.get(category) || { category, units: 0, previousUnits: 0, listRevenue: 0 };
    cat.units += num(r.units);
    cat.previousUnits += num(r.prev_units);
    cat.listRevenue += num(r.list_revenue);
    categories.set(category, cat);
  }

  const itemList = [...items.values()].map((it) => {
    const velocity = it.units / w.days;
    const trendPercent = it.previousUnits ? round1(((it.units - it.previousUnits) / it.previousUnits) * 100) : null;
    // Run-rate with the period-over-period trend applied, clamped so one noisy
    // period cannot double or halve an order.
    const growth = it.previousUnits ? Math.min(1.5, Math.max(0.5, it.units / it.previousUnits)) : 1;
    return {
      ...it,
      units: round1(it.units),
      previousUnits: round1(it.previousUnits),
      listRevenue: round2(it.listRevenue),
      unitsPerDay: round2(velocity),
      trendPercent,
      forecastUnits: Math.ceil(velocity * COVER_DAYS * growth),
    };
  }).sort((a, b) => b.units - a.units);

  // ---- daily demand by category, and weather-driven lines -------------------
  const weatherByDay = new Map(weatherRows.map((r) => [asDay(r.weather_date), r]));
  const dailyByCategory = new Map();
  const weatherLines = new Map();
  for (const r of dailyRows) {
    const dayKey = asDay(r.day);
    const category = categoryOf(r);
    const entry = dailyByCategory.get(dayKey) || { day: dayKey };
    entry[category] = round1((entry[category] || 0) + num(r.units));
    dailyByCategory.set(dayKey, entry);

    if (r.category === 'weather') {
      const wx = weatherByDay.get(dayKey);
      const condition = wx ? wx.condition : 'unknown';
      const k = `${r.item}:${condition}`;
      const line = weatherLines.get(k) || { item: r.item, condition, units: 0, days: new Set() };
      line.units += num(r.units);
      line.days.add(dayKey);
      weatherLines.set(k, line);
    }
  }

  // Units per day of each condition, so a common condition does not look like
  // a demand driver simply because it happened more often.
  const conditionDays = new Map();
  for (const [dayKey, wx] of weatherByDay) {
    if (dayKey >= w.fromDay) conditionDays.set(wx.condition, (conditionDays.get(wx.condition) || 0) + 1);
  }
  const weatherDriven = [...weatherLines.values()].map((l) => ({
    item: l.item,
    condition: l.condition,
    units: round1(l.units),
    conditionDays: conditionDays.get(l.condition) || l.days.size,
    unitsPerConditionDay: round2(l.units / (conditionDays.get(l.condition) || l.days.size || 1)),
  })).sort((a, b) => a.item.localeCompare(b.item) || b.unitsPerConditionDay - a.unitsPerConditionDay);

  // ---- consumables --------------------------------------------------------
  const latest = new Map(consumableLatestRows.map((r) => [`${r.device_id}:${r.metric}`, r]));
  const consumables = consumableRows.map((r) => {
    const spec = CONSUMABLES[r.metric];
    const last = latest.get(`${r.device_id}:${r.metric}`);
    const latestValue = last && last.value != null ? round1(last.value) : null;
    const needsService = latestValue == null ? null
      : r.metric === 'supply_level' ? latestValue < spec.below : latestValue >= spec.atOrAbove;
    return {
      deviceId: r.device_id,
      zone: r.zone,
      metric: r.metric,
      label: spec.label,
      action: spec.action,
      threshold: spec.below ?? spec.atOrAbove,
      samples: num(r.samples),
      avg: round1(r.avg_value),
      min: round1(r.min_value),
      max: round1(r.max_value),
      serviceEvents: num(r.service_events),
      serviceEventsPerDay: round2(num(r.service_events) / w.days),
      latest: latestValue,
      latestAt: last ? last.ts : null,
      needsServiceNow: needsService,
    };
  }).sort((a, b) => b.serviceEvents - a.serviceEvents);

  const merchUnits = itemList.filter((i) => i.purchaseType === 'merchandise');
  const merchUnitsNow = merchUnits.reduce((s, i) => s + i.units, 0);
  const merchUnitsPrev = merchUnits.reduce((s, i) => s + i.previousUnits, 0);

  return {
    persona: 'sourcing',
    period: w.period,
    window: { from: w.from.toISOString(), to: w.now.toISOString(), days: w.days },
    kpis: {
      merchandiseUnits: delta(merchUnitsNow, merchUnitsPrev),
      merchandiseRevenue: delta(merch.revenue, merch.prev_revenue),
      foodRevenue: delta(food.revenue, food.prev_revenue),
      foodTransactions: delta(food.tx, food.prev_tx),
      avgMerchandiseBasket: num(merch.tx) ? round2(num(merch.revenue) / num(merch.tx)) : null,
      weatherDrivenSharePercent: pct(merch.weather_revenue, merch.revenue),
      itemsTrendingUp: itemList.filter((i) => (i.trendPercent ?? 0) > 20).length,
      itemsTrendingDown: itemList.filter((i) => (i.trendPercent ?? 0) < -20).length,
      consumablesNeedingService: consumables.filter((c) => c.needsServiceNow).length,
    },
    items: itemList,
    categories: [...categories.values()].map((c) => ({
      ...c,
      units: round1(c.units),
      previousUnits: round1(c.previousUnits),
      listRevenue: round2(c.listRevenue),
      trendPercent: c.previousUnits ? round1(((c.units - c.previousUnits) / c.previousUnits) * 100) : null,
    })).sort((a, b) => b.listRevenue - a.listRevenue),
    locations: [...locations.values()].map((l) => ({
      location: l.location,
      attributed: l.attributed,
      purchaseType: l.purchaseType,
      units: round1(l.units),
      listRevenue: round2(l.listRevenue),
      topItem: l.topItem,
    })).sort((a, b) => b.listRevenue - a.listRevenue),
    dailyByCategory: [...dailyByCategory.values()].sort((a, b) => a.day.localeCompare(b.day)),
    weatherDriven,
    consumables,
    coverage: {
      maxItemsPerPurchase: MAX_ITEMS_PER_PURCHASE,
      purchasesBeyondCap: beyondCap,
      unattributedMerchandiseUnits: round1([...locations.values()]
        .filter((l) => !l.attributed).reduce((s, l) => s + l.units, 0)),
    },
    notes: {
      forecastUnits: `Run-rate demand for ${COVER_DAYS} days, scaled by the period-over-period trend (clamped 0.5x-1.5x). No stock data exists, so this is demand to cover, not an order quantity.`,
      listRevenue: 'Units x list price from the purchase lines. The generator prices each line once regardless of quantity, so transaction totals (the revenue cards) come to roughly half of this.',
    },
  };
}

module.exports = {
  safetyHealth, engineering, sourcing,
  LIMITS, HEAT, CONSUMABLES, MAX_ITEMS_PER_PURCHASE,
};
