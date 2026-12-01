'use strict';

/**
 * Operations 360: the park by operating domain.
 *
 *   commandCenter  one payload for the home page: a status light per domain,
 *                  the park's zones coloured by what is happening in them, the
 *                  attraction board and the latest events across domains.
 *   safety         guest safety: medical calls, lost children, environmental
 *                  exposure, heat, and safety-critical sensors.
 *   security       altercations, restricted-area access, unattended bags,
 *                  perimeter breaches, loitering and camera coverage.
 *   maintenance    asset health and the predictive-maintenance horizon, with
 *                  the attraction board.
 *   guestFlow      where guests are, how long they wait, and gate arrivals.
 *
 * The generator writes one security_events table for both safety and security
 * events; DOMAINS below says which event types and device types belong to
 * which domain, so every page and light splits them the same way.
 *
 * Pure functions of (engine, opts), like the rest of server/analytics.
 */

const { sql, periodDays } = require('../db/sql');
const d = require('../db/dialect');
const park = require('./park');
const park360 = require('./park360');
const iot = require('./iot');
const { round1, round2, num, asDay, delta } = require('./util');

const HOUR_MS = 3_600_000;
const SERIOUS = ['HIGH', 'CRITICAL'];
const SEVERITY_RANK = { CRITICAL: 0, HIGH: 1, MEDIUM: 2, LOW: 3 };
const STATUS_RANK = { crit: 3, warn: 2, ok: 1, off: 0 };

const DOMAINS = {
  safety: {
    label: 'Safety',
    eventTypes: ['medical_assist', 'lost_child'],
    deviceTypes: ['safety_sensor', 'structural_sensor', 'hydraulic_sensor', 'water_quality', 'air_quality'],
  },
  security: {
    label: 'Security',
    eventTypes: ['altercation', 'restricted_access', 'unattended_bag'],
    deviceTypes: ['perimeter_sensor', 'camera'],
  },
  maintenance: {
    label: 'Maintenance',
    deviceTypes: ['ride_sensor', 'energy_monitor', 'smart_trash', 'smart_restroom', 'smart_lighting', 'acoustic_sensor', 'weather_station'],
  },
  guestFlow: { label: 'Guest flow' },
};

/** Thresholds for the domain lights, in one reviewable place. */
const THRESHOLDS = {
  waitWarnMinutes: 45,
  waitCritMinutes: 75,
  staleDeviceMinutes: 15,
  // Areas with fewer guests than this in the last hour are left out of the
  // longest-wait light.
  minQueueGuests: 5,
};

const ALL_EVENT_TYPES = [...DOMAINS.safety.eventTypes, ...DOMAINS.security.eventTypes];

function domainOfEvent(type) {
  return DOMAINS.safety.eventTypes.includes(type) ? 'safety' : 'security';
}

/**
 * Cameras count crowds (guest flow) and dwell time (loitering: security). A
 * headcount far BELOW normal is not a crowd but a camera that cannot see:
 * that is a coverage problem, so security. Pass observed and expected to tell
 * them apart; `metric` may also be 'people_count_low' from a query that did.
 */
function domainOfDevice(type, metric = null, observed = null, expected = null) {
  if (metric === 'people_count_low') return 'security';
  if (type === 'camera' && metric === 'people_count') {
    return observed != null && expected != null && Number(observed) < Number(expected) ? 'security' : 'guestFlow';
  }
  if (DOMAINS.safety.deviceTypes.includes(type)) return 'safety';
  if (DOMAINS.security.deviceTypes.includes(type)) return 'security';
  return 'maintenance';
}

function worst(statuses) {
  return statuses.reduce((w, s) => (STATUS_RANK[s] > STATUS_RANK[w] ? s : w), 'ok');
}

function toDate(v) {
  if (v == null) return null;
  const dt = v instanceof Date ? v : new Date(String(v).replace(' ', 'T'));
  return Number.isNaN(dt.getTime()) ? null : dt;
}

function iso(v) {
  const dt = toDate(v);
  return dt ? dt.toISOString() : null;
}

/** Floor to the minute so repeated polls render identical SQL and hit the cache. */
function minuteNow(now = new Date()) {
  return new Date(Math.floor(now.getTime() / 60_000) * 60_000);
}

/** 24 hourly buckets ending at now's hour, zero-filled. */
function hourly(rows, now, key = 'value') {
  const byKey = new Map(rows.map((r) => [`${asDay(r.day)}T${num(r.hour)}`, num(r[key])]));
  const end = new Date(now);
  end.setUTCMinutes(0, 0, 0);
  const out = [];
  for (let i = 23; i >= 0; i -= 1) {
    const t = new Date(end.getTime() - i * HOUR_MS);
    out.push({ hour: t.toISOString(), value: byKey.get(`${t.toISOString().slice(0, 10)}T${t.getUTCHours()}`) || 0 });
  }
  return out;
}

async function tryGenerator(fn) {
  try { return await fn(); } catch { return null; }
}

function avgAvailability(rides) {
  const xs = rides.map((r) => r.availabilityPercent).filter((v) => v != null);
  return xs.length ? round1(xs.reduce((a, b) => a + b, 0) / xs.length) : '-';
}

// ---------------------------------------------------------------------------
// Park layout: zones as the map draws them
// ---------------------------------------------------------------------------

/**
 * Every place an event can be reported: the ten guest areas, plus the IoT
 * zones outside them (parking, perimeter, power). The page lays these out;
 * the server only says what is happening in each.
 */
const SUPPORT_ZONES = ['Parking Lot A', 'Parking Lot B', 'Parking Lot C', 'Perimeter North', 'Perimeter South', 'Main Power Station'];
const GUEST_AREAS = [
  'Entrance Gates', 'Main Street Plaza', 'Fantasy Kingdom', 'Adventure Land', 'Tomorrow World',
  'Wild West Town', 'Enchanted Forest', 'Dragon Heights', 'Princess Gardens', 'Pirate Cove',
];

/** Guest area when there is one, else the IoT zone (parking, perimeter, power). */
function zoneKey(area, zone) {
  return area || zone || 'Unknown';
}

// ---------------------------------------------------------------------------
// Attractions: the generator's ride state
// ---------------------------------------------------------------------------

/**
 * Every attraction's state now and its record over [from, now]: minutes open,
 * down, in maintenance and held, breakdowns, and availability (open minutes
 * over operating minutes). From ride_events, integrated here because the two
 * engines share no way to pair each event with the next.
 *
 * Returns null when the generator has no ride_events table yet (it predates
 * field operations), so callers can fall back.
 */
async function rideRecord(engine, { from, now }) {
  let rows;
  try {
    // A day before the window, for the state each ride was in when it opened.
    rows = await engine.query(sql`
      SELECT attraction, area, status, reason, ts
      FROM ride_events
      WHERE ts >= ${new Date(from.getTime() - 24 * HOUR_MS)} AND ts <= ${now}
      ORDER BY attraction, ts`, { label: 'ops.rides' });
  } catch (err) {
    if (/ride_events/.test(err.message)) return null;
    throw err;
  }
  const by = new Map();
  for (const r of rows) {
    if (!by.has(r.attraction)) by.set(r.attraction, { attraction: r.attraction, area: r.area, events: [] });
    by.get(r.attraction).events.push({ ...r, at: toDate(r.ts) });
  }
  return [...by.values()].map(({ attraction, area, events }) => {
    const minutes = { open: 0, delayed: 0, down: 0, maintenance: 0 };
    let breakdowns = 0;
    let lastDown = null;
    for (let i = 0; i < events.length; i += 1) {
      const e = events[i];
      const start = Math.max(e.at.getTime(), from.getTime());
      const end = Math.min((events[i + 1]?.at || now).getTime(), now.getTime());
      if (end > start && e.status in minutes) minutes[e.status] += (end - start) / 60_000;
      if (e.status === 'down' && e.at >= from) { breakdowns += 1; lastDown = e; }
    }
    const last = events[events.length - 1];
    const operating = minutes.open + minutes.delayed + minutes.down + minutes.maintenance;
    return {
      attraction,
      area,
      status: last.status,
      reason: last.reason,
      since: iso(last.at),
      breakdowns,
      lastBreakdown: lastDown ? { at: iso(lastDown.at), reason: lastDown.reason } : null,
      minutes: Object.fromEntries(Object.entries(minutes).map(([k, v]) => [k, Math.round(v)])),
      availabilityPercent: operating ? round1((minutes.open / operating) * 100) : null,
    };
  }).sort((a, b) => a.attraction.localeCompare(b.attraction));
}

// ---------------------------------------------------------------------------
// Command Center
// ---------------------------------------------------------------------------

async function commandCenter(engine, { generator = null, now: at = new Date() } = {}) {
  const now = minuteNow(at);
  const lastHour = new Date(now.getTime() - HOUR_MS);
  const last24 = new Date(now.getTime() - 24 * HOUR_MS);
  const last7d = d.daysAgo(7, now);
  const in24 = new Date(now.getTime() + 24 * HOUR_MS);
  const day = d.dayOf('ts');
  const hour = d.hourOf('ts');
  const staleCutoff = new Date(now.getTime() - THRESHOLDS.staleDeviceMinutes * 60_000);

  const [live, rides] = await Promise.all([
    generator ? tryGenerator(() => generator.liveState()) : null,
    rideRecord(engine, { from: last24, now }),
  ]);

  const [
    eventRows, eventHourly, recentEvents, anomalyRows, anomalyHourly, recentAnomalies,
    maintenanceRows, deviceRows, waitRows, crowdRows, attractionRows, envRows,
  ] = await Promise.all([
    // Events in the last 24h and 7d, per type and severity and place.
    engine.query(sql`
      SELECT event_type, severity, area, zone,
             SUM(CASE WHEN ts >= ${lastHour} THEN 1 ELSE 0 END) AS last_hour,
             SUM(CASE WHEN ts >= ${last24} THEN 1 ELSE 0 END) AS last_24h,
             COUNT(*) AS last_7d
      FROM security_events
      WHERE ts >= ${last7d} AND ts <= ${now}
      GROUP BY event_type, severity, area, zone`, { label: 'cc.events' }),
    engine.query(sql`
      SELECT ${day} AS day, ${hour} AS hour,
             SUM(CASE WHEN event_type IN ${DOMAINS.safety.eventTypes} THEN 1 ELSE 0 END) AS safety,
             SUM(CASE WHEN event_type IN ${DOMAINS.security.eventTypes} THEN 1 ELSE 0 END) AS security
      FROM security_events
      WHERE ts >= ${last24} AND ts <= ${now}
      GROUP BY ${day}, ${hour}`, { label: 'cc.eventHourly' }),
    engine.query(sql`
      SELECT id, ts, event_type, severity, zone, area, description
      FROM security_events
      WHERE ts >= ${last24} AND ts <= ${now}
      ORDER BY ts DESC
      LIMIT 60`, { label: 'cc.recentEvents' }),
    // Anomalies by the domain of the device that raised them.
    engine.query(sql`
      SELECT dv.device_type AS device_type,
             CASE WHEN a.metric = 'people_count' AND a.observed < a.expected THEN 'people_count_low' ELSE a.metric END AS metric,
             a.severity AS severity, dv.area AS area, dv.zone AS zone,
             SUM(CASE WHEN a.ts >= ${lastHour} THEN 1 ELSE 0 END) AS last_hour,
             COUNT(*) AS last_24h
      FROM iot_anomalies a
      JOIN iot_devices dv ON dv.device_id = a.device_id
      WHERE a.ts >= ${last24} AND a.ts <= ${now}
      GROUP BY dv.device_type,
               CASE WHEN a.metric = 'people_count' AND a.observed < a.expected THEN 'people_count_low' ELSE a.metric END,
               a.severity, dv.area, dv.zone`, { label: 'cc.anomalies' }),
    engine.query(sql`
      SELECT ${d.dayOf('a.ts')} AS day, ${d.hourOf('a.ts')} AS hour,
             SUM(CASE WHEN dv.device_type IN ${DOMAINS.safety.deviceTypes} THEN 1 ELSE 0 END) AS safety,
             SUM(CASE WHEN dv.device_type IN ${DOMAINS.security.deviceTypes}
                       AND NOT (a.metric = 'people_count' AND a.observed >= a.expected) THEN 1 ELSE 0 END) AS security,
             SUM(CASE WHEN a.metric = 'people_count' AND a.observed >= a.expected THEN 1 ELSE 0 END) AS crowd,
             SUM(CASE WHEN dv.device_type IN ${DOMAINS.maintenance.deviceTypes} THEN 1 ELSE 0 END) AS maintenance
      FROM iot_anomalies a
      JOIN iot_devices dv ON dv.device_id = a.device_id
      WHERE a.ts >= ${last24} AND a.ts <= ${now}
      GROUP BY ${d.dayOf('a.ts')}, ${d.hourOf('a.ts')}`, { label: 'cc.anomalyHourly' }),
    engine.query(sql`
      SELECT a.id AS id, a.ts AS ts, a.severity AS severity, a.anomaly_type AS anomaly_type, a.metric AS metric,
             a.observed AS observed, a.expected AS expected,
             dv.device_id AS device_id, dv.device_type AS device_type, dv.zone AS zone, dv.area AS area
      FROM iot_anomalies a
      JOIN iot_devices dv ON dv.device_id = a.device_id
      WHERE a.ts >= ${last24} AND a.ts <= ${now} AND a.severity IN ${SERIOUS}
      ORDER BY a.ts DESC
      LIMIT 40`, { label: 'cc.recentAnomalies' }),
    // Open maintenance: overdue in the last week, or due within a day.
    engine.query(sql`
      SELECT m.id AS id, m.device_id AS device_id, m.area AS area, dv.zone AS zone, m.alert_type AS alert_type,
             m.severity AS severity, m.predicted_fail AS predicted_fail, m.confidence AS confidence
      FROM maintenance_alerts m
      LEFT JOIN iot_devices dv ON dv.device_id = m.device_id
      WHERE m.resolved_at IS NULL AND m.predicted_fail >= ${last7d} AND m.predicted_fail < ${in24}
      ORDER BY m.predicted_fail`, { label: 'cc.maintenance' }),
    engine.query(sql`
      SELECT device_id, device_type, zone, area,
             CASE WHEN last_seen_at >= ${staleCutoff} THEN 1 ELSE 0 END AS reporting
      FROM iot_devices`, { label: 'cc.devices' }),
    engine.query(sql`
      SELECT area, COUNT(DISTINCT user_id) AS visitors, AVG(wait_time) AS avg_wait, MAX(wait_time) AS max_wait
      FROM movements
      WHERE ts >= ${lastHour} AND ts <= ${now}
      GROUP BY area`, { label: 'cc.waits' }),
    engine.query(sql`
      SELECT zone, area, AVG(people_count) AS avg_people, MAX(people_count) AS peak_people,
             AVG(queue_length) AS avg_queue
      FROM camera_analytics
      WHERE ts >= ${lastHour} AND ts <= ${now}
      GROUP BY zone, area`, { label: 'cc.crowd' }),
    engine.query(sql`
      SELECT ${d.jsonField('activity', 'name')} AS attraction, area,
             COUNT(*) AS riders, AVG(wait_time) AS avg_wait, MAX(wait_time) AS max_wait
      FROM movements
      WHERE ts >= ${lastHour} AND ts <= ${now}
        AND ${d.jsonField('activity', 'type')} = 'attraction'
      GROUP BY ${d.jsonField('activity', 'name')}, area`, { label: 'cc.attractions' }),
    // Latest environmental samples outside their limit, in the last hour.
    engine.query(sql`
      SELECT metric, zone, area, COUNT(*) AS breaches
      FROM iot_readings
      WHERE ts >= ${lastHour} AND ts <= ${now}
        AND ((metric = 'chlorine' AND (value < ${park360.LIMITS.chlorine.min} OR value > ${park360.LIMITS.chlorine.max}))
          OR (metric = 'ph' AND (value < ${park360.LIMITS.ph.min} OR value > ${park360.LIMITS.ph.max}))
          OR (metric = 'pm25' AND value > ${park360.LIMITS.pm25.max})
          OR (metric = 'co2' AND value > ${park360.LIMITS.co2.max})
          OR (metric = 'sound_level' AND value > ${park360.LIMITS.sound_level.max}))
      GROUP BY metric, zone, area`, { label: 'cc.environment' }),
  ]);

  // ---- per-domain tallies --------------------------------------------------
  const tally = () => ({ lastHour: 0, last24h: 0, last7d: 0, seriousLastHour: 0, criticalLastHour: 0, serious24h: 0 });
  const events = { safety: tally(), security: tally() };
  const byType = {};
  for (const r of eventRows) {
    const dom = domainOfEvent(r.event_type);
    const t = events[dom];
    const h = num(r.last_hour); const d24 = num(r.last_24h); const d7 = num(r.last_7d);
    t.lastHour += h; t.last24h += d24; t.last7d += d7;
    if (SERIOUS.includes(r.severity)) { t.seriousLastHour += h; t.serious24h += d24; }
    if (r.severity === 'CRITICAL') t.criticalLastHour += h;
    byType[r.event_type] = (byType[r.event_type] || 0) + d24;
  }
  const anomalies = { safety: tally(), security: tally(), maintenance: tally(), guestFlow: tally() };
  for (const r of anomalyRows) {
    const t = anomalies[domainOfDevice(r.device_type, r.metric)];
    t.lastHour += num(r.last_hour); t.last24h += num(r.last_24h);
    if (SERIOUS.includes(r.severity)) t.seriousLastHour += num(r.last_hour);
    if (r.severity === 'CRITICAL') t.criticalLastHour += num(r.last_hour);
  }

  const maintenance = maintenanceRows.map((r) => {
    const fail = toDate(r.predicted_fail);
    return {
      id: r.id, deviceId: r.device_id, area: r.area, zone: r.zone, alertType: r.alert_type, severity: r.severity,
      predictedFailure: iso(fail), confidence: r.confidence == null ? null : round2(r.confidence),
      hoursUntil: fail ? round1((fail - now) / HOUR_MS) : null,
    };
  });
  const overdue = maintenance.filter((m) => m.hoursUntil != null && m.hoursUntil < 0);
  const due24h = maintenance.filter((m) => m.hoursUntil != null && m.hoursUntil >= 0);
  const devices = deviceRows.length;
  const silent = deviceRows.filter((r) => !num(r.reporting));
  const silentCameras = silent.filter((r) => r.device_type === 'camera').length;
  const cameras = deviceRows.filter((r) => r.device_type === 'camera').length;
  const envBreaches = envRows.reduce((s, r) => s + num(r.breaches), 0);

  const waits = waitRows.map((r) => ({
    area: r.area, visitors: num(r.visitors), avgWaitMinutes: round1(r.avg_wait), maxWaitMinutes: num(r.max_wait),
  })).sort((a, b) => b.avgWaitMinutes - a.avgWaitMinutes);
  // An area with a handful of guests is not a queue: one long wait is noise.
  const longest = waits.find((w) => w.visitors >= THRESHOLDS.minQueueGuests) || null;
  const crowdByArea = new Map();
  for (const r of crowdRows) {
    const key = zoneKey(r.area, r.zone);
    const c = crowdByArea.get(key) || { avgPeople: 0, peakPeople: 0, avgQueue: 0, n: 0 };
    c.avgPeople += num(r.avg_people); c.avgQueue += num(r.avg_queue); c.n += 1;
    c.peakPeople = Math.max(c.peakPeople, num(r.peak_people));
    crowdByArea.set(key, c);
  }
  const crowdPeak = [...crowdByArea.entries()]
    .map(([k, c]) => ({ zone: k, avgPeople: round1(c.avgPeople / c.n), peakPeople: c.peakPeople }))
    .sort((a, b) => b.avgPeople - a.avgPeople)[0] || null;

  // ---- domain lights -------------------------------------------------------
  const evHourly = hourly(eventHourly.map((r) => ({ ...r, value: r.safety })), now);
  const secHourly = hourly(eventHourly.map((r) => ({ ...r, value: r.security })), now);
  const anSafety = hourly(anomalyHourly.map((r) => ({ ...r, value: r.safety })), now);
  const anSecurity = hourly(anomalyHourly.map((r) => ({ ...r, value: r.security })), now);
  const anMaint = hourly(anomalyHourly.map((r) => ({ ...r, value: r.maintenance })), now);
  const add = (a, b) => a.map((p, i) => ({ hour: p.hour, value: p.value + (b[i]?.value || 0) }));

  const sevStatus = (e, a) => (e.criticalLastHour > 0 || a.criticalLastHour > 0 ? 'crit'
    : e.seriousLastHour > 0 || a.seriousLastHour > 0 ? 'warn' : 'ok');

  const safetyStatus = worst([sevStatus(events.safety, anomalies.safety), envBreaches > 0 ? 'warn' : 'ok']);
  const securityStatus = worst([
    sevStatus(events.security, anomalies.security),
    cameras && silentCameras / cameras >= 0.1 ? 'crit' : silentCameras > 0 ? 'warn' : 'ok',
  ]);
  const downNow = rides ? rides.filter((r) => r.status === 'down').length : 0;
  const maintNow = rides ? rides.filter((r) => r.status === 'maintenance').length : 0;
  const maintenanceStatus = overdue.some((m) => SERIOUS.includes(m.severity)) || downNow >= 3 ? 'crit'
    : downNow || overdue.length || due24h.length || silent.length || anomalies.maintenance.criticalLastHour ? 'warn' : 'ok';
  const wait = longest ? longest.avgWaitMinutes : 0;
  // Crowding is judged by the cameras' own alarms (a headcount far above that
  // camera's norm), not by an absolute headcount: zones differ too much.
  const crowd = anomalies.guestFlow;
  const flowStatus = worst([
    wait >= THRESHOLDS.waitCritMinutes ? 'crit' : wait >= THRESHOLDS.waitWarnMinutes ? 'warn' : 'ok',
    crowd.criticalLastHour > 0 ? 'crit' : crowd.seriousLastHour > 0 ? 'warn' : 'ok',
  ]);

  const domains = {
    safety: {
      key: 'safety', label: 'Safety', status: safetyStatus, link: '/safety',
      headline: { label: 'Safety calls 24h', value: events.safety.last24h },
      reason: `${byType.medical_assist || 0} medical, ${byType.lost_child || 0} lost child in 24h; ${anomalies.safety.seriousLastHour} serious sensor alarm${anomalies.safety.seriousLastHour === 1 ? '' : 's'} and ${envBreaches} environmental breach${envBreaches === 1 ? '' : 'es'} last hour`,
      metrics: [
        { label: 'Serious, last hour', value: events.safety.seriousLastHour },
        { label: 'Sensor alarms, last hour', value: anomalies.safety.lastHour },
        { label: 'Env. breaches', value: envBreaches },
      ],
      spark: add(evHourly, anSafety),
    },
    security: {
      key: 'security', label: 'Security', status: securityStatus, link: '/security',
      headline: { label: 'Security events 24h', value: events.security.last24h },
      reason: `${events.security.seriousLastHour} high/critical event${events.security.seriousLastHour === 1 ? '' : 's'} and ${anomalies.security.seriousLastHour} serious perimeter or loitering alarm${anomalies.security.seriousLastHour === 1 ? '' : 's'} last hour; ${silentCameras} of ${cameras} cameras silent`,
      metrics: [
        { label: 'Serious, last hour', value: events.security.seriousLastHour },
        { label: 'Perimeter/camera alarms', value: anomalies.security.lastHour },
        { label: 'Cameras online', value: `${cameras - silentCameras}/${cameras}` },
      ],
      spark: add(secHourly, anSecurity),
    },
    maintenance: {
      key: 'maintenance', label: 'Maintenance', status: maintenanceStatus, link: '/maintenance',
      headline: rides
        ? { label: 'Rides down now', value: downNow + maintNow }
        : { label: 'Work due 24h', value: due24h.length + overdue.length },
      reason: `${rides ? `${downNow} ride${downNow === 1 ? '' : 's'} down, ${maintNow} in maintenance; ` : ''}${overdue.length} past predicted failure, ${due24h.length} due within 24h; ${silent.length} of ${devices} devices silent`,
      metrics: [
        { label: 'Work due 24h', value: due24h.length + overdue.length },
        { label: rides ? 'Ride availability' : 'Overdue', value: rides ? `${avgAvailability(rides)}%` : overdue.length },
        { label: 'Devices reporting', value: `${devices - silent.length}/${devices}` },
      ],
      spark: anMaint,
    },
    guestFlow: {
      key: 'guestFlow', label: 'Guest flow', status: flowStatus, link: '/guest-flow',
      headline: { label: 'Guests in park', value: live ? num(live.activeVisitors) : waits.reduce((s, w) => s + w.visitors, 0) },
      reason: `${longest ? `longest wait ${longest.avgWaitMinutes} min in ${longest.area}` : 'no queues in the last hour'}; ${crowd.lastHour} crowding alarm${crowd.lastHour === 1 ? '' : 's'} last hour`,
      metrics: [
        { label: 'Longest avg wait', value: longest ? `${longest.avgWaitMinutes} min` : '-' },
        { label: 'Crowding alarms', value: crowd.lastHour },
        { label: 'Busiest zone', value: crowdPeak ? crowdPeak.zone : '-' },
      ],
      spark: hourly(anomalyHourly.map((r) => ({ ...r, value: r.crowd })), now),
    },
  };

  // ---- zones ---------------------------------------------------------------
  const zones = new Map();
  const zoneOf = (key) => {
    if (!zones.has(key)) {
      zones.set(key, {
        key, kind: GUEST_AREAS.includes(key) ? 'guest' : 'support',
        safety: 0, security: 0, anomalies: 0, maintenance: 0, worstSeverity: null,
        visitors: null, avgWaitMinutes: null, avgPeople: null,
      });
    }
    return zones.get(key);
  };
  for (const a of GUEST_AREAS) zoneOf(a);
  for (const z of SUPPORT_ZONES) zoneOf(z);
  const bump = (z, sev) => {
    if (z.worstSeverity == null || (SEVERITY_RANK[sev] ?? 9) < (SEVERITY_RANK[z.worstSeverity] ?? 9)) z.worstSeverity = sev;
  };
  for (const r of eventRows) {
    const h = num(r.last_hour);
    if (!h) continue;
    const z = zoneOf(zoneKey(r.area, r.zone));
    z[domainOfEvent(r.event_type)] += h;
    bump(z, r.severity);
  }
  for (const r of anomalyRows) {
    const h = num(r.last_hour);
    if (!h) continue;
    const z = zoneOf(zoneKey(r.area, r.zone));
    z.anomalies += h;
    if (SERIOUS.includes(r.severity)) bump(z, r.severity);
  }
  for (const m of [...overdue, ...due24h]) {
    const z = zoneOf(zoneKey(m.area, m.zone));
    z.maintenance += 1;
    bump(z, m.hoursUntil < 0 ? 'HIGH' : 'MEDIUM');
  }
  for (const w of waits) Object.assign(zoneOf(w.area), { visitors: w.visitors, avgWaitMinutes: w.avgWaitMinutes });
  for (const [key, c] of crowdByArea) zoneOf(key).avgPeople = round1(c.avgPeople / c.n);
  const zoneList = [...zones.values()].map((z) => ({
    ...z,
    status: z.worstSeverity === 'CRITICAL' ? 'crit' : SERIOUS.includes(z.worstSeverity) ? 'warn'
      : (z.avgWaitMinutes ?? 0) >= THRESHOLDS.waitCritMinutes && (z.visitors ?? 0) >= THRESHOLDS.minQueueGuests ? 'warn' : 'ok',
  }));

  // ---- attractions -----------------------------------------------------------
  // The generator's ride state when it reports one; otherwise inferred from
  // queues and predicted failures (a generator from before field operations).
  const queueBy = new Map(attractionRows.filter((r) => r.attraction).map((r) => [r.attraction, r]));
  const attractions = rides ? rides.map((r) => {
    const q = queueBy.get(r.attraction);
    return {
      attraction: r.attraction,
      area: r.area,
      status: r.status,
      reason: r.status === 'open' ? null : r.reason,
      since: r.since,
      riders: num(q?.riders),
      avgWaitMinutes: q ? round1(q.avg_wait) : null,
      maxWaitMinutes: q ? num(q.max_wait) : null,
      breakdowns24h: r.breakdowns,
      availabilityPercent: r.availabilityPercent,
      source: 'generator',
    };
  }) : attractionRows.filter((r) => r.attraction).map((r) => {
    const areaMaint = [...overdue, ...due24h].filter((m) => m.area === r.area);
    const avgWait = round1(r.avg_wait);
    const atRisk = areaMaint.some((m) => m.hoursUntil < 0);
    return {
      attraction: r.attraction,
      area: r.area,
      riders: num(r.riders),
      avgWaitMinutes: avgWait,
      maxWaitMinutes: num(r.max_wait),
      maintenanceDue: areaMaint.length,
      status: atRisk ? 'at-risk'
        : avgWait >= THRESHOLDS.waitCritMinutes && num(r.riders) >= THRESHOLDS.minQueueGuests ? 'congested' : 'operating',
      source: 'inferred',
    };
  }).sort((a, b) => a.attraction.localeCompare(b.attraction));

  // ---- feed: the latest notable items across domains ------------------------
  const feed = [
    ...recentEvents.map((r) => ({
      id: `evt:${r.id}`, sourceId: r.id, source: 'event', domain: domainOfEvent(r.event_type),
      severity: r.severity, type: r.event_type, title: r.event_type.replace(/_/g, ' '),
      detail: r.description, zone: r.zone, area: r.area, at: iso(r.ts),
    })),
    ...recentAnomalies.map((r) => ({
      id: `anm:${r.id}`, sourceId: r.id, source: 'anomaly', domain: domainOfDevice(r.device_type, r.metric, r.observed, r.expected),
      severity: r.severity, type: r.anomaly_type, title: `${String(r.anomaly_type).replace(/_/g, ' ')} on ${r.device_id}`,
      detail: `${r.metric}: ${round2(r.observed)} vs expected ${round2(r.expected)}`, zone: r.zone, area: r.area, at: iso(r.ts),
    })),
    ...overdue.map((m) => ({
      id: `mnt:${m.id}`, sourceId: m.id, source: 'maintenance', domain: 'maintenance',
      severity: SERIOUS.includes(m.severity) ? 'HIGH' : 'MEDIUM', type: m.alertType,
      title: `${String(m.alertType).replace(/_/g, ' ')} on ${m.deviceId || 'asset'}`,
      detail: `predicted failure ${Math.abs(m.hoursUntil)}h ago`, zone: m.zone, area: m.area, at: m.predictedFailure,
    })),
  ].sort((a, b) => (SEVERITY_RANK[a.severity] ?? 9) - (SEVERITY_RANK[b.severity] ?? 9)
    || String(b.at).localeCompare(String(a.at)))
    .slice(0, 50);

  return {
    generatedAt: now.toISOString(),
    overall: worst(Object.values(domains).map((x) => x.status)),
    live: live ? {
      isOpen: live.isOpen !== false,
      activeVisitors: num(live.activeVisitors),
      revenueToday: round2(num(live.revenueToday)),
      weather: live.weather ? { condition: live.weather.condition, temperature: live.weather.temperature } : null,
      controls: Array.isArray(live.operationalControls) ? live.operationalControls.length : 0,
    } : null,
    domains,
    zones: zoneList,
    attractions,
    ridesSource: rides ? 'generator' : 'inferred',
    feed,
    maintenance: { overdue, due24h },
    thresholds: THRESHOLDS,
  };
}

// ---------------------------------------------------------------------------
// Domain pages
// ---------------------------------------------------------------------------

/** Guest safety: Park 360's Safety & Health, counting safety events only. */
async function safety(engine, { period = 'week' } = {}) {
  const data = await park360.safetyHealth(engine, { period, eventTypes: DOMAINS.safety.eventTypes });
  return { ...data, domain: 'safety', eventTypes: DOMAINS.safety.eventTypes };
}

async function security(engine, { period = 'week', now: at = new Date() } = {}) {
  const now = minuteNow(at);
  const days = periodDays(period);
  const from = d.daysAgo(days, now);
  const prevFrom = d.daysAgo(days * 2, now);
  const day = d.dayOf('ts');
  const hour = d.hourOf('ts');
  const staleCutoff = new Date(now.getTime() - THRESHOLDS.staleDeviceMinutes * 60_000);
  const types = DOMAINS.security.eventTypes;

  const [windowRows, zoneRows, dailyRows, hourRows, recent, perimeter, loitering, cameraRows] = await Promise.all([
    engine.query(sql`
      SELECT event_type, severity,
             SUM(CASE WHEN ts >= ${from} THEN 1 ELSE 0 END) AS current_count,
             SUM(CASE WHEN ts < ${from} THEN 1 ELSE 0 END) AS previous_count
      FROM security_events
      WHERE ts >= ${prevFrom} AND ts <= ${now} AND event_type IN ${types}
      GROUP BY event_type, severity`, { label: 'security.windows' }),
    engine.query(sql`
      SELECT zone, area, COUNT(*) AS events,
             SUM(CASE WHEN severity IN ${SERIOUS} THEN 1 ELSE 0 END) AS serious
      FROM security_events
      WHERE ts >= ${from} AND ts <= ${now} AND event_type IN ${types}
      GROUP BY zone, area`, { label: 'security.zones' }),
    engine.query(sql`
      SELECT ${day} AS day, COUNT(*) AS events,
             SUM(CASE WHEN severity IN ${SERIOUS} THEN 1 ELSE 0 END) AS serious
      FROM security_events
      WHERE ts >= ${from} AND ts <= ${now} AND event_type IN ${types}
      GROUP BY ${day}
      ORDER BY day`, { label: 'security.daily' }),
    engine.query(sql`
      SELECT ${hour} AS hour, COUNT(*) AS events
      FROM security_events
      WHERE ts >= ${from} AND ts <= ${now} AND event_type IN ${types}
      GROUP BY ${hour}`, { label: 'security.byHour' }),
    engine.query(sql`
      SELECT id, ts, event_type, severity, zone, area, description
      FROM security_events
      WHERE ts >= ${from} AND ts <= ${now} AND event_type IN ${types}
      ORDER BY CASE severity WHEN 'CRITICAL' THEN 0 WHEN 'HIGH' THEN 1 WHEN 'MEDIUM' THEN 2 ELSE 3 END, ts DESC
      LIMIT 40`, { label: 'security.recent' }),
    engine.query(sql`
      SELECT a.id AS id, a.ts AS ts, a.severity AS severity, a.observed AS observed, a.expected AS expected,
             dv.device_id AS device_id, dv.zone AS zone
      FROM iot_anomalies a
      JOIN iot_devices dv ON dv.device_id = a.device_id
      WHERE a.ts >= ${from} AND a.ts <= ${now} AND dv.device_type = 'perimeter_sensor'
      ORDER BY a.ts DESC
      LIMIT 100`, { label: 'security.perimeter' }),
    engine.query(sql`
      SELECT dv.zone AS zone, dv.area AS area, COUNT(*) AS alarms,
             SUM(CASE WHEN a.severity IN ${SERIOUS} THEN 1 ELSE 0 END) AS serious, MAX(a.observed) AS max_dwell
      FROM iot_anomalies a
      JOIN iot_devices dv ON dv.device_id = a.device_id
      WHERE a.ts >= ${from} AND a.ts <= ${now} AND a.metric = 'dwell_seconds'
      GROUP BY dv.zone, dv.area`, { label: 'security.loitering' }),
    engine.query(sql`
      SELECT device_id, zone, area, status, last_seen_at,
             CASE WHEN last_seen_at >= ${staleCutoff} THEN 1 ELSE 0 END AS reporting
      FROM iot_devices
      WHERE device_type = 'camera'`, { label: 'security.cameras' }),
  ]);

  const sum = (pred, key) => windowRows.filter(pred).reduce((s, r) => s + num(r[key]), 0);
  const all = () => true;
  const serious = (r) => SERIOUS.includes(r.severity);
  const ofType = (t) => (r) => r.event_type === t;
  const byType = types.map((t) => ({
    eventType: t,
    total: sum(ofType(t), 'current_count'),
    previous: sum(ofType(t), 'previous_count'),
    bySeverity: Object.fromEntries(['CRITICAL', 'HIGH', 'MEDIUM', 'LOW'].map((s) => [s,
      sum((r) => r.event_type === t && r.severity === s, 'current_count')])),
  }));
  const reporting = cameraRows.filter((r) => num(r.reporting)).length;
  const byHour = new Map(hourRows.map((r) => [num(r.hour), num(r.events)]));

  return {
    domain: 'security',
    period: String(period).toLowerCase(),
    window: { from: from.toISOString(), to: now.toISOString(), days },
    kpis: {
      events: delta(sum(all, 'current_count'), sum(all, 'previous_count')),
      serious: delta(sum(serious, 'current_count'), sum(serious, 'previous_count')),
      altercations: delta(sum(ofType('altercation'), 'current_count'), sum(ofType('altercation'), 'previous_count')),
      restrictedAccess: delta(sum(ofType('restricted_access'), 'current_count'), sum(ofType('restricted_access'), 'previous_count')),
      unattendedBags: delta(sum(ofType('unattended_bag'), 'current_count'), sum(ofType('unattended_bag'), 'previous_count')),
      perimeterAlarms: perimeter.length,
      perimeterAlarmsCapped: perimeter.length >= 100,
      loiteringAlarms: loitering.reduce((s, r) => s + num(r.alarms), 0),
      cameras: cameraRows.length,
      camerasReporting: reporting,
      cameraCoveragePercent: cameraRows.length ? round1((reporting / cameraRows.length) * 100) : null,
    },
    byType,
    byZone: zoneRows.map((r) => ({ zone: r.zone, area: r.area, events: num(r.events), serious: num(r.serious) }))
      .sort((a, b) => b.events - a.events),
    daily: dailyRows.map((r) => ({ day: asDay(r.day), events: num(r.events), serious: num(r.serious) })),
    byHour: Array.from({ length: 24 }, (_, h) => ({ hour: h, events: byHour.get(h) || 0 })),
    recent: recent.map((r) => ({
      id: r.id, timestamp: iso(r.ts), eventType: r.event_type, severity: r.severity,
      zone: r.zone, area: r.area, description: r.description,
    })),
    perimeter: perimeter.slice(0, 20).map((r) => ({
      id: r.id, timestamp: iso(r.ts), severity: r.severity, deviceId: r.device_id, zone: r.zone,
      breachScore: r.observed == null ? null : round2(r.observed), expected: r.expected == null ? null : round2(r.expected),
    })),
    loitering: loitering.map((r) => ({
      zone: r.zone, area: r.area, alarms: num(r.alarms), serious: num(r.serious), maxDwellSeconds: num(r.max_dwell),
    })).sort((a, b) => b.alarms - a.alarms),
    cameras: cameraRows.map((r) => ({
      deviceId: r.device_id, zone: r.zone, area: r.area, reporting: Boolean(num(r.reporting)), lastSeenAt: iso(r.last_seen_at),
    })).sort((a, b) => Number(a.reporting) - Number(b.reporting) || a.zone.localeCompare(b.zone)),
  };
}

/** Asset health and the work queue: Park 360's Engineering, plus the open alerts list. */
async function maintenance(engine, { period = 'month', now: at = new Date() } = {}) {
  const now = minuteNow(at);
  const from = d.daysAgo(periodDays(period), now);
  const [data, alerts, rides] = await Promise.all([
    park360.engineering(engine, { period }),
    iot.maintenance(engine, { top: 100 }),
    rideRecord(engine, { from, now }),
  ]);
  return { ...data, domain: 'maintenance', alerts, rides };
}

async function guestFlow(engine, { period = 'today', now: at = new Date() } = {}) {
  const now = minuteNow(at);
  const lastHour = new Date(now.getTime() - HOUR_MS);
  const last24 = new Date(now.getTime() - 24 * HOUR_MS);
  const day = d.dayOf('ts');
  const hour = d.hourOf('ts');

  const [areas, density, arrivals, attractions, flowHourly, crowdAlarms] = await Promise.all([
    park.areas(engine, { period }),
    iot.crowdDensity(engine, { hours: 1 }),
    park.arrivalsByHour(engine, { period: period === 'today' ? 'week' : period }),
    park.attractions(engine, { period, top: 30 }),
    engine.query(sql`
      SELECT ${day} AS day, ${hour} AS hour, COUNT(DISTINCT user_id) AS value, AVG(wait_time) AS wait
      FROM movements
      WHERE ts >= ${last24} AND ts <= ${now}
      GROUP BY ${day}, ${hour}`, { label: 'flow.hourly' }),
    engine.query(sql`
      SELECT a.id AS id, a.ts AS ts, a.severity AS severity, a.observed AS observed, a.expected AS expected,
             dv.zone AS zone, dv.area AS area
      FROM iot_anomalies a
      JOIN iot_devices dv ON dv.device_id = a.device_id
      WHERE a.ts >= ${last24} AND a.ts <= ${now} AND a.metric = 'people_count' AND a.observed > a.expected
      ORDER BY a.ts DESC
      LIMIT 30`, { label: 'flow.crowdAlarms' }),
  ]);
  const hourlyWait = hourly(flowHourly.map((r) => ({ ...r, value: round1(r.wait) })), now);
  const lastHourWaits = await engine.query(sql`
    SELECT area, COUNT(DISTINCT user_id) AS visitors, AVG(wait_time) AS avg_wait
    FROM movements
    WHERE ts >= ${lastHour} AND ts <= ${now}
    GROUP BY area`, { label: 'flow.lastHour' });

  return {
    domain: 'guestFlow',
    period: String(period).toLowerCase(),
    generatedAt: now.toISOString(),
    thresholds: THRESHOLDS,
    nowByArea: lastHourWaits.map((r) => ({ area: r.area, visitors: num(r.visitors), avgWaitMinutes: round1(r.avg_wait) }))
      .sort((a, b) => b.avgWaitMinutes - a.avgWaitMinutes),
    areas,
    density,
    arrivals,
    attractions,
    hourly: {
      guests: hourly(flowHourly, now),
      avgWait: hourlyWait,
    },
    crowdAlarms: crowdAlarms.map((r) => ({
      id: r.id, timestamp: iso(r.ts), severity: r.severity, zone: r.zone, area: r.area,
      people: r.observed == null ? null : Math.round(r.observed), expected: r.expected == null ? null : Math.round(r.expected),
    })),
  };
}

module.exports = {
  rideRecord, commandCenter, safety, security, maintenance, guestFlow,
  DOMAINS, THRESHOLDS, GUEST_AREAS, SUPPORT_ZONES, ALL_EVENT_TYPES, domainOfEvent, domainOfDevice,
};
