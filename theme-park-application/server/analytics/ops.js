'use strict';

/**
 * Operations overview.
 *
 * One payload for the operations console: is every subsystem up, is data still
 * arriving, and what needs a human right now. The page renders it whole, so it
 * is assembled here from independent sections run in parallel.
 *
 * Each section is `{ ok, ms, data }` or `{ ok: false, ms, error }`. A failing
 * section never fails the call — an ops view that goes blank because one query
 * timed out is worse than useless during an incident, which is exactly when
 * queries time out.
 *
 * Two data facts shape the rules below (see CLAUDE.md): the generator never
 * sets resolved_at on anomalies, security events or maintenance alerts, so
 * "open" counts for those are meaningless and everything is windowed by time
 * instead; and anomalies arrive at a steady background rate, so the IoT and
 * security lights compare the last hour against the 7-day hourly baseline
 * rather than against zero, or they would be red permanently.
 */

const { sql, raw, ident } = require('../db/sql');
const d = require('../db/dialect');
const iot = require('./iot');
const cruise = require('./cruise');
const social = require('./social');
const { round1, round2, num, asDay } = require('./util');

const HOUR_MS = 3_600_000;

/**
 * Freshness probes: the newest row in each table the dashboards depend on.
 * Thresholds are seconds of age before the row turns amber / red, sized from
 * the generator's schedules (5s tick, 60s IoT sample, 30s cruise positions,
 * 10-minute social batch). Through the NiFi → Iceberg pipeline these include
 * the ingest lag, which is the point: it is the lag ops needs to see.
 */
const FRESHNESS = [
  { key: 'movements', table: 'movements', label: 'Visitor movements', warn: 300, crit: 1800, parkHours: true },
  { key: 'purchases', table: 'purchases', label: 'Purchases', warn: 900, crit: 3600, parkHours: true },
  { key: 'social', table: 'social_posts', label: 'Social posts', warn: 1800, crit: 7200 },
  { key: 'iotReadings', table: 'iot_readings', label: 'IoT readings', warn: 300, crit: 1800 },
  { key: 'camera', table: 'camera_analytics', label: 'Camera analytics', warn: 300, crit: 1800 },
  { key: 'cruisePositions', table: 'cruise_movements', label: 'Cruise positions', warn: 300, crit: 1800 },
];

/** Status-light thresholds. One place, so the rules are reviewable. */
const THRESHOLDS = {
  waitWarnMinutes: 45,
  waitCritMinutes: 75,
  // Last-hour anomaly / security rate against the 7-day hourly average.
  rateWarnMultiple: 1.5,
  rateCritMultiple: 3,
  staleDeviceMinutes: 15,
  staleDeviceCritShare: 0.1,
  negativeShareWarn: 30,
  negativeShareCrit: 50,
  // Negative share this many points above its 7-day baseline is a spike.
  negativeSpikePoints: 10,
  slowQueryMs: 2000,
};

const SEVERITY_RANK = { CRITICAL: 0, crit: 0, HIGH: 1, warn: 2, MEDIUM: 2, LOW: 3, info: 4 };
const STATUS_RANK = { crit: 3, warn: 2, ok: 1, off: 0 };

function worst(statuses) {
  return statuses.reduce((w, s) => (STATUS_RANK[s] > STATUS_RANK[w] ? s : w), 'ok');
}

/** Normalise a timestamp from either engine (Date from pg, string from Impala). */
function toDate(v) {
  if (v == null) return null;
  // Impala returns 'YYYY-MM-DD HH:MM:SS.fff' with no zone; the process runs in
  // UTC (server/config.js), so parsing it as local time reads it as UTC.
  const dt = v instanceof Date ? v : new Date(String(v).replace(' ', 'T'));
  return Number.isNaN(dt.getTime()) ? null : dt;
}

function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** Run one section; capture its failure rather than propagating it. */
async function section(label, fn, timeoutMs) {
  const started = Date.now();
  try {
    const data = await withTimeout(Promise.resolve().then(fn), timeoutMs, label);
    return { ok: true, ms: Date.now() - started, data };
  } catch (err) {
    return { ok: false, ms: Date.now() - started, error: err.message };
  }
}

/** A generator call that resolves to null instead of throwing. */
async function tryGenerator(fn) {
  try { return await fn(); } catch { return null; }
}

/**
 * Pivot (day, hour, value) rows into 24 hourly buckets ending at `now`'s hour,
 * zero-filled, so a sparkline has a stable x-axis.
 */
function hourlyBuckets(rows, now) {
  const byKey = new Map(rows.map((r) => [`${asDay(r.day)}T${num(r.hour)}`, num(r.value)]));
  const end = new Date(now);
  end.setUTCMinutes(0, 0, 0);
  const out = [];
  for (let i = 23; i >= 0; i -= 1) {
    const t = new Date(end.getTime() - i * HOUR_MS);
    const key = `${t.toISOString().slice(0, 10)}T${t.getUTCHours()}`;
    out.push({ hour: t.toISOString(), value: round2(byKey.get(key) || 0) });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Sections
// ---------------------------------------------------------------------------

async function services({ engine, generator, ai, vector, agents, probe }) {
  const q = engine.report();
  return {
    application: { status: 'ok', uptimeSeconds: Math.floor(process.uptime()) },
    queryEngine: {
      engine: engine.engineName,
      ready: engine.isReady(),
      queries: q.queries,
      errors: q.errors,
      avgMs: q.avgMs,
      slowest: q.slowest,
      cacheHitRate: q.cache.hitRate,
    },
    generator: generator
      ? {
        reachable: Boolean(probe?.reachable),
        status: probe?.status || null,
        simulationRunning: probe?.reachable ? Boolean(probe.simulation?.running) : null,
        error: probe?.reachable ? null : (probe?.error || 'unreachable'),
      }
      : { reachable: false, simulationRunning: null, error: 'not configured' },
    llm: { configured: ai ? ai.isConfigured() : false },
    vectorSearch: { available: vector ? vector.isAvailable() : false },
    agents: agents ? agents.report() : null,
  };
}

async function freshness(engine, { now, parkOpen }) {
  // Independent probes, so one missing table reports itself and not the rest.
  return Promise.all(FRESHNESS.map(async (f) => {
    try {
      const row = await engine.one(sql`SELECT MAX(ts) AS latest FROM ${raw(ident(f.table))}`,
        { label: `ops.freshness.${f.key}`, cache: false });
      const latest = toDate(row?.latest);
      const ageSeconds = latest ? Math.max(0, Math.round((now - latest) / 1000)) : null;
      let status = ageSeconds == null ? 'crit' : ageSeconds >= f.crit ? 'crit' : ageSeconds >= f.warn ? 'warn' : 'ok';
      let note = null;
      // Guest activity stops when the park closes; that is not a pipeline fault.
      if (f.parkHours && parkOpen === false && status !== 'ok') {
        status = 'ok';
        note = 'park closed';
      }
      return {
        key: f.key, table: f.table, label: f.label,
        latest: latest ? latest.toISOString() : null,
        ageSeconds, warnSeconds: f.warn, critSeconds: f.crit, status, note,
      };
    } catch (err) {
      return {
        key: f.key, table: f.table, label: f.label, latest: null, ageSeconds: null,
        warnSeconds: f.warn, critSeconds: f.crit, status: 'crit', error: err.message,
      };
    }
  }));
}

async function parkNow(engine, { now, live }) {
  const lastHour = new Date(now.getTime() - HOUR_MS);
  const last15 = new Date(now.getTime() - 15 * 60_000);
  const last24 = new Date(now.getTime() - 24 * HOUR_MS);
  const today = d.startOfToday(now);
  const todayDay = today.toISOString().slice(0, 10);
  const day = d.dayOf('ts');
  const hour = d.hourOf('ts');

  const [waits, cameras, revenueToday, adjustmentsToday, inPark, revenueHourly, movementHourly] = await Promise.all([
    engine.query(sql`
      SELECT area, COUNT(*) AS movements, COUNT(DISTINCT user_id) AS visitors,
             AVG(wait_time) AS avg_wait, MAX(wait_time) AS max_wait
      FROM movements
      WHERE ts >= ${lastHour}
      GROUP BY area`, { label: 'ops.park.waits' }),
    engine.query(sql`
      SELECT area, AVG(people_count) AS avg_people, AVG(queue_length) AS avg_queue,
             MAX(queue_length) AS peak_queue
      FROM camera_analytics
      WHERE ts >= ${last15} AND area IS NOT NULL
      GROUP BY area`, { label: 'ops.park.cameras' }),
    engine.one(sql`
      SELECT COALESCE(SUM(amount), 0) AS revenue, COUNT(*) AS transactions
      FROM purchases WHERE ts >= ${today}`, { label: 'ops.park.revenueToday' }),
    engine.one(sql`
      SELECT COALESCE(SUM(amount), 0) AS revenue
      FROM revenue_adjustments WHERE ts >= ${today}`, { label: 'ops.park.adjustmentsToday' }),
    engine.one(sql`
      SELECT COUNT(*) AS in_park FROM visits
      WHERE visit_date >= ${todayDay} AND is_active`, { label: 'ops.park.inPark' }),
    engine.query(sql`
      SELECT ${day} AS day, ${hour} AS hour, SUM(amount) AS value
      FROM purchases WHERE ts >= ${last24}
      GROUP BY ${day}, ${hour}`, { label: 'ops.park.revenueHourly' }),
    engine.query(sql`
      SELECT ${day} AS day, ${hour} AS hour, COUNT(*) AS value
      FROM movements WHERE ts >= ${last24}
      GROUP BY ${day}, ${hour}`, { label: 'ops.park.movementHourly' }),
  ]);

  // Areas are the union of live population, recent movements and cameras.
  const areas = new Map();
  const area = (name) => {
    if (!areas.has(name)) {
      areas.set(name, {
        area: name, population: null, visitorsLastHour: 0, avgWaitMinutes: 0, maxWaitMinutes: 0,
        cameraAvgPeople: null, cameraAvgQueue: null, cameraPeakQueue: null,
      });
    }
    return areas.get(name);
  };
  for (const [name, n] of Object.entries(live?.areaPopulation || {})) area(name).population = num(n);
  for (const r of waits) {
    Object.assign(area(r.area), {
      visitorsLastHour: num(r.visitors),
      avgWaitMinutes: round1(r.avg_wait),
      maxWaitMinutes: num(r.max_wait),
    });
  }
  for (const r of cameras) {
    Object.assign(area(r.area), {
      cameraAvgPeople: round1(r.avg_people),
      cameraAvgQueue: round1(r.avg_queue),
      cameraPeakQueue: num(r.peak_queue),
    });
  }

  const sqlRevenue = num(revenueToday?.revenue) + num(adjustmentsToday?.revenue);

  return {
    // Live figures come from the generator when it answers; the SQL figures are
    // always present so the tiles never go blank when it does not.
    source: live ? 'live' : 'analytics',
    isOpen: live ? live.isOpen !== false : null,
    activeVisitors: live ? num(live.activeVisitors) : num(inPark?.in_park),
    revenueToday: round2(live ? num(live.revenueToday) : sqlRevenue),
    analytics: {
      activeVisitors: num(inPark?.in_park),
      revenueToday: round2(sqlRevenue),
      transactionsToday: num(revenueToday?.transactions),
    },
    weather: live?.weather
      ? { condition: live.weather.condition, temperature: live.weather.temperature }
      : null,
    operationalControls: Array.isArray(live?.operationalControls) ? live.operationalControls.length : null,
    areas: [...areas.values()].sort((a, b) => b.avgWaitMinutes - a.avgWaitMinutes),
    series: {
      revenue: hourlyBuckets(revenueHourly, now),
      movements: hourlyBuckets(movementHourly, now),
    },
  };
}

async function iotSection(engine, { now }) {
  const lastHour = new Date(now.getTime() - HOUR_MS);
  const last24 = new Date(now.getTime() - 24 * HOUR_MS);
  const last7d = d.daysAgo(7, now);
  const in7d = new Date(now.getTime() + 7 * 24 * HOUR_MS);
  const day = d.dayOf('ts');
  const hour = d.hourOf('ts');

  // Each window counted by severity in one pass with CASE sums, rather than
  // three queries over the same rows.
  const rateBySeverity = (table, label) => engine.query(sql`
    SELECT severity,
           SUM(CASE WHEN ts >= ${lastHour} THEN 1 ELSE 0 END) AS last_hour,
           SUM(CASE WHEN ts >= ${last24} THEN 1 ELSE 0 END) AS last_24h,
           COUNT(*) AS last_7d
    FROM ${raw(ident(table))}
    WHERE ts >= ${last7d}
    GROUP BY severity`, { label });

  const [anomalyRates, securityRates, anomalyHourly, recentAnomalies, recentSecurity,
    stale, deviceCount, maintenanceRows] = await Promise.all([
    rateBySeverity('iot_anomalies', 'ops.iot.anomalyRates'),
    rateBySeverity('security_events', 'ops.iot.securityRates'),
    engine.query(sql`
      SELECT ${day} AS day, ${hour} AS hour, COUNT(*) AS value
      FROM iot_anomalies WHERE ts >= ${last24}
      GROUP BY ${day}, ${hour}`, { label: 'ops.iot.anomalyHourly' }),
    iot.anomalies(engine, { period: 'today', top: 15 }),
    iot.security(engine, { period: 'today', top: 10 }),
    iot.staleDevices(engine, { minutes: THRESHOLDS.staleDeviceMinutes }),
    engine.one(sql`SELECT COUNT(*) AS devices FROM iot_devices`, { label: 'ops.iot.deviceCount' }),
    // Open maintenance around now, split by predicted failure date. The
    // generator's maintenance crew repairs items a day after predicted failure
    // and agent maintenance actions resolve their targets, so open means open.
    engine.query(sql`
      SELECT m.id, m.device_id, m.attraction, m.area, m.alert_type, m.severity,
             m.predicted_fail, m.confidence
      FROM maintenance_alerts m
      WHERE m.predicted_fail >= ${last7d} AND m.predicted_fail < ${in7d}
        AND m.resolved_at IS NULL
      ORDER BY m.predicted_fail`, { label: 'ops.iot.maintenance' }),
  ]);

  const rates = (rows) => {
    const bySeverity = {};
    let lastHourTotal = 0; let last24hTotal = 0; let last7dTotal = 0;
    for (const r of rows) {
      bySeverity[r.severity] = { lastHour: num(r.last_hour), last24h: num(r.last_24h), last7d: num(r.last_7d) };
      lastHourTotal += num(r.last_hour); last24hTotal += num(r.last_24h); last7dTotal += num(r.last_7d);
    }
    const critHigh = (k) => num(bySeverity.CRITICAL?.[k]) + num(bySeverity.HIGH?.[k]);
    return {
      lastHour: lastHourTotal,
      last24h: last24hTotal,
      last7d: last7dTotal,
      bySeverity,
      // Critical+high in the last hour against their 7-day hourly average.
      criticalHighLastHour: critHigh('lastHour'),
      criticalHighBaselinePerHour: round2(critHigh('last7d') / (7 * 24)),
    };
  };

  const maintenance = maintenanceRows.map((r) => {
    const fail = toDate(r.predicted_fail);
    return {
      id: r.id,
      deviceId: r.device_id,
      attraction: r.attraction,
      area: r.area,
      alertType: r.alert_type,
      severity: r.severity,
      predictedFailure: fail ? fail.toISOString() : null,
      confidence: r.confidence == null ? null : round2(r.confidence),
      hoursUntil: fail ? round1((fail - now) / HOUR_MS) : null,
    };
  });
  const overdue = maintenance.filter((m) => m.hoursUntil != null && m.hoursUntil < 0);
  const due24h = maintenance.filter((m) => m.hoursUntil != null && m.hoursUntil >= 0 && m.hoursUntil < 24);
  const due7d = maintenance.filter((m) => m.hoursUntil != null && m.hoursUntil >= 0);

  return {
    devices: num(deviceCount?.devices),
    anomalies: { ...rates(anomalyRates), recent: recentAnomalies.filter((a) => a.severity === 'CRITICAL' || a.severity === 'HIGH').slice(0, 10) },
    security: { ...rates(securityRates), recent: recentSecurity.filter((e) => e.severity === 'CRITICAL' || e.severity === 'HIGH').slice(0, 5) },
    staleDevices: { count: stale.length, thresholdMinutes: THRESHOLDS.staleDeviceMinutes, devices: stale.slice(0, 10) },
    maintenance: {
      // Predicted failure passed in the last 7 days with no resolution recorded.
      overdue7d: overdue.length,
      due24h: due24h.length,
      due7d: due7d.length,
      next: [...overdue.slice(-5).reverse(), ...due24h.slice(0, 5)],
    },
    series: { anomalies: hourlyBuckets(anomalyHourly, now) },
  };
}

async function cruiseSection(engine, { now }) {
  const last24 = new Date(now.getTime() - 24 * HOUR_MS);

  const [fleet, openBySeverity, recentOpen] = await Promise.all([
    cruise.fleet(engine),
    engine.query(sql`
      SELECT severity, COUNT(*) AS open,
             SUM(CASE WHEN ts >= ${last24} THEN 1 ELSE 0 END) AS open_24h
      FROM cruise_issues
      WHERE resolved_at IS NULL
      GROUP BY severity`, { label: 'ops.cruise.open' }),
    cruise.issues(engine, { period: 'today', openOnly: true, top: 10 }),
  ]);

  const byStatus = {};
  for (const s of fleet) {
    const st = s.latest?.status || 'unknown';
    byStatus[st] = (byStatus[st] || 0) + 1;
  }
  const bySeverity = {};
  let open = 0; let open24h = 0;
  for (const r of openBySeverity) {
    bySeverity[r.severity] = { open: num(r.open), open24h: num(r.open_24h) };
    open += num(r.open); open24h += num(r.open_24h);
  }

  return {
    ships: fleet.length,
    byStatus,
    avgOccupancyPercent: fleet.length
      ? round1(fleet.reduce((s, f) => s + num(f.latest?.occupancyPercent), 0) / fleet.length) : 0,
    openIssues: { total: open, last24h: open24h, bySeverity },
    recent: recentOpen,
  };
}

async function socialSection(engine) {
  const [day, week] = await Promise.all([
    social.sentiment(engine, { period: 'today' }),
    social.sentiment(engine, { period: 'week' }),
  ]);
  const share = (s) => num(s.breakdown.find((b) => b.sentiment === 'negative')?.sharePercent);
  return {
    windowHours: 24,
    totalPosts: day.totalPosts,
    negativePosts: num(day.breakdown.find((b) => b.sentiment === 'negative')?.posts),
    negativeSharePercent: share(day),
    netSentiment: day.netSentiment,
    baseline: { windowDays: 7, negativeSharePercent: share(week), netSentiment: week.netSentiment },
  };
}

function agentsSection(agents, { now, agentsEnabled }) {
  if (!agents) return { configured: false };
  const history = agents.getHistory({ limit: 200 });
  const since = now.getTime() - 24 * HOUR_MS;
  const last24 = history.filter((h) => new Date(h.at).getTime() >= since);
  // The harness exposes its approval queue; the legacy agent system does not.
  const pending = agents.store?.listApprovals ? agents.store.listApprovals({ status: 'pending' }) : [];
  return {
    ...agents.report(),
    // Whether the sweep is meant to run at all; null when the caller did not say.
    schedulerEnabled: agentsEnabled,
    approvals: pending.slice(0, 10).map((a) => ({
      id: a.id, agentName: a.agentName, action: a.action?.type, target: a.action?.area || a.action?.attraction || a.action?.issueId || null,
      risk: a.risk, rationale: a.rationale, createdAt: a.createdAt, expiresAt: a.expiresAt,
    })),
    triggers24h: last24.filter((h) => h.status === 'triggered').length,
    errors24h: last24.filter((h) => h.status === 'error').length,
    recent: history.slice(0, 10).map((h) => ({
      agentId: h.agentId,
      agentName: h.agentName,
      status: h.status,
      severity: h.severity || null,
      summary: h.summary || h.error || null,
      actions: (h.actions || []).map((a) => a.action),
      dryRun: Boolean(h.dryRun),
      at: h.at,
    })),
  };
}

// ---------------------------------------------------------------------------
// Status lights and alerts
// ---------------------------------------------------------------------------

function light(key, label, status, reason, link = null) {
  return { key, label, status, reason, link };
}

/** Rate light: last hour of critical+high against the weekly hourly baseline. */
function rateLight(key, label, r, noun, link) {
  const base = r.criticalHighBaselinePerHour;
  const n = r.criticalHighLastHour;
  const status = n > Math.max(2, base * THRESHOLDS.rateCritMultiple) ? 'crit'
    : n > Math.max(1, base * THRESHOLDS.rateWarnMultiple) ? 'warn' : 'ok';
  return light(key, label, status, `${n} critical/high ${noun} last hour (baseline ${round1(base)}/h)`, link);
}

function buildStatus(s) {
  const lights = [];
  const svc = s.services.ok ? s.services.data : null;

  lights.push(light('application', 'Application', 'ok',
    `up ${Math.round(process.uptime() / 60)} min`));

  if (svc) {
    const q = svc.queryEngine;
    lights.push(light('queryEngine', 'Data warehouse',
      !q.ready ? 'crit' : q.avgMs > THRESHOLDS.slowQueryMs ? 'warn' : 'ok',
      !q.ready ? 'not connected' : `avg ${q.avgMs} ms, ${q.errors} errors`, '/settings'));

    const g = svc.generator;
    lights.push(light('generator', 'Generator', g.reachable ? 'ok' : 'crit',
      g.reachable ? 'reachable' : `unreachable: ${g.error}`, '/settings'));
    lights.push(light('simulation', 'Simulation',
      g.reachable ? (g.simulationRunning ? 'ok' : 'warn') : 'warn',
      g.reachable ? (g.simulationRunning ? 'running' : 'stopped') : 'unknown, generator unreachable', '/settings'));

    lights.push(light('llm', 'LLM', svc.llm.configured ? 'ok' : 'off',
      svc.llm.configured ? 'configured' : 'not configured (Settings > LLM)', '/settings'));
    lights.push(light('vector', 'Vector search', svc.vectorSearch.available ? 'ok' : 'off',
      svc.vectorSearch.available ? 'available' : 'unavailable (PINECONE_API_KEY unset)', '/settings'));
  } else {
    lights.push(light('services', 'Services', 'crit', `health check failed: ${s.services.error}`));
  }

  if (s.agents.ok && s.agents.data.configured !== false) {
    const a = s.agents.data;
    const disabled = a.schedulerEnabled === false && !a.running;
    const waiting = a.pendingApprovals || 0;
    const status = disabled ? 'off'
      : a.paused ? 'warn'
        : a.errors24h > 0 || waiting > 0 || !a.running || a.dryRun ? 'warn' : 'ok';
    const engine = a.engine ? `${a.engine === 'llm' ? 'LLM' : 'rules'}, ` : '';
    const reason = disabled ? 'disabled (AGENTS_ENABLED=false)'
      : a.paused ? 'kill switch on: agents observe only'
        : waiting > 0 ? `${waiting} action${waiting > 1 ? 's' : ''} awaiting approval`
          : a.errors24h > 0 ? `${a.errors24h} agent errors in 24h`
            : !a.running ? 'stopped' : a.dryRun ? `${engine}observe-only (dry run), ${a.triggers24h} findings in 24h`
              : `${engine}running, ${a.triggers24h} findings in 24h`;
    lights.push(light('agents', 'Agents', status, reason, '/agents'));
  }

  if (s.freshness.ok) {
    const rows = s.freshness.data;
    const status = worst(rows.map((r) => r.status));
    const bad = rows.filter((r) => r.status === status && status !== 'ok');
    lights.push(light('freshness', 'Data freshness', status,
      bad.length ? `stale: ${bad.map((r) => r.label).join(', ')}` : 'all feeds current'));
  } else {
    lights.push(light('freshness', 'Data freshness', 'crit', s.freshness.error));
  }

  if (s.park.ok) {
    const top = s.park.data.areas[0];
    const wait = top ? top.avgWaitMinutes : 0;
    lights.push(light('park', 'Park queues',
      wait >= THRESHOLDS.waitCritMinutes ? 'crit' : wait >= THRESHOLDS.waitWarnMinutes ? 'warn' : 'ok',
      top ? `longest avg wait ${wait} min (${top.area})` : 'no movement in the last hour', '/guest-flow'));
  } else {
    lights.push(light('park', 'Park queues', 'crit', s.park.error, '/guest-flow'));
  }

  if (s.iot.ok) {
    const i = s.iot.data;
    const anomaly = rateLight('iot', 'IoT', i.anomalies, 'anomalies', '/maintenance');
    const staleShare = i.devices ? i.staleDevices.count / i.devices : 0;
    const staleStatus = staleShare >= THRESHOLDS.staleDeviceCritShare ? 'crit' : i.staleDevices.count > 0 ? 'warn' : 'ok';
    lights.push(STATUS_RANK[staleStatus] > STATUS_RANK[anomaly.status]
      ? light('iot', 'IoT', staleStatus, `${i.staleDevices.count} of ${i.devices} devices silent > ${i.staleDevices.thresholdMinutes} min`, '/maintenance')
      : anomaly);
    lights.push(rateLight('security', 'Security', i.security, 'events', '/security'));
    const m = i.maintenance;
    lights.push(light('maintenance', 'Maintenance',
      m.due24h > 0 || m.overdue7d > 0 ? 'warn' : 'ok',
      `${m.overdue7d} past predicted failure (7d), ${m.due24h} due in 24h, ${m.due7d} in 7d`,
      '/maintenance'));
  } else {
    lights.push(light('iot', 'IoT', 'crit', s.iot.error, '/maintenance'));
  }

  if (s.cruise.ok) {
    const c = s.cruise.data.openIssues;
    const crit24 = num(c.bySeverity.CRITICAL?.open24h);
    const high24 = num(c.bySeverity.HIGH?.open24h);
    lights.push(light('cruise', 'Cruise',
      crit24 > 0 ? 'crit' : high24 > 0 ? 'warn' : 'ok',
      `${s.cruise.data.ships} ships, ${c.last24h} open issues raised in 24h (${crit24} critical)`, '/business/port'));
  } else {
    lights.push(light('cruise', 'Cruise', 'crit', s.cruise.error, '/business/port'));
  }

  if (s.social.ok) {
    const so = s.social.data;
    const spike = so.negativeSharePercent - so.baseline.negativeSharePercent;
    const status = so.negativeSharePercent >= THRESHOLDS.negativeShareCrit ? 'crit'
      : so.negativeSharePercent >= THRESHOLDS.negativeShareWarn || spike >= THRESHOLDS.negativeSpikePoints ? 'warn' : 'ok';
    lights.push(light('social', 'Social', status,
      `${so.negativeSharePercent}% negative in 24h (7d ${so.baseline.negativeSharePercent}%)`, '/business/guests'));
  } else {
    lights.push(light('social', 'Social', 'crit', s.social.error, '/business/guests'));
  }

  return { overall: worst(lights.map((l) => l.status)), lights };
}

function buildAlerts(s, status) {
  const alerts = [];
  // Timestamps arrive as Dates (pg) or strings (Impala); ISO strings sort correctly.
  const push = (severity, source, title, detail, at, link) => alerts.push({
    severity, source, title, detail, at: toDate(at)?.toISOString() || null, link,
  });

  for (const l of status.lights) {
    if (l.status === 'crit' || l.status === 'warn') {
      push(l.status === 'crit' ? 'CRITICAL' : 'MEDIUM', 'status', `${l.label}: ${l.status === 'crit' ? 'critical' : 'degraded'}`, l.reason, null, l.link);
    }
  }
  if (s.iot.ok) {
    for (const a of s.iot.data.anomalies.recent) {
      push(a.severity, 'iot', `${a.anomalyType} on ${a.deviceId}`,
        `${a.metric}: ${a.observed} vs expected ${a.expected}${a.area ? ` in ${a.area}` : ''}`, a.timestamp, '/maintenance');
    }
    for (const e of s.iot.data.security.recent) {
      push(e.severity, 'security', e.eventType, `${e.description || ''}${e.zone ? ` (${e.zone})` : ''}`, e.timestamp,
        '/security');
    }
    for (const m of s.iot.data.maintenance.next) {
      push(m.hoursUntil < 0 ? 'HIGH' : 'MEDIUM', 'maintenance',
        `${m.alertType} on ${m.attraction || m.deviceId}`,
        m.hoursUntil < 0 ? `predicted failure ${Math.abs(m.hoursUntil)}h ago` : `predicted failure in ${m.hoursUntil}h`,
        m.predictedFailure, '/maintenance');
    }
  }
  if (s.cruise.ok) {
    for (const i of s.cruise.data.recent) {
      push(i.severity, 'cruise', `${i.issueType} on ${i.shipName}`, i.description, i.timestamp, '/business/port');
    }
  }
  if (s.agents.ok && s.agents.data.recent) {
    for (const a of s.agents.data.recent) {
      if (a.status === 'error') push('HIGH', 'agents', `${a.agentName} failed`, a.summary, a.at, '/agents');
    }
    for (const a of s.agents.data.approvals || []) {
      push(a.risk === 'high' ? 'HIGH' : 'MEDIUM', 'agents',
        `Approval needed: ${a.action}${a.target ? ` @ ${a.target}` : ''}`,
        `${a.agentName}: ${a.rationale}`, a.createdAt, '/agents');
    }
  }

  return alerts
    .sort((a, b) => (SEVERITY_RANK[a.severity] ?? 5) - (SEVERITY_RANK[b.severity] ?? 5)
      // Status-light alerts carry no timestamp; they describe now, so sort first.
      || String(b.at || '9999').localeCompare(String(a.at || '9999')))
    .slice(0, 50);
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

/**
 * Everything the operations console watches, in one call.
 *
 * Services are passed in rather than required, so the function stays pure and
 * testable: omit `generator` and the live figures fall back to SQL; omit
 * `agents` and that section reports itself unconfigured.
 */
async function overview(engine, {
  generator = null, agents = null, ai = null, vector = null, agentsEnabled = null,
  now = new Date(), sectionTimeoutMs = 20000,
} = {}) {
  const started = Date.now();

  // The generator calls go first and in parallel; the park and freshness
  // sections use the live state, so they wait on it, and everything else does not.
  const generatorCalls = Promise.all([
    generator ? generator.probe() : null,
    generator ? tryGenerator(() => generator.liveState()) : null,
  ]);

  const [svc, fresh, park, iotData, cruiseData, socialData, agentData] = await Promise.all([
    section('services', async () => {
      const [probe] = await generatorCalls;
      return services({ engine, generator, ai, vector, agents, probe });
    }, sectionTimeoutMs),
    section('freshness', async () => {
      const [, live] = await generatorCalls;
      return freshness(engine, { now, parkOpen: live ? live.isOpen !== false : null });
    }, sectionTimeoutMs),
    section('park', async () => {
      const [, live] = await generatorCalls;
      return parkNow(engine, { now, live });
    }, sectionTimeoutMs),
    section('iot', () => iotSection(engine, { now }), sectionTimeoutMs),
    section('cruise', () => cruiseSection(engine, { now }), sectionTimeoutMs),
    section('social', () => socialSection(engine), sectionTimeoutMs),
    section('agents', () => agentsSection(agents, { now, agentsEnabled }), sectionTimeoutMs),
  ]);

  const sections = {
    services: svc, freshness: fresh, park, iot: iotData, cruise: cruiseData, social: socialData, agents: agentData,
  };
  const status = buildStatus(sections);

  return {
    generatedAt: now.toISOString(),
    engine: engine.engineName,
    tookMs: Date.now() - started,
    status,
    alerts: buildAlerts(sections, status),
    ...sections,
  };
}

module.exports = { overview, FRESHNESS, THRESHOLDS };
