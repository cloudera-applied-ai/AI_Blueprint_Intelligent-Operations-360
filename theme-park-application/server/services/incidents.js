'use strict';

/**
 * Incidents: the work queue the operations team runs the park from.
 *
 * The generator reports events (security_events), sensor anomalies and
 * predicted failures, and never resolves the first two. An incident is this
 * application's record of one thing that needs a person: opened from those
 * sources, then acknowledged, dispatched to a field team and resolved by an
 * operator, with a timeline of who did what and a playbook of steps.
 *
 *   sync()        every 30 seconds: read sources newer than the cursor, open an
 *                 incident for each that qualifies (RULES), or fold it into an
 *                 open incident of the same kind in the same zone within
 *                 CORRELATE_MINUTES; resolve maintenance incidents whose alert
 *                 the generator has since resolved; close incidents nobody has
 *                 touched for AUTO_CLOSE_HOURS.
 *   lifecycle     acknowledge, dispatch, resolve, note, step: each a timeline
 *                 entry and a persisted snapshot.
 *   metrics()     open by severity, time to acknowledge and resolve, and SLA
 *                 breaches, per domain.
 *
 * In memory and mirrored to incidents.jsonl next to the harness audit trail,
 * replayed on start, like server/harness/store.js: the Application has no
 * database of its own.
 */

const fs = require('fs');
const path = require('path');
const { sql } = require('../db/sql');
const { domainOfEvent, domainOfDevice, DOMAINS } = require('../analytics/operations');
const playbooks = require('./playbooks');

const FILE = 'incidents.jsonl';
const LIMIT = 3000;
const CORRELATE_MINUTES = 30;
const AUTO_CLOSE_HOURS = 12;
const FIRST_LOOKBACK_HOURS = 2;
const SEVERITY_RANK = { CRITICAL: 0, HIGH: 1, MEDIUM: 2, LOW: 3 };

/** Minutes to acknowledge and to resolve, by severity. */
const SLA = {
  CRITICAL: { ack: 2, resolve: 30 },
  HIGH: { ack: 5, resolve: 60 },
  MEDIUM: { ack: 15, resolve: 120 },
  LOW: { ack: 30, resolve: 240 },
};

const STATUSES = ['open', 'acknowledged', 'dispatched', 'resolved'];
const ACTIVE = ['open', 'acknowledged', 'dispatched'];

/** What opens an incident. Everything else stays on the analytics pages. */
const RULES = {
  // Every guest-safety event is someone's child or someone hurt.
  safetyEvents: DOMAINS.safety.eventTypes,
  // Security events from MEDIUM up.
  securitySeverities: ['MEDIUM', 'HIGH', 'CRITICAL'],
  // Sensor anomalies at HIGH or CRITICAL, except weather (not actionable).
  anomalySeverities: ['HIGH', 'CRITICAL'],
  anomalyExcludedDevices: ['weather_station'],
  // Predicted failures that have passed, MEDIUM up.
  maintenanceSeverities: ['MEDIUM', 'HIGH'],
};

function httpError(status, message) {
  return Object.assign(new Error(message), { status });
}

function toIso(v) {
  if (v == null) return null;
  const d = v instanceof Date ? v : new Date(String(v).replace(' ', 'T'));
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

const minutesBetween = (a, b) => (new Date(b) - new Date(a)) / 60_000;

/**
 * When an incident's clock starts: when it was reported, so response times
 * measure the park and not this server's polling. A predicted failure is the
 * exception: its "report" is the failure date, often days back, so its clock
 * starts when it entered the queue.
 */
const clockStart = (i) => (i.source === 'maintenance' ? i.createdAt : i.openedAt || i.createdAt);
const label = (s) => String(s || '').replace(/_/g, ' ');
const sentence = (s) => { const t = label(s); return t.charAt(0).toUpperCase() + t.slice(1); };

class IncidentService {
  /**
   * @param {object} opts
   * @param {import('../db/query-engine').QueryEngine} opts.engine
   * @param {string} [opts.logDir]  where incidents.jsonl lives; empty keeps memory only
   * @param {() => Date} [opts.now]
   */
  constructor({ engine, logDir = '', now = () => new Date(), syncIntervalMs = 30_000 }) {
    this.engine = engine;
    this.logDir = logDir;
    this.now = now;
    this.syncIntervalMs = syncIntervalMs;
    this.incidents = new Map();
    this.bySource = new Map();
    this.cursor = null;
    this.seq = 1000;
    this.writer = null;
    this.timer = null;
    this.syncing = null;
    this.lastSync = null;
    this.persistError = null;
    this.listeners = [];
  }

  // -------------------------------------------------------------------------
  // Persistence
  // -------------------------------------------------------------------------

  open() {
    if (!this.logDir) return { persisted: false };
    const file = path.join(this.logDir, FILE);
    try {
      fs.mkdirSync(this.logDir, { recursive: true });
      let lines = 0;
      if (fs.existsSync(file)) {
        for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
          if (!line) continue;
          lines += 1;
          try { this.apply(JSON.parse(line)); } catch { /* a torn last line */ }
        }
      }
      // Keep the file to roughly one line per incident it holds.
      if (lines > this.incidents.size * 4 + 1000) this.compact(file);
      // Appended synchronously: a few writes a minute, and a restart must see
      // every one of them.
      this.writer = file;
      return { persisted: true, file, restored: this.incidents.size };
    } catch (err) {
      this.persistError = err.message;
      return { persisted: false, error: err.message };
    }
  }

  compact(file) {
    const tmp = `${file}.${process.pid}.tmp`;
    const body = [...this.incidents.values()].map((i) => JSON.stringify({ kind: 'incident', data: i })).join('\n');
    const cursor = this.cursor ? `\n${JSON.stringify({ kind: 'cursor', data: this.cursor })}` : '';
    fs.writeFileSync(tmp, `${body}${cursor}\n`);
    fs.renameSync(tmp, file);
  }

  apply(entry) {
    if (entry.kind === 'incident') {
      const inc = entry.data;
      this.incidents.set(inc.id, inc);
      for (const s of inc.sources || []) this.bySource.set(s, inc.id);
      const n = Number(String(inc.id).replace(/\D/g, ''));
      if (n > this.seq) this.seq = n;
      this.trim();
    } else if (entry.kind === 'cursor') {
      this.cursor = entry.data;
    }
  }

  write(entry) {
    this.apply(entry);
    if (!this.writer) return;
    try {
      fs.appendFileSync(this.writer, `${JSON.stringify(entry)}\n`);
    } catch (err) {
      this.persistError = err.message;
    }
  }

  save(incident) {
    this.write({ kind: 'incident', data: incident });
    for (const fn of this.listeners) fn(incident);
    return incident;
  }

  /** Drop the oldest resolved incidents past the limit; active ones are kept. */
  trim() {
    if (this.incidents.size <= LIMIT) return;
    const resolved = [...this.incidents.values()].filter((i) => i.status === 'resolved')
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    for (const i of resolved.slice(0, this.incidents.size - LIMIT)) {
      this.incidents.delete(i.id);
      for (const s of i.sources || []) this.bySource.delete(s);
    }
  }

  onChange(fn) { this.listeners.push(fn); }

  // -------------------------------------------------------------------------
  // Sync from the sources
  // -------------------------------------------------------------------------

  start() {
    if (this.timer) return;
    const tick = () => this.sync().catch((err) => { this.lastSync = { at: this.now().toISOString(), error: err.message }; });
    tick();
    this.timer = setInterval(tick, this.syncIntervalMs);
    this.timer.unref();
  }

  close() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.writer = null;
  }

  /** One sync at a time; a caller during a sync waits for that one. */
  sync() {
    if (!this.syncing) {
      this.syncing = this.runSync().finally(() => { this.syncing = null; });
    }
    return this.syncing;
  }

  async runSync() {
    const now = this.now();
    const since = this.cursor ? new Date(this.cursor.at)
      : new Date(now.getTime() - FIRST_LOOKBACK_HOURS * 3_600_000);
    const candidates = await this.candidates(since, now);
    let opened = 0;
    let merged = 0;
    for (const c of candidates.sort((a, b) => a.at.localeCompare(b.at))) {
      if (this.bySource.has(c.sourceId)) continue;
      const r = this.ingest(c, now);
      if (r === 'opened') opened += 1; else merged += 1;
    }
    const resolved = await this.resolveRepaired(now);
    const field = await this.syncField(now);
    const closed = this.autoClose(now);
    this.write({ kind: 'cursor', data: { at: now.toISOString() } });
    this.lastSync = { at: now.toISOString(), candidates: candidates.length, opened, merged, resolved, field, closed };
    return this.lastSync;
  }

  /** Source rows newer than `since` that qualify as incidents, as one shape. */
  async candidates(since, now) {
    const engine = this.engine;
    const [events, anomalies, maintenance, rides] = await Promise.all([
      engine.query(sql`
        SELECT id, ts, event_type, severity, zone, area, description
        FROM security_events
        WHERE ts > ${since} AND ts <= ${now}
          AND (event_type IN ${RULES.safetyEvents} OR severity IN ${RULES.securitySeverities})`,
      { label: 'incidents.events', cache: false }),
      engine.query(sql`
        SELECT a.id AS id, a.ts AS ts, a.severity AS severity, a.anomaly_type AS anomaly_type,
               a.metric AS metric, a.observed AS observed, a.expected AS expected,
               dv.device_id AS device_id, dv.device_type AS device_type, dv.zone AS zone, dv.area AS area
        FROM iot_anomalies a
        JOIN iot_devices dv ON dv.device_id = a.device_id
        WHERE a.ts > ${since} AND a.ts <= ${now}
          AND a.severity IN ${RULES.anomalySeverities}
          AND dv.device_type NOT IN ${RULES.anomalyExcludedDevices}`,
      { label: 'incidents.anomalies', cache: false }),
      // Overdue is a state, not an event: look at every open overdue alert,
      // and let the source id keep it to one incident.
      engine.query(sql`
        SELECT m.id AS id, m.predicted_fail AS ts, m.severity AS severity, m.alert_type AS alert_type,
               m.device_id AS device_id, m.confidence AS confidence, m.area AS area, dv.zone AS zone
        FROM maintenance_alerts m
        LEFT JOIN iot_devices dv ON dv.device_id = m.device_id
        WHERE m.resolved_at IS NULL AND m.predicted_fail <= ${now}
          AND m.predicted_fail > ${new Date(now.getTime() - 7 * 86_400_000)}
          AND m.severity IN ${RULES.maintenanceSeverities}`,
      { label: 'incidents.maintenance', cache: false }),
      // Ride breakdowns, from a generator with field operations; an older one
      // has no ride_events table, and that is not an error here.
      engine.query(sql`
        SELECT id, ts, attraction, area, reason
        FROM ride_events
        WHERE ts > ${since} AND ts <= ${now} AND status = 'down'`,
      { label: 'incidents.rides', cache: false }).catch(() => []),
    ]);

    return [
      ...events.map((r) => ({
        sourceId: `evt:${r.id}`, source: 'event', domain: domainOfEvent(r.event_type), type: r.event_type,
        severity: r.severity, title: sentence(r.event_type), detail: r.description,
        zone: r.zone, area: r.area, at: toIso(r.ts),
      })),
      ...anomalies.map((r) => ({
        sourceId: `anm:${r.id}`, source: 'anomaly', domain: domainOfDevice(r.device_type, r.metric, r.observed, r.expected),
        ...(r.metric === 'people_count' && Number(r.observed) < Number(r.expected)
          ? { type: 'camera_blind', metric: 'camera_blind', title: `Camera ${r.device_id} sees far fewer people than normal` }
          : { type: r.anomaly_type, metric: r.metric, title: `${sentence(r.metric)} alarm on ${r.device_id}` }),
        deviceId: r.device_id, severity: r.severity,
        detail: `${label(r.metric)} ${Math.round(Number(r.observed) * 100) / 100} against ${Math.round(Number(r.expected) * 100) / 100} expected`,
        zone: r.zone, area: r.area, at: toIso(r.ts),
      })),
      ...maintenance.map((r) => ({
        sourceId: `mnt:${r.id}`, source: 'maintenance', domain: 'maintenance', type: r.alert_type,
        deviceId: r.device_id, severity: r.severity === 'HIGH' ? 'HIGH' : 'MEDIUM',
        title: `${sentence(r.alert_type)} on ${r.device_id || 'asset'}: predicted failure passed`,
        detail: `Predicted failure ${toIso(r.ts)?.slice(0, 16).replace('T', ' ')} UTC, confidence ${Math.round(Number(r.confidence || 0) * 100)}%`,
        zone: r.zone, area: r.area, at: toIso(r.ts),
      })),
      ...rides.map((r) => ({
        sourceId: `ride:${r.id}`, source: 'ride', domain: 'maintenance', type: 'ride_down',
        severity: 'HIGH', title: `${r.attraction} is down`, detail: r.reason,
        zone: r.attraction, area: r.area, at: toIso(r.ts),
      })),
    ].filter((c) => c.at);
  }

  /**
   * The field teams' progress on active incidents (the generator's
   * field_responses): who was sent, when they arrived and how it ended, onto
   * the timeline. A response for the incident's source event, or one the
   * Application dispatched for the incident itself. When every response is
   * resolved, so is the incident, with the team's outcome.
   */
  async syncField(now) {
    const active = [...this.incidents.values()].filter((i) => ACTIVE.includes(i.status));
    if (!active.length) return 0;
    const wanted = new Map(); // source_type:source_id -> incident id
    for (const i of active) {
      wanted.set(`incident:${i.id}`, i.id);
      for (const s of i.sources) {
        if (s.startsWith('evt:')) wanted.set(`security_event:${s.slice(4)}`, i.id);
        if (s.startsWith('ride:')) wanted.set(`ride_event:${s.slice(5)}`, i.id);
      }
    }
    const ids = [...new Set([...wanted.keys()].map((k) => k.slice(k.indexOf(':') + 1)))];
    let rows;
    try {
      rows = await this.engine.query(sql`
        SELECT id, source_type, source_id, team, staff_name, status, requested_by,
               dispatched_at, on_scene_at, resolved_at, outcome
        FROM field_responses
        WHERE source_id IN ${ids}`, { label: 'incidents.field', cache: false });
    } catch {
      return 0; // a generator without field operations
    }
    const byIncident = new Map();
    for (const r of rows) {
      const incId = wanted.get(`${r.source_type}:${r.source_id}`);
      if (!incId) continue;
      if (!byIncident.has(incId)) byIncident.set(incId, []);
      byIncident.get(incId).push(r);
    }
    let changed = 0;
    for (const [incId, responses] of byIncident) {
      const inc = this.incidents.get(incId);
      inc.field = inc.field || {};
      let touched = false;
      for (const r of responses) {
        const seen = inc.field[r.id] || {};
        const who = `${r.staff_name || r.team} (${r.team})`;
        const steps = [
          ['dispatched', r.dispatched_at, `${who} dispatched${r.requested_by ? ` by ${r.requested_by}` : ''}`],
          ['on_scene', r.on_scene_at, `${who} on scene`],
          ['resolved', r.resolved_at, `${who}: ${r.outcome || 'resolved'}`],
        ];
        for (const [step, at, note] of steps) {
          const when = toIso(at);
          if (!when || seen[step]) continue;
          seen[step] = when;
          inc.timeline.push({ at: when, type: `field ${step.replace('_', ' ')}`, by: r.staff_name || r.team, note });
          touched = true;
          if (step === 'dispatched') {
            if (!inc.acknowledgedAt) { inc.acknowledgedAt = when; inc.owner = inc.owner || 'control room'; }
            if (!inc.dispatchedAt) inc.dispatchedAt = when;
            inc.team = inc.team || r.team;
            if (inc.status === 'open' || inc.status === 'acknowledged') inc.status = 'dispatched';
          }
        }
        inc.field[r.id] = { ...seen, team: r.team, staff: r.staff_name, status: r.status };
      }
      inc.responders = Object.values(inc.field).map((f) => ({ team: f.team, staff: f.staff, status: f.status }));
      if (touched) {
        inc.timeline.sort((a, b) => a.at.localeCompare(b.at));
        inc.timeline = inc.timeline.slice(-60);
        this.save(inc);
        changed += 1;
      }
      const all = Object.values(inc.field);
      if (all.length && all.every((f) => f.status === 'resolved') && ACTIVE.includes(inc.status)) {
        const last = responses.filter((r) => r.resolved_at).sort((a, b) => toIso(b.resolved_at).localeCompare(toIso(a.resolved_at)))[0];
        this.transition(inc, 'resolved', {
          by: last?.staff_name || last?.team || 'field team',
          resolution: last?.outcome || 'resolved by the field team',
          note: 'Closed by the field team',
          // The field team's own time, but never before the incident began.
          at: new Date(Math.max(new Date(inc.openedAt).getTime(), new Date(toIso(last?.resolved_at) || now).getTime())),
        });
      }
    }
    return changed;
  }

  /** Open an incident for a source, or fold it into a matching open one. */
  ingest(c, now = this.now()) {
    const book = playbooks.playbookFor(c);
    const key = `${c.domain}|${book.key}|${c.zone || c.area || ''}`;
    const match = [...this.incidents.values()].find((i) => i.key === key && ACTIVE.includes(i.status)
      && Math.abs(minutesBetween(i.lastSeenAt, c.at)) <= CORRELATE_MINUTES);
    if (match) {
      match.sources = [...match.sources, c.sourceId].slice(-25);
      match.count += 1;
      match.lastSeenAt = c.at > match.lastSeenAt ? c.at : match.lastSeenAt;
      if ((SEVERITY_RANK[c.severity] ?? 9) < (SEVERITY_RANK[match.severity] ?? 9)) {
        match.timeline.push({ at: now.toISOString(), type: 'escalated', by: 'system', note: `${match.severity} to ${c.severity}: ${c.detail || c.title}` });
        match.severity = c.severity;
        match.sla = this.slaFor(match.severity, clockStart(match));
        match.playbook = playbooks.playbookFor(match);
      } else {
        match.timeline.push({ at: now.toISOString(), type: 'repeat', by: 'system', note: c.detail || c.title });
      }
      match.timeline = match.timeline.slice(-60);
      this.save(match);
      return 'merged';
    }

    this.seq += 1;
    const createdAt = now.toISOString();
    const incident = {
      id: `INC-${this.seq}`,
      key,
      domain: c.domain,
      source: c.source,
      type: c.type,
      metric: c.metric || null,
      deviceId: c.deviceId || null,
      severity: c.severity,
      title: c.title,
      detail: c.detail || null,
      zone: c.zone || null,
      area: c.area || null,
      status: 'open',
      openedAt: c.at,
      createdAt,
      lastSeenAt: c.at,
      count: 1,
      sources: [c.sourceId],
      team: null,
      owner: null,
      acknowledgedAt: null,
      dispatchedAt: null,
      resolvedAt: null,
      resolution: null,
      sla: this.slaFor(c.severity, c.source === 'maintenance' ? createdAt : c.at),
      playbook: book,
      steps: {},
      timeline: [{ at: createdAt, type: 'opened', by: 'system', note: c.detail || c.title }],
    };
    this.save(incident);
    return 'opened';
  }

  slaFor(severity, from) {
    const s = SLA[severity] || SLA.LOW;
    const t = new Date(from).getTime();
    return {
      ackMinutes: s.ack,
      resolveMinutes: s.resolve,
      ackBy: new Date(t + s.ack * 60_000).toISOString(),
      resolveBy: new Date(t + s.resolve * 60_000).toISOString(),
    };
  }

  /** Maintenance incidents whose alert the generator has since resolved. */
  async resolveRepaired(now) {
    const open = [...this.incidents.values()].filter((i) => i.source === 'maintenance' && ACTIVE.includes(i.status));
    if (!open.length) return 0;
    const ids = open.flatMap((i) => i.sources.map((s) => s.replace(/^mnt:/, '')));
    const rows = await this.engine.query(sql`
      SELECT id, resolved_at FROM maintenance_alerts
      WHERE id IN ${ids} AND resolved_at IS NOT NULL`, { label: 'incidents.repaired', cache: false });
    const done = new Map(rows.map((r) => [`mnt:${r.id}`, toIso(r.resolved_at)]));
    let n = 0;
    for (const i of open) {
      const at = i.sources.map((s) => done.get(s)).find(Boolean);
      if (!at) continue;
      this.transition(i, 'resolved', { by: 'maintenance crew', note: 'Alert resolved by the maintenance crew', resolution: 'repaired', at: now });
      n += 1;
    }
    return n;
  }

  /** Close incidents nobody has acted on for AUTO_CLOSE_HOURS. */
  autoClose(now) {
    let n = 0;
    for (const i of this.incidents.values()) {
      if (i.status !== 'open') continue;
      if (minutesBetween(i.lastSeenAt, now) < AUTO_CLOSE_HOURS * 60) continue;
      this.transition(i, 'resolved', { by: 'system', note: `No activity for ${AUTO_CLOSE_HOURS} hours`, resolution: 'auto-closed', at: now });
      n += 1;
    }
    return n;
  }

  // -------------------------------------------------------------------------
  // Lifecycle
  // -------------------------------------------------------------------------

  get(id) {
    const inc = this.incidents.get(id);
    if (!inc) throw httpError(404, `Unknown incident "${id}"`);
    return inc;
  }

  transition(inc, status, { by = 'operator', note = null, team = null, resolution = null, at = this.now() } = {}) {
    const when = at.toISOString();
    if (inc.status === 'resolved') throw httpError(409, `${inc.id} is already resolved`);
    if (status === 'acknowledged') {
      if (inc.status !== 'open') throw httpError(409, `${inc.id} is already ${inc.status}`);
      inc.acknowledgedAt = when;
      inc.owner = by;
    }
    if (status === 'dispatched') {
      if (!team) throw httpError(400, 'Choose a team to dispatch');
      inc.acknowledgedAt = inc.acknowledgedAt || when;
      inc.owner = inc.owner || by;
      inc.dispatchedAt = inc.dispatchedAt || when;
      inc.team = team;
    }
    if (status === 'resolved') {
      inc.acknowledgedAt = inc.acknowledgedAt || (by === 'system' ? null : when);
      inc.resolvedAt = when;
      inc.resolution = resolution || 'resolved';
    }
    inc.status = status;
    inc.timeline.push({ at: when, type: status, by, note: [team && `team ${team}`, note].filter(Boolean).join(': ') || null });
    inc.timeline = inc.timeline.slice(-60);
    return this.save(inc);
  }

  acknowledge(id, { by, note } = {}) {
    return this.transition(this.get(id), 'acknowledged', { by: by || 'operator', note });
  }

  dispatch(id, { team, by, note } = {}) {
    const inc = this.get(id);
    const teams = playbooks.TEAMS[inc.domain] || [];
    if (team && !teams.includes(team) && !Object.values(playbooks.TEAMS).flat().includes(team)) {
      throw httpError(400, `Unknown team "${team}"`);
    }
    return this.transition(inc, 'dispatched', { by: by || 'operator', team, note });
  }

  resolve(id, { by, note, resolution } = {}) {
    return this.transition(this.get(id), 'resolved', { by: by || 'operator', note, resolution: resolution || 'resolved' });
  }

  note(id, { by, note } = {}) {
    if (!note || !String(note).trim()) throw httpError(400, 'A note needs some text');
    const inc = this.get(id);
    inc.timeline.push({ at: this.now().toISOString(), type: 'note', by: by || 'operator', note: String(note).slice(0, 1000) });
    inc.timeline = inc.timeline.slice(-60);
    return this.save(inc);
  }

  /** Record a playbook step as done, with what happened. */
  step(id, { stepId, by, outcome = null } = {}) {
    const inc = this.get(id);
    const step = inc.playbook.steps.find((s) => s.id === stepId);
    if (!step) throw httpError(400, `Unknown step "${stepId}"`);
    const at = this.now().toISOString();
    inc.steps[stepId] = { at, by: by || 'operator', outcome };
    inc.timeline.push({ at, type: 'step', by: by || 'operator', note: `${step.label}${outcome ? `: ${outcome}` : ''}` });
    inc.timeline = inc.timeline.slice(-60);
    if (inc.status === 'open') {
      inc.status = 'acknowledged';
      inc.acknowledgedAt = at;
      inc.owner = by || 'operator';
    }
    return this.save(inc);
  }

  // -------------------------------------------------------------------------
  // Reading
  // -------------------------------------------------------------------------

  list({ status = null, domain = null, limit = 200, since = null } = {}) {
    const wanted = status === 'active' ? ACTIVE : status ? [status] : null;
    let rows = [...this.incidents.values()];
    if (wanted) rows = rows.filter((i) => wanted.includes(i.status));
    if (domain) rows = rows.filter((i) => i.domain === domain);
    if (since) rows = rows.filter((i) => i.createdAt >= since);
    const now = this.now();
    return rows
      .sort((a, b) => (ACTIVE.includes(a.status) ? 0 : 1) - (ACTIVE.includes(b.status) ? 0 : 1)
        || (SEVERITY_RANK[a.severity] ?? 9) - (SEVERITY_RANK[b.severity] ?? 9)
        || b.createdAt.localeCompare(a.createdAt))
      .slice(0, Math.min(Number(limit) || 200, 1000))
      .map((i) => this.view(i, now));
  }

  /** An incident with its SLA state worked out for now. */
  view(i, now = this.now()) {
    const t = now.toISOString();
    const ackBreached = i.acknowledgedAt ? i.acknowledgedAt > i.sla.ackBy : t > i.sla.ackBy;
    const resolveBreached = i.resolvedAt ? i.resolvedAt > i.sla.resolveBy : t > i.sla.resolveBy;
    return {
      ...i,
      ageMinutes: Math.round(minutesBetween(clockStart(i), i.resolvedAt || t)),
      slaState: {
        ackBreached: i.status === 'resolved' && !i.acknowledgedAt ? false : ackBreached,
        resolveBreached: i.resolution === 'auto-closed' ? false : resolveBreached,
      },
    };
  }

  metrics({ hours = 24 } = {}) {
    const now = this.now();
    const since = new Date(now.getTime() - hours * 3_600_000).toISOString();
    const domains = {};
    const blank = () => ({
      active: 0, activeBySeverity: { CRITICAL: 0, HIGH: 0, MEDIUM: 0, LOW: 0 }, opened: 0, resolved: 0,
      ackMinutes: [], resolveMinutes: [], ackBreaches: 0, resolveBreaches: 0, unacknowledged: 0,
    });
    for (const i of this.incidents.values()) {
      const m = domains[i.domain] || (domains[i.domain] = blank());
      const v = this.view(i, now);
      if (ACTIVE.includes(i.status)) {
        m.active += 1;
        m.activeBySeverity[i.severity] = (m.activeBySeverity[i.severity] || 0) + 1;
        if (i.status === 'open') m.unacknowledged += 1;
      }
      if (i.createdAt >= since) {
        m.opened += 1;
        if (v.slaState.ackBreached) m.ackBreaches += 1;
        if (v.slaState.resolveBreached) m.resolveBreaches += 1;
      }
      if (i.acknowledgedAt && i.acknowledgedAt >= since) m.ackMinutes.push(Math.max(0, minutesBetween(clockStart(i), i.acknowledgedAt)));
      if (i.resolvedAt && i.resolvedAt >= since && i.resolution !== 'auto-closed') {
        m.resolved += 1;
        m.resolveMinutes.push(Math.max(0, minutesBetween(clockStart(i), i.resolvedAt)));
      }
    }
    const avg = (xs) => (xs.length ? Math.round((xs.reduce((s, x) => s + x, 0) / xs.length) * 10) / 10 : null);
    const shape = (m) => {
      const { ackMinutes, resolveMinutes, ...rest } = m;
      return { ...rest, mttaMinutes: avg(ackMinutes), mttrMinutes: avg(resolveMinutes) };
    };
    const all = Object.values(domains).reduce((t, m) => {
      t.active += m.active; t.opened += m.opened; t.resolved += m.resolved; t.unacknowledged += m.unacknowledged;
      t.ackBreaches += m.ackBreaches; t.resolveBreaches += m.resolveBreaches;
      for (const k of Object.keys(t.activeBySeverity)) t.activeBySeverity[k] += m.activeBySeverity[k] || 0;
      t.ackMinutes.push(...m.ackMinutes); t.resolveMinutes.push(...m.resolveMinutes);
      return t;
    }, blank());
    return {
      windowHours: hours,
      total: shape(all),
      domains: Object.fromEntries(Object.entries(domains).map(([k, m]) => [k, shape(m)])),
      sla: SLA,
      lastSync: this.lastSync,
    };
  }

  report() {
    return {
      incidents: this.incidents.size,
      active: [...this.incidents.values()].filter((i) => ACTIVE.includes(i.status)).length,
      persisted: Boolean(this.writer),
      persistError: this.persistError,
      lastSync: this.lastSync,
    };
  }
}

module.exports = { IncidentService, SLA, RULES, STATUSES, ACTIVE };
