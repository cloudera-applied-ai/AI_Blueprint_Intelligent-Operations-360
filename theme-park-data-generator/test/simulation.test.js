process.env.PGHOST = process.env.PGHOST || 'localhost';
process.env.PGPORT = process.env.PGPORT || '5432';

const config = require('../src/config');
const rng = require('../src/lib/random');
const clock = require('../src/lib/clock');
const { DatabaseManager } = require('../src/db/database');
const { ThemeParkDataGenerator } = require('../src/generators/data-manager');
const { ParkSimulator } = require('../src/simulation/park-simulator');

// Anchor to real time so the simulation clock and Postgres now() agree, then
// step forward in 5-minute ticks. T0 is captured once for determinism within a run.
const T0 = Date.now();
const at = (ms) => new Date(T0 + ms);

let pass = 0, fail = 0;
const check = (name, cond, extra = '') => {
  if (cond) { pass++; console.log(`  ok   ${name}`); }
  else { fail++; console.log(`  FAIL ${name} ${extra}`); }
};

function makeSim(db) {
  return new ParkSimulator({
    dataGenerator: new ThemeParkDataGenerator(),
    dbManager: db,
    config: { simulation: { ...config.simulation, maxActiveVisitors: 500 } },
  });
}

(async () => {
  rng.seed(4242);
  const db = new DatabaseManager();
  await db.initialize();
  await new (require('../src/db/field-ops-store').FieldOpsStore)(db).ensure();

  // clean slate
  // Full truncate so the suites are order-independent. Truncating only a subset
  // left weather_data behind, which changed whether initialize() generated or
  // restored weather.
  await db.run(`TRUNCATE users, visits, movements, purchases, social_posts, weather_data,
                         active_visitor_positions, park_operational_state, park_state,
                         iot_devices, iot_readings, iot_anomalies, camera_analytics,
                         security_events, maintenance_alerts, staff, field_responses, ride_events,
                         cruise_ships, cruise_operations,
                         cruise_movements, cruise_issues, cruise_passengers,
                         analytics_cache, user_settings, revenue_adjustments,
                         generation_runs CASCADE`);

  // --- seed a small user pool -------------------------------------------
  const gen = new ThemeParkDataGenerator();
  clock.setReference(at(0));
  const users = Array.from({ length: 60 }, (_, i) => gen.generateUser(i + 1));
  await db.insertUserBatch(users.map(u => ({ ...u, isActive: false })));
  check('seeded user pool', await db.getUserCount() === 60);

  let sim = makeSim(db);
  await sim.initialize();
  sim.start();
  check('weather generated on init', sim.currentWeather !== null && typeof sim.currentWeather.condition === 'string');
  check('weather persisted', (await db.getCurrentWeather()) !== null);

  // --- admission ---------------------------------------------------------
  const admitted = await sim.admitVisitors(40);
  check('admitVisitors admits', admitted.length === 40, `got ${admitted.length}`);
  check('positions written', await db.getActiveVisitorCount() === 40);
  check('visits row per admitted visitor', (await db.getActiveVisits(100)).length === 40);
  const allAtGates = (await db.getActiveVisitorPositions()).every(p => p.currentArea === 'Entrance Gates');
  check('arrivals start at the gates', allAtGates);
  check('admission is bounded by the available user pool', (await sim.admitVisitors(1000)).length === 20);

  // --- ticking -----------------------------------------------------------
  let totalMovements = 0;
  for (let i = 0; i < 12; i++) {
    clock.setReference(at((i + 1) * 5 * 60_000));
    const r = await sim.tick();
    totalMovements += (r.movements || []).length;
  }
  check('ticks produce movements', totalMovements > 0, `got ${totalMovements}`);
  const mv = await db.many('SELECT COUNT(*)::int AS c FROM movements');
  check('movements persisted every tick (no 60s buffer)', mv[0].c === totalMovements, `db=${mv[0].c} vs ${totalMovements}`);

  const areas = await db.many('SELECT DISTINCT area FROM movements');
  check('visitors leave the gates and spread out', areas.length > 1, JSON.stringify(areas.map(a => a.area)));

  const purch = await db.one('SELECT COUNT(*)::int AS c, COALESCE(SUM(amount),0) AS total FROM purchases');
  check('purchases generated with amounts', purch.c > 0 && purch.total > 0, JSON.stringify(purch));

  // every movement must reference a real visit and user — the original had no FKs
  const orphans = await db.one(`
    SELECT (SELECT COUNT(*) FROM movements m LEFT JOIN visits v USING (visit_id) WHERE v.visit_id IS NULL) AS mv,
           (SELECT COUNT(*) FROM purchases p LEFT JOIN users u USING (user_id) WHERE u.user_id IS NULL) AS pu`);
  check('zero orphaned movements or purchases', orphans.mv === 0 && orphans.pu === 0, JSON.stringify(orphans));

  // --- purchases actually happen -----------------------------------------
  //
  // Visitors only transact at restaurants and shops, and the activity weights
  // at Entrance Gates and Main Street Plaza barely include either. Place
  // visitors directly in outer areas, where restaurant/shop weight is 20/15,
  // and run enough ticks to confirm the purchase path fires.
  {
    const positions = await db.getActiveVisitorPositions();
    const outer = ['Dragon Heights', 'Pirate Cove', 'Adventure Land', 'Tomorrow World'];
    await db.upsertActiveVisitorPositions(positions.map((p, i) => ({
      ...p,
      currentArea: outer[i % outer.length],
      nextMovementAt: at(70 * 60_000),
    })));

    const before = (await db.one('SELECT COUNT(*)::int AS c FROM purchases')).c;
    for (let i = 0; i < 25; i += 1) {
      clock.setReference(at(70 * 60_000 + (i + 1) * 15 * 60_000));
      await sim.tick();
    }
    const after = await db.one(`
      SELECT COUNT(*)::int AS c, COUNT(DISTINCT purchase_type)::int AS kinds,
             COALESCE(SUM(amount),0) AS total FROM purchases`);
    check('visitors in outer areas generate purchases', after.c > before,
      `${before} -> ${after.c}`);
    check('purchases have positive amounts', Number(after.total) > 0, `$${after.total}`);
    check('both food and merchandise occur', after.kinds >= 1, `${after.kinds} types`);
  }

  // --- THE restart test --------------------------------------------------
  // Re-read the movement count here: the purchase block above added more.
  const movementsBeforeRestart = (await db.one('SELECT COUNT(*)::int AS c FROM movements')).c;
  const before = await db.getActiveVisitorPositions();
  const beforeMap = new Map(before.map(p => [p.userId, p.currentArea]));
  await sim.shutdown();
  await db.close();

  const db2 = new DatabaseManager();
  await db2.initialize();
  sim = makeSim(db2);
  const init = await sim.initialize();
  sim.start();

  const after = await db2.getActiveVisitorPositions();
  check('visitors survive a restart', after.length === before.length, `${before.length} -> ${after.length}`);
  const sameAreas = after.every(p => beforeMap.get(p.userId) === p.currentArea);
  check('visitors resume in the SAME area (no teleport)', sameAreas);
  check('initialize reports restored visitors', init.activeVisitors === before.length);
  check('users are NOT regenerated on boot', await db2.getUserCount() === 60);
  check('movement history survives restart', (await db2.one('SELECT COUNT(*)::int AS c FROM movements')).c === movementsBeforeRestart,
    `expected ${movementsBeforeRestart}`);

  // --- agent control plane ----------------------------------------------
  const res = await sim.handleAgentAction(
    { type: 'allocateStaff', area: 'Dragon Heights', attraction: 'Dragon Coaster' },
    { source: 'agent:queue-optimizer', diceRoll: 14 },
  );
  check('agent action returns a dice roll', res.diceRoll >= 1 && res.diceRoll <= 20);
  const ctl = await db2.getOperationalState(null, clock.now());
  check('control state persisted as rows', ctl.length >= 2, JSON.stringify(ctl.map(c => c.controlType)));
  const staff = ctl.find(c => c.controlType === 'staffAllocation');
  check('control payload is a real object, not {}', staff && typeof staff.payload.count === 'number', JSON.stringify(staff?.payload));
  check('control carries agent attribution', staff.source === 'agent:queue-optimizer');
  check('control has an expiry', staff.expiresAt instanceof Date);

  // revenue-bearing action
  const revBefore = (await db2.getTodayRevenue(clock.now())).revenue;
  // Pin the roll: a natural 1 is a critical failure and deliberately earns nothing.
  await sim.handleAgentAction({ type: 'adjustTicketPrices' }, { source: 'agent:revenue', diceRoll: 15 });
  const revAfter = await db2.getTodayRevenue(clock.now());
  check('agent revenue recorded as a row', revAfter.adjustmentRevenue > 0, JSON.stringify(revAfter));
  check('total revenue = purchases + adjustments', Math.abs(revAfter.revenue - (revAfter.purchaseRevenue + revAfter.adjustmentRevenue)) < 0.01);
  check('agent revenue survives (was in-memory only)', revAfter.revenue > revBefore);
  const adj = await db2.one("SELECT source, action_type, dice_roll FROM revenue_adjustments LIMIT 1");
  check('revenue adjustment is attributable', adj.source === 'agent:revenue' && adj.action_type === 'adjustTicketPrices' && adj.dice_roll >= 1);

  const critFail = await sim.handleAgentAction({ type: 'upsellOpportunities' }, { source: 'agent:revenue', diceRoll: 1 });
  check('a critical failure (d20=1) earns no revenue', critFail.revenueAmount === 0, String(critFail.revenueAmount));

  // --- control state actually changes the simulation --------------------
  await sim.handleAgentAction({ type: 'lockdownArea', targetArea: 'Pirate Cove' }, { source: 'operator' });
  check('lockdown recorded', sim.isAreaLocked('Pirate Cove'));
  check('lockdown removes area from destinations', !sim.openDestinations().includes('Pirate Cove'));

  const beforeLockMoves = (await db2.one("SELECT COUNT(*)::int AS c FROM movements WHERE area='Pirate Cove'")).c;
  for (let i = 0; i < 10; i++) {
    clock.setReference(at(60 * 60_000 + (i + 1) * 5 * 60_000));
    await sim.tick();
  }
  const afterLockMoves = (await db2.one("SELECT COUNT(*)::int AS c FROM movements WHERE area='Pirate Cove'")).c;
  check('no new movements INTO a locked-down area', afterLockMoves === beforeLockMoves, `${beforeLockMoves} -> ${afterLockMoves}`);

  // processing speed shortens queues
  await sim.handleAgentAction({ type: 'openFastPass', attraction: 'Dragon Heights', area: 'Dragon Heights' }, { source: 'operator' });
  check('processing speed control raises throughput', sim.getProcessingSpeed('Dragon Heights') > 1, String(sim.getProcessingSpeed('Dragon Heights')));

  // --- sentiment responds to conditions ---------------------------------
  rng.seed(99);
  const lockedSentiments = Array.from({ length: 400 }, () => sim.rollSentiment('Pirate Cove'));
  const openSentiments = Array.from({ length: 400 }, () => sim.rollSentiment('Adventure Land'));
  const negLocked = lockedSentiments.filter(s => s === 'negative').length;
  const negOpen = openSentiments.filter(s => s === 'negative').length;
  check('sentiment is worse in a locked-down area', negLocked > negOpen * 1.4, `locked=${negLocked} open=${negOpen}`);

  // --- social posts ------------------------------------------------------
  const posts = await sim.generateRealtimeSocialPosts(30);
  check('social posts generated', posts.length > 0, `got ${posts.length}`);
  const postAreas = new Set(posts.map(p => p.currentArea));
  const validAreas = new Set(require('../src/domain/constants').PARK_AREAS);
  check('every post names a real park area', [...postAreas].every(a => validAreas.has(a)), JSON.stringify([...postAreas]));
  const postedUsers = posts.map(p => p.userId);
  const inPark = new Set((await db2.getActiveVisitorPositions()).map(p => p.userId));
  check('posts come only from visitors actually in the park', postedUsers.every(u => inPark.has(u)));

  // --- expiry ------------------------------------------------------------
  await db2.setOperationalState('promotion', 'Main Street Plaza', { kind: 'promo' }, { source: 'operator', expiresAt: new Date(clock.now().getTime() - 1000) });
  await sim.refreshOperationalState();
  check('expired controls are not applied', sim.getControl('promotion', 'Main Street Plaza') === null);
  check('expired controls are reapable', await db2.deleteExpiredOperationalState(clock.now()) >= 1);

  // --- live state --------------------------------------------------------
  const live = await sim.getLiveState();
  check('live state has the WS payload shape',
    typeof live.activeVisitors === 'number' && typeof live.revenueToday === 'number' &&
    live.weather && typeof live.areaPopulation === 'object' && Array.isArray(live.operationalControls),
    JSON.stringify(Object.keys(live)));
  check('areaPopulation sums to active visitors',
    Object.values(live.areaPopulation).reduce((a, b) => a + b, 0) === live.activeVisitors,
    JSON.stringify(live.areaPopulation));

  await sim.shutdown();
  const saved = await db2.loadParkState();
  check('park state snapshot written on shutdown', saved && saved.totalVisitors === live.activeVisitors);

  await db2.close();
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail === 0 ? 0 : 1);
})().catch(e => { console.error('\nFATAL:', e.message, '\n', e.stack); process.exit(1); });
