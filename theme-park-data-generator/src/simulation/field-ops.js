'use strict';

/**
 * Field operations: the people who answer what happens in the park, and the
 * attractions' own state.
 *
 *   Responses  Every security event gets a field team (TEAM_FOR_EVENT): a
 *              member on shift, free if possible and nearest by home area, is
 *              dispatched, arrives and resolves it, and the event's resolved_at
 *              is set when they finish. A ride breakdown gets Ride Maintenance.
 *              The Application can dispatch a team to one of its incidents
 *              (POST /api/control/dispatch), which goes through the same steps.
 *   Rides      Each attraction opens and closes with the park, breaks down now
 *              and then (more often in an area with equipment past its
 *              predicted failure), is held in bad weather if it is outdoors,
 *              and sometimes goes from down into maintenance.
 *
 * Every step is planned when it starts, kept in the row's details, and written
 * only when the clock reaches it, so nothing downstream ever sees a future
 * time. Randomness goes through src/lib/random.js, time through the caller.
 */

const rng = require('../lib/random');
const { ATTRACTIONS } = require('../domain/constants');
const { STAFF, TEAM_FOR_EVENT, RESPONSE_MINUTES, OUTCOMES, onShift } = require('../domain/staff');

const OPEN_HOUR = 9;
const CLOSE_HOUR = 22;
const MIN = 60_000;

/** Per attraction per minute, while open. */
const BREAKDOWN_PER_MINUTE = 0.0005;
const WEATHER_HOLD_PER_MINUTE = 0.04;
const BREAKDOWN_REASONS = ['Ride sensor fault', 'Emergency stop pressed', 'Restraint check failed', 'Guest unwell on ride',
  'Power dip', 'Vehicle spacing fault', 'Gate interlock fault'];

const addMin = (d, m) => new Date(d.getTime() + m * MIN);
const iso = (d) => (d ? new Date(d).toISOString() : null);

function isOpenHour(at) {
  const h = at.getHours();
  return h >= OPEN_HOUR && h < CLOSE_HOUR;
}

function badWeather(weather) {
  const c = String(weather?.condition || '').toLowerCase();
  return c.includes('rain') || c.includes('storm') || c.includes('snow');
}

class FieldOps {
  /**
   * @param {object} opts
   * @param {import('../db/field-ops-store').FieldOpsStore} opts.store
   * @param {import('../db/database').DatabaseManager} opts.db
   */
  constructor({ store, db }) {
    this.store = store;
    this.db = db;
    this.rides = new Map(); // attraction -> { status, area, since, until, reason }
    this.lastStep = null;
    this.stats = { responses: 0, resolved: 0, rideEvents: 0, dispatches: 0 };
  }

  async initialize() {
    await this.store.upsertStaff(STAFF);
    for (const r of await this.store.rideStates()) {
      this.rides.set(r.attraction, {
        status: r.status, area: r.area, since: new Date(r.since), reason: r.reason,
        until: r.details?.until ? new Date(r.details.until) : null,
      });
    }
    return { staff: STAFF.length, rides: this.rides.size };
  }

  // -------------------------------------------------------------------------
  // Planning (pure: rng and arguments only)
  // -------------------------------------------------------------------------

  /** A team member to send: on shift, free if possible, home area first. */
  pickStaff(team, { at, area = null, busy = new Set() }) {
    const members = STAFF.filter((s) => s.team === team);
    const shift = members.filter((s) => onShift(s, at));
    const pool = shift.length ? shift : members;
    const free = pool.filter((s) => !busy.has(s.staffId));
    const candidates = free.length ? free : pool;
    const local = candidates.filter((s) => s.homeArea === area);
    return rng.pick(local.length ? local : candidates);
  }

  /** The full plan for a response requested at `at`. */
  planResponse({ id, sourceType, sourceId, team, zone, area, severity, at, requestedBy, outcomeKey, busy, workMinutes = null }) {
    const m = RESPONSE_MINUTES[severity] || RESPONSE_MINUTES.MEDIUM;
    const staff = this.pickStaff(team, { at, area, busy });
    const dispatch = addMin(at, rng.float(...m.dispatch));
    const onScene = addMin(dispatch, rng.float(...m.travel));
    const resolve = addMin(onScene, workMinutes ?? rng.float(...m.work));
    const outcomes = OUTCOMES[outcomeKey] || OUTCOMES.incident;
    return {
      id, sourceType, sourceId, team, staffId: staff.staffId, staffName: staff.name,
      zone, area, severity, status: 'requested', requestedBy, requestedAt: at,
      details: {
        plan: { dispatchedAt: iso(dispatch), onSceneAt: iso(onScene), resolvedAt: iso(resolve) },
        outcome: rng.pick(outcomes),
      },
    };
  }

  /** Bring a planned response up to `now`: fill in every step the clock has passed. */
  static advance(r, now) {
    const plan = r.details?.plan || {};
    const next = { ...r };
    const reached = (t) => t && new Date(t) <= now;
    if (!next.dispatchedAt && reached(plan.dispatchedAt)) { next.dispatchedAt = new Date(plan.dispatchedAt); next.status = 'dispatched'; }
    if (next.dispatchedAt && !next.onSceneAt && reached(plan.onSceneAt)) { next.onSceneAt = new Date(plan.onSceneAt); next.status = 'on_scene'; }
    if (next.onSceneAt && !next.resolvedAt && reached(plan.resolvedAt)) {
      next.resolvedAt = new Date(plan.resolvedAt);
      next.status = 'resolved';
      next.outcome = r.details?.outcome || 'Resolved';
    }
    return next;
  }

  /** A response planned and already complete, for history. */
  completed(plan) {
    return FieldOps.advance(plan, new Date(8.64e15));
  }

  rideEvent(attraction, at, status, previous, reason, until = null) {
    return {
      id: `RE_${at.getTime()}_${attraction.name.replace(/[^A-Za-z0-9]/g, '').slice(0, 24)}`,
      timestamp: at, attraction: attraction.name, area: attraction.area, status,
      previousStatus: previous, reason, details: until ? { until: iso(until) } : null,
    };
  }

  // -------------------------------------------------------------------------
  // Live
  // -------------------------------------------------------------------------

  /**
   * One step, every minute: answer new security events, move every open
   * response on, and run the attractions.
   */
  async step(now, { running = true, weather = null } = {}) {
    const from = this.lastStep || new Date(now.getTime() - 15 * MIN);
    const minutes = Math.min(15, Math.max(1, (now - from) / MIN));
    this.lastStep = now;

    const busy = await this.store.busyStaff();
    const fresh = [];
    for (const e of await this.store.unansweredSecurityEvents(from, now)) {
      const r = this.planResponse({
        id: `FR_${new Date(e.timestamp).getTime()}_${e.id}`.slice(0, 80), sourceType: 'security_event', sourceId: e.id,
        team: TEAM_FOR_EVENT[e.eventType] || 'Security Patrol', zone: e.zone, area: e.area, severity: e.severity,
        at: new Date(e.timestamp), requestedBy: 'control room', outcomeKey: e.eventType, busy,
      });
      busy.add(r.staffId);
      fresh.push(r);
    }

    const rideEvents = [];
    const overdueAreas = await this.overdueAreas(now);
    for (const a of ATTRACTIONS) {
      const ev = this.stepRide(a, now, { running, weather, minutes, overdue: overdueAreas.has(a.area) });
      if (!ev) continue;
      rideEvents.push(ev);
      if (ev.status === 'down') {
        const r = this.planResponse({
          id: `FR_${ev.timestamp.getTime()}_${ev.id}`.slice(0, 80), sourceType: 'ride_event', sourceId: ev.id,
          team: 'Ride Maintenance', zone: a.name, area: a.area, severity: 'HIGH', at: ev.timestamp,
          requestedBy: 'ride operator', outcomeKey: 'ride', busy,
          workMinutes: Math.max(5, (this.rides.get(a.name).until - ev.timestamp) / MIN - 6),
        });
        busy.add(r.staffId);
        fresh.push(r);
      }
    }
    if (rideEvents.length) this.stats.rideEvents += await this.store.insertRideEvents(rideEvents);
    if (fresh.length) this.stats.responses += await this.store.insertResponses(fresh);

    let resolved = 0;
    for (const r of await this.store.openResponses()) {
      const next = FieldOps.advance(r, now);
      if (next.status === r.status) continue;
      await this.store.advanceResponse(next);
      if (next.status === 'resolved') resolved += 1;
    }
    this.stats.resolved += resolved;
    return { responses: fresh.length, resolved, rideEvents };
  }

  async overdueAreas(now) {
    const rows = await this.db.many(
      `SELECT DISTINCT area FROM maintenance_alerts
        WHERE resolved_at IS NULL AND predicted_fail <= $1::timestamptz AND area IS NOT NULL`, [now]);
    return new Set(rows.map((r) => r.area));
  }

  /** One attraction's state machine for one step; an event when it changes. */
  stepRide(a, now, { running, weather, minutes, overdue }) {
    const cur = this.rides.get(a.name) || { status: 'closed', area: a.area, since: now, until: null };
    const set = (status, reason, until = null) => {
      const ev = this.rideEvent(a, now, status, cur.status, reason, until);
      this.rides.set(a.name, { status, area: a.area, since: now, until, reason });
      return ev;
    };
    const open = running && isOpenHour(now);

    if (!open) return cur.status === 'closed' ? null : set('closed', running ? 'Park closed' : 'Simulation paused');
    if (cur.status === 'closed') return set('open', 'Park opening');

    if (cur.status === 'open') {
      if (a.outdoor && badWeather(weather) && rng.chance(WEATHER_HOLD_PER_MINUTE * minutes)) {
        return set('delayed', `Weather hold: ${String(weather.condition).toLowerCase()}`, addMin(now, rng.int(15, 45)));
      }
      const p = BREAKDOWN_PER_MINUTE * minutes * (overdue ? 4 : 1);
      if (rng.chance(p)) return set('down', rng.pick(BREAKDOWN_REASONS), addMin(now, rng.int(12, 55)));
      return null;
    }

    const due = !cur.until || cur.until <= now;
    if (cur.status === 'delayed') {
      return due || !badWeather(weather) ? set('open', 'Weather hold lifted') : null;
    }
    if (cur.status === 'down') {
      if (!due) return null;
      return rng.chance(overdue ? 0.6 : 0.25)
        ? set('maintenance', 'Taken out of service for repair', addMin(now, rng.int(60, 180)))
        : set('open', 'Reopened after inspection');
    }
    if (cur.status === 'maintenance') return due ? set('open', 'Returned to service') : null;
    return null;
  }

  /** The Application sends a team to one of its incidents. */
  async dispatch({ incidentId, team, zone = null, area = null, severity = 'MEDIUM', by = 'operator' }, now) {
    if (!incidentId || !/^[A-Za-z0-9_.:-]{1,64}$/.test(String(incidentId))) {
      throw Object.assign(new Error('incidentId is required: 1-64 of A-Z a-z 0-9 _ . : -'), { status: 400 });
    }
    if (!STAFF.some((s) => s.team === team)) {
      throw Object.assign(new Error(`Unknown team "${team}"`), { status: 400 });
    }
    const busy = await this.store.busyStaff();
    const r = this.planResponse({
      id: `FR_${now.getTime()}_${incidentId}`.slice(0, 80), sourceType: 'incident', sourceId: String(incidentId),
      team, zone, area, severity: RESPONSE_MINUTES[severity] ? severity : 'MEDIUM', at: now,
      requestedBy: String(by).slice(0, 60), outcomeKey: 'incident', busy,
    });
    await this.store.insertResponses([r]);
    this.stats.dispatches += 1;
    return { id: r.id, team: r.team, staffId: r.staffId, staffName: r.staffName, plan: r.details.plan };
  }

  /** Live view: who is out, what the rides are doing. */
  async snapshot(now) {
    const since = new Date(now.getTime() - 6 * 3_600_000);
    const responses = await this.store.recentResponses({ since, limit: 60 });
    const busy = new Set(responses.filter((r) => r.status !== 'resolved').map((r) => r.staffId));
    return {
      staff: STAFF.map((s) => ({ ...s, onShift: onShift(s, now), busy: busy.has(s.staffId) })),
      responses,
      rides: ATTRACTIONS.map((a) => {
        const r = this.rides.get(a.name);
        return { attraction: a.name, area: a.area, outdoor: a.outdoor, status: r?.status || 'closed', reason: r?.reason || null, since: iso(r?.since) };
      }),
    };
  }

  // -------------------------------------------------------------------------
  // History, for the backfill
  // -------------------------------------------------------------------------

  /** One day of ride events: open, breakdowns, weather holds, close. */
  rideDay(day, weather) {
    const events = [];
    const at = (h, m = 0) => { const d = new Date(day); d.setHours(h, m, 0, 0); return d; };
    const responses = [];
    for (const a of ATTRACTIONS) {
      const ev = (t, status, prev, reason, until) => {
        const e = this.rideEvent(a, t, status, prev, reason, until);
        events.push(e);
        return e;
      };
      ev(at(OPEN_HOUR), 'open', 'closed', 'Park opening');
      const slots = [];
      const breakdowns = rng.chance(0.35) ? (rng.chance(0.2) ? 2 : 1) : 0;
      for (let i = 0; i < breakdowns; i += 1) slots.push({ kind: 'down', start: rng.int(OPEN_HOUR * 60 + 20, CLOSE_HOUR * 60 - 120) });
      if (a.outdoor && badWeather(weather) && rng.chance(0.6)) slots.push({ kind: 'delayed', start: rng.int(OPEN_HOUR * 60 + 30, CLOSE_HOUR * 60 - 90) });
      slots.sort((x, y) => x.start - y.start);
      let freeFrom = OPEN_HOUR * 60;
      for (const s of slots) {
        if (s.start < freeFrom + 10) continue;
        const t = at(0, s.start);
        if (s.kind === 'delayed') {
          const len = rng.int(15, 45);
          ev(t, 'delayed', 'open', `Weather hold: ${String(weather.condition).toLowerCase()}`, addMin(t, len));
          ev(addMin(t, len), 'open', 'delayed', 'Weather hold lifted');
          freeFrom = s.start + len;
          continue;
        }
        const len = rng.int(12, 55);
        const down = ev(t, 'down', 'open', rng.pick(BREAKDOWN_REASONS), addMin(t, len));
        responses.push(this.completed(this.planResponse({
          id: `FR_${t.getTime()}_${down.id}`.slice(0, 80), sourceType: 'ride_event', sourceId: down.id,
          team: 'Ride Maintenance', zone: a.name, area: a.area, severity: 'HIGH', at: t,
          requestedBy: 'ride operator', outcomeKey: 'ride', workMinutes: Math.max(5, len - 6),
        })));
        let end = addMin(t, len);
        if (rng.chance(0.25)) {
          const repair = rng.int(60, 180);
          ev(end, 'maintenance', 'down', 'Taken out of service for repair', addMin(end, repair));
          end = addMin(end, repair);
          if (end >= at(CLOSE_HOUR)) { freeFrom = CLOSE_HOUR * 60; break; }
          ev(end, 'open', 'maintenance', 'Returned to service');
        } else {
          ev(end, 'open', 'down', 'Reopened after inspection');
        }
        freeFrom = Math.round((end - at(0)) / MIN);
      }
      ev(at(CLOSE_HOUR), 'closed', null, 'Park closed');
    }
    // previous_status for the close is whatever came last; fix it up per ride.
    const last = new Map();
    for (const e of events.sort((x, y) => x.timestamp - y.timestamp)) {
      if (e.previousStatus == null) e.previousStatus = last.get(e.attraction) || 'open';
      last.set(e.attraction, e.status);
    }
    return { events, responses };
  }

  /** Complete responses for a day's security events. */
  securityResponses(events) {
    return events.map((e) => this.completed(this.planResponse({
      id: `FR_${new Date(e.timestamp).getTime()}_${e.id}`.slice(0, 80), sourceType: 'security_event', sourceId: e.id,
      team: TEAM_FOR_EVENT[e.eventType] || 'Security Patrol', zone: e.zone, area: e.area, severity: e.severity,
      at: new Date(e.timestamp), requestedBy: 'control room', outcomeKey: e.eventType,
    })));
  }
}

module.exports = { FieldOps, OPEN_HOUR, CLOSE_HOUR };
