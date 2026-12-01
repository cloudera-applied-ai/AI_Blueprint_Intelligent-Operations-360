process.env.PGHOST = process.env.PGHOST || 'localhost';
process.env.PGPORT = process.env.PGPORT || '5432';
process.env.NODE_ENV = 'test';
require('../src/config');
const rng = require('../src/lib/random');
const { DatabaseManager } = require('../src/db/database.js');
const { FieldOpsStore } = require('../src/db/field-ops-store.js');
const { FieldOps } = require('../src/simulation/field-ops.js');
const { STAFF, TEAM_FOR_EVENT } = require('../src/domain/staff.js');
const { ATTRACTIONS } = require('../src/domain/constants.js');

// Field teams, responses and ride state. Truncates, like the other suites.
(async () => {
  const db = new DatabaseManager();
  await db.initialize();
  const store = new FieldOpsStore(db);
  await store.ensure();
  await store.ensure();
  await db.run(`TRUNCATE security_events, maintenance_alerts, staff, field_responses, ride_events CASCADE`);
  rng.seed(42);
  let pass = 0, fail = 0;
  const check = (name, cond, extra = '') => {
    if (cond) { pass++; console.log(`  ok   ${name}`); }
    else { fail++; console.log(`  FAIL ${name} ${extra}`); }
  };
  const MIN = 60_000;

  const ops = new FieldOps({ store, db });
  const init = await ops.initialize();
  check('the roster is loaded', init.staff === STAFF.length && (await db.one('SELECT COUNT(*) AS n FROM staff')).n === STAFF.length);
  await ops.initialize();
  check('loading the roster again changes nothing', (await db.one('SELECT COUNT(*) AS n FROM staff')).n === STAFF.length);
  check('every event type has a team with members', Object.values(TEAM_FOR_EVENT).every((t) => STAFF.some((s) => s.team === t)));

  // --- responses ------------------------------------------------------------
  const t0 = new Date('2026-07-01T12:00:00Z');
  await db.insertSecurityEventBatch([
    { id: 'SE_A', zone: 'Adventure Land', area: 'Adventure Land', timestamp: t0, eventType: 'medical_assist', severity: 'HIGH', description: 'x' },
    { id: 'SE_B', zone: 'Parking Lot A', area: null, timestamp: new Date(t0.getTime() + 30_000), eventType: 'altercation', severity: 'LOW', description: 'y' },
    { id: 'SE_FUTURE', zone: 'Kids Zone', area: 'Princess Gardens', timestamp: new Date(t0.getTime() + 3 * 3_600_000), eventType: 'lost_child', severity: 'MEDIUM', description: 'z' },
  ]);
  ops.lastStep = new Date(t0.getTime() - MIN);
  let r = await ops.step(new Date(t0.getTime() + MIN), { running: true });
  check('new events get a response each', r.responses === 2, JSON.stringify(r));
  const rows = await db.many('SELECT * FROM field_responses ORDER BY requested_at');
  check('the team matches the event', rows[0].team === 'First Aid' && rows[1].team === 'Security Patrol');
  check('a future event is not answered early', !rows.some((x) => x.source_id === 'SE_FUTURE'));
  check('no time is written ahead of the clock', rows.every((x) => !x.resolved_at || x.resolved_at <= new Date(t0.getTime() + MIN)));
  r = await ops.step(new Date(t0.getTime() + 2 * MIN), { running: true });
  check('an event is answered once', r.responses === 0);

  // Walk the clock forward until both are resolved.
  for (let m = 3; m <= 120; m += 1) await ops.step(new Date(t0.getTime() + m * MIN), { running: true });
  const done = await db.many("SELECT * FROM field_responses WHERE source_type = 'security_event' ORDER BY requested_at");
  check('responses resolve in order: dispatched, on scene, resolved', done.every((x) => x.status === 'resolved'
    && x.requested_at <= x.dispatched_at && x.dispatched_at <= x.on_scene_at && x.on_scene_at <= x.resolved_at), JSON.stringify(done.map((x) => x.status)));
  check('every response names a staff member on the team', done.every((x) => STAFF.some((s) => s.staffId === x.staff_id && s.team === x.team && s.name === x.staff_name)));
  const ev = await db.one("SELECT resolved_at, details FROM security_events WHERE id = 'SE_A'");
  check('resolving a response resolves its event', ev.resolved_at && ev.details.resolvedBy && ev.details.outcome);

  // --- dispatch from the Application ------------------------------------------
  const now = new Date(t0.getTime() + 121 * MIN);
  const d = await ops.dispatch({ incidentId: 'INC-1042', team: 'K9 Unit', area: 'Adventure Land', severity: 'CRITICAL', by: 'Sam' }, now);
  check('a dispatch names who is going', d.team === 'K9 Unit' && /^STF-/.test(d.staffId) && d.staffName);
  const bad = async (body) => { try { await ops.dispatch(body, now); return null; } catch (e) { return e; } };
  check('an unknown team is refused', (await bad({ incidentId: 'INC-1', team: 'Clowns' }))?.status === 400);
  check('a malformed incident id is refused', (await bad({ incidentId: 'a b;c', team: 'K9 Unit' }))?.status === 400);
  for (let m = 1; m <= 90; m += 1) await ops.step(new Date(now.getTime() + m * MIN), { running: true });
  const inc = await store.responsesFor('incident', 'INC-1042');
  check('a dispatched incident is worked to resolved', inc.length === 1 && inc[0].status === 'resolved' && inc[0].requestedBy === 'Sam');

  // --- rides ------------------------------------------------------------------
  await db.run('TRUNCATE ride_events');
  await db.run("DELETE FROM field_responses WHERE source_type = 'ride_event'");
  const rides = new FieldOps({ store, db });
  await rides.initialize();
  const morning = new Date('2026-07-02T08:58:00Z');
  for (let m = 0; m < 6; m += 1) await rides.step(new Date(morning.getTime() + m * MIN), { running: true });
  const states = await store.rideStates();
  check('every attraction opens with the park', states.length === ATTRACTIONS.length && states.every((s) => s.status === 'open'), JSON.stringify(states.map((s) => s.status)));
  // A busy afternoon, in rain, with every area past a predicted failure.
  await db.insertMaintenanceAlertBatch(ATTRACTIONS.map((a, i) => ({
    id: `MA_T${i}`, deviceId: null, attraction: null, area: a.area, timestamp: morning, alertType: 'bearing_wear',
    severity: 'HIGH', predictedFailure: morning, confidence: 0.9,
  })));
  const rain = { condition: 'rainy', temperature: 60 };
  for (let m = 6; m < 600; m += 1) await rides.step(new Date(morning.getTime() + m * MIN), { running: true, weather: rain });
  const seen = new Set((await db.many('SELECT DISTINCT status FROM ride_events')).map((x) => x.status));
  check('rides break down, are held for weather and repaired', ['down', 'delayed', 'open'].every((s) => seen.has(s)), [...seen].join(','));
  const transitions = await db.many('SELECT attraction, status, previous_status FROM ride_events ORDER BY attraction, ts, id');
  let consistent = true;
  const lastBy = new Map();
  for (const t of transitions) {
    const prev = lastBy.get(t.attraction);
    if (prev && t.previous_status !== prev) consistent = false;
    if (t.status === t.previous_status) consistent = false;
    lastBy.set(t.attraction, t.status);
  }
  check('every ride event follows the last one', consistent);
  const downs = await db.one("SELECT COUNT(*) AS n FROM ride_events WHERE status = 'down'");
  const rideResponses = await db.one("SELECT COUNT(*) AS n FROM field_responses WHERE source_type = 'ride_event' AND team = 'Ride Maintenance'");
  check('every breakdown gets Ride Maintenance', downs.n > 0 && downs.n === rideResponses.n, `${downs.n} vs ${rideResponses.n}`);
  await rides.step(new Date('2026-07-02T22:01:00Z'), { running: true });
  check('every attraction closes with the park', (await store.rideStates()).every((s) => s.status === 'closed'));

  const restarted = new FieldOps({ store, db });
  await restarted.initialize();
  check('ride state survives a restart', restarted.rides.size === ATTRACTIONS.length && [...restarted.rides.values()].every((x) => x.status === 'closed'));

  // --- history ----------------------------------------------------------------
  const day = new Date('2026-06-15T00:00:00Z');
  const hist = rides.rideDay(day, { condition: 'stormy' });
  const byRide = new Map();
  for (const e of hist.events) {
    if (!byRide.has(e.attraction)) byRide.set(e.attraction, []);
    byRide.get(e.attraction).push(e);
  }
  check('a history day opens and closes every ride', [...byRide.values()].every((es) => es[0].status === 'open' && es.at(-1).status === 'closed'));
  check('history stays inside the day', hist.events.every((e) => e.timestamp >= day && e.timestamp <= new Date(day.getTime() + 86_400_000)));
  check('history responses are complete', hist.responses.every((x) => x.status === 'resolved' && x.resolvedAt));
  const sec = rides.securityResponses([{ id: 'SE_H', timestamp: day, zone: 'Kids Zone', area: 'Princess Gardens', eventType: 'lost_child', severity: 'LOW' }]);
  check('a history event gets a complete response from its team', sec[0].status === 'resolved' && sec[0].team === 'Guest Services');

  await db.close();
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail === 0 ? 0 : 1);
})().catch((e) => { console.error('\nFATAL:', e.message, '\n', e.stack); process.exit(1); });
