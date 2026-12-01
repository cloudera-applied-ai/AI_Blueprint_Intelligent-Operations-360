'use strict';

/**
 * Field operations tables: the staff roster, the field teams' responses, and
 * the attractions' state changes.
 *
 *   staff            who is on the roster, their team, shift and home area
 *   field_responses  a team answering something: a security event, a ride
 *                    breakdown, or an incident the Application dispatched. The
 *                    times are filled in as they happen (dispatched, on scene,
 *                    resolved), never ahead of the clock
 *   ride_events      every change of an attraction's state: open, delayed,
 *                    down, maintenance, closed
 *
 * The tables are created here at every start, not in db/init, because
 * db/init runs only on a database's first start and these have to reach the
 * deployed one (the same reason the change feed sets itself up). This module
 * is part of the DAL: SELECTs alias to camelCase.
 */

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS staff (
    staff_id    TEXT PRIMARY KEY,
    name        TEXT NOT NULL,
    team        TEXT NOT NULL,
    role        TEXT NOT NULL DEFAULT 'member',
    home_area   TEXT,
    shift       TEXT NOT NULL,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS field_responses (
    id             TEXT PRIMARY KEY,
    source_type    TEXT NOT NULL,          -- security_event | ride_event | incident
    source_id      TEXT NOT NULL,
    team           TEXT NOT NULL,
    staff_id       TEXT,
    staff_name     TEXT,
    zone           TEXT,
    area           TEXT,
    severity       TEXT,
    status         TEXT NOT NULL,          -- requested | dispatched | on_scene | resolved
    requested_by   TEXT NOT NULL,
    requested_at   TIMESTAMPTZ NOT NULL,
    dispatched_at  TIMESTAMPTZ,
    on_scene_at    TIMESTAMPTZ,
    resolved_at    TIMESTAMPTZ,
    outcome        TEXT,
    details        JSONB,
    created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS field_responses_source_idx ON field_responses (source_type, source_id);
CREATE INDEX IF NOT EXISTS field_responses_open_idx ON field_responses (status) WHERE status <> 'resolved';
CREATE INDEX IF NOT EXISTS field_responses_requested_idx ON field_responses (requested_at);

CREATE TABLE IF NOT EXISTS ride_events (
    id               TEXT PRIMARY KEY,
    ts               TIMESTAMPTZ NOT NULL,
    attraction       TEXT NOT NULL,
    area             TEXT NOT NULL,
    status           TEXT NOT NULL,        -- open | delayed | down | maintenance | closed
    previous_status  TEXT,
    reason           TEXT,
    details          JSONB,
    created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ride_events_attraction_ts_idx ON ride_events (attraction, ts);
CREATE INDEX IF NOT EXISTS ride_events_ts_idx ON ride_events (ts);
`;

const RESPONSE_COLUMNS = [
  'id', 'source_type', 'source_id', 'team', 'staff_id', 'staff_name', 'zone', 'area', 'severity',
  'status', 'requested_by', 'requested_at', 'dispatched_at', 'on_scene_at', 'resolved_at', 'outcome', 'details',
];

const RESPONSE_SELECT = `
  id, source_type AS "sourceType", source_id AS "sourceId", team, staff_id AS "staffId",
  staff_name AS "staffName", zone, area, severity, status, requested_by AS "requestedBy",
  requested_at AS "requestedAt", dispatched_at AS "dispatchedAt", on_scene_at AS "onSceneAt",
  resolved_at AS "resolvedAt", outcome, details`;

const j = (v) => (v == null ? null : JSON.stringify(v));

class FieldOpsStore {
  /** @param {import('./database').DatabaseManager} db */
  constructor(db) {
    this.db = db;
  }

  async ensure() {
    await this.db.tx(async (client) => {
      await client.query("SELECT pg_advisory_xact_lock(hashtext('field_ops_setup'))");
      await client.query(SCHEMA_SQL);
    });
  }

  async upsertStaff(staff) {
    return this.db.bulkInsert('staff', ['staff_id', 'name', 'team', 'role', 'home_area', 'shift'],
      staff.map((s) => ({
        staff_id: s.staffId, name: s.name, team: s.team, role: s.role, home_area: s.homeArea, shift: s.shift,
      })),
      { onConflict: `ON CONFLICT (staff_id) DO UPDATE SET name = EXCLUDED.name, team = EXCLUDED.team,
        role = EXCLUDED.role, home_area = EXCLUDED.home_area, shift = EXCLUDED.shift, updated_at = now()` });
  }

  static responseRow(r) {
    return {
      id: r.id, source_type: r.sourceType, source_id: r.sourceId, team: r.team, staff_id: r.staffId || null,
      staff_name: r.staffName || null, zone: r.zone || null, area: r.area || null, severity: r.severity || null,
      status: r.status, requested_by: r.requestedBy, requested_at: r.requestedAt,
      dispatched_at: r.dispatchedAt || null, on_scene_at: r.onSceneAt || null, resolved_at: r.resolvedAt || null,
      outcome: r.outcome || null, details: j(r.details),
    };
  }

  async insertResponses(responses) {
    return this.db.bulkInsert('field_responses', RESPONSE_COLUMNS, responses.map(FieldOpsStore.responseRow),
      { onConflict: 'ON CONFLICT (id) DO NOTHING' });
  }

  /** Security events with no response yet, reported between `from` and `to`. */
  async unansweredSecurityEvents(from, to) {
    return this.db.many(
      `SELECT e.id, e.ts AS "timestamp", e.zone, e.area, e.event_type AS "eventType", e.severity
         FROM security_events e
        WHERE e.ts > $1::timestamptz AND e.ts <= $2::timestamptz
          AND NOT EXISTS (SELECT 1 FROM field_responses r
                           WHERE r.source_type = 'security_event' AND r.source_id = e.id)
        ORDER BY e.ts`, [from, to]);
  }

  async openResponses() {
    return this.db.many(`SELECT ${RESPONSE_SELECT} FROM field_responses WHERE status <> 'resolved' ORDER BY requested_at`);
  }

  async recentResponses({ since, limit = 100 }) {
    return this.db.many(
      `SELECT ${RESPONSE_SELECT} FROM field_responses
        WHERE requested_at >= $1::timestamptz OR status <> 'resolved'
        ORDER BY requested_at DESC LIMIT $2`, [since, limit]);
  }

  async responsesFor(sourceType, sourceId) {
    return this.db.many(
      `SELECT ${RESPONSE_SELECT} FROM field_responses WHERE source_type = $1 AND source_id = $2
        ORDER BY requested_at`, [sourceType, sourceId]);
  }

  /** Move a response on; resolving one for a security event resolves the event. */
  async advanceResponse(r) {
    await this.db.tx(async (client) => {
      await client.query(
        `UPDATE field_responses
            SET status = $2, dispatched_at = $3, on_scene_at = $4, resolved_at = $5, outcome = $6,
                details = $7, updated_at = now()
          WHERE id = $1`,
        [r.id, r.status, r.dispatchedAt || null, r.onSceneAt || null, r.resolvedAt || null, r.outcome || null, j(r.details)]);
      if (r.status === 'resolved' && r.sourceType === 'security_event') {
        await client.query(
          `UPDATE security_events
              SET resolved_at = $2,
                  details = COALESCE(details, '{}'::jsonb) || jsonb_build_object('resolvedBy', $3::text, 'outcome', $4::text)
            WHERE id = $1 AND resolved_at IS NULL`,
          [r.sourceId, r.resolvedAt, `${r.team}: ${r.staffName || 'team'}`, r.outcome]);
      }
    });
  }

  /** Staff ids with a response not yet resolved: busy. */
  async busyStaff() {
    const rows = await this.db.many(
      "SELECT DISTINCT staff_id AS \"staffId\" FROM field_responses WHERE status <> 'resolved' AND staff_id IS NOT NULL");
    return new Set(rows.map((r) => r.staffId));
  }

  /**
   * Resolve every security event's response at once, for the backfill: the
   * events are in the past, so every response is complete.
   */
  async resolveSecurityEvents(responses) {
    if (!responses.length) return 0;
    const res = await this.db.run(
      `UPDATE security_events e
          SET resolved_at = x.resolved_at,
              details = COALESCE(e.details, '{}'::jsonb) || jsonb_build_object('resolvedBy', x.by, 'outcome', x.outcome)
         FROM jsonb_to_recordset($1::jsonb) AS x(id text, resolved_at timestamptz, by text, outcome text)
        WHERE e.id = x.id AND e.resolved_at IS NULL`,
      [JSON.stringify(responses.map((r) => ({
        id: r.sourceId, resolved_at: r.resolvedAt, by: `${r.team}: ${r.staffName || 'team'}`, outcome: r.outcome,
      })))]);
    return res.rowCount;
  }

  async insertRideEvents(events) {
    return this.db.bulkInsert('ride_events', ['id', 'ts', 'attraction', 'area', 'status', 'previous_status', 'reason', 'details'],
      events.map((e) => ({
        id: e.id, ts: e.timestamp, attraction: e.attraction, area: e.area, status: e.status,
        previous_status: e.previousStatus || null, reason: e.reason || null, details: j(e.details),
      })),
      { onConflict: 'ON CONFLICT (id) DO NOTHING' });
  }

  /** The latest state of every attraction that has one. */
  async rideStates() {
    return this.db.many(
      `SELECT DISTINCT ON (attraction) attraction, area, status, reason, ts AS "since", details
         FROM ride_events
        ORDER BY attraction, ts DESC, id DESC`);
  }
}

module.exports = { FieldOpsStore, SCHEMA_SQL };
