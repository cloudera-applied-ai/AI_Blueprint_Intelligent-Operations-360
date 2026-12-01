process.env.PGHOST = process.env.PGHOST || 'localhost';
process.env.PGPORT = process.env.PGPORT || '5432';
const { DatabaseManager } = require('../src/db/database.js');

(async () => {
  const db = new DatabaseManager();
  await db.initialize();
  await new (require('../src/db/field-ops-store').FieldOpsStore)(db).ensure();

  // Start from a clean slate so the suites are order-independent.
  await db.run(`TRUNCATE users, visits, movements, purchases, social_posts, weather_data,
                         active_visitor_positions, park_operational_state, park_state,
                         iot_devices, iot_readings, iot_anomalies, camera_analytics,
                         security_events, maintenance_alerts, staff, field_responses, ride_events,
                         cruise_ships, cruise_operations,
                         cruise_movements, cruise_issues, cruise_passengers,
                         analytics_cache, user_settings, revenue_adjustments,
                         generation_runs CASCADE`);
  let pass = 0, fail = 0;
  const check = (name, cond, extra='') => {
    if (cond) { pass++; console.log(`  ok   ${name}`); }
    else { fail++; console.log(`  FAIL ${name} ${extra}`); }
  };

  // --- users ---
  const users = [1,2,3].map(i => ({
    userId: `USR_${i}`,
    personalInfo: { firstName: `First${i}`, lastName: 'Test', age: 30+i, email: `u${i}@x.com` },
    socialNetworks: { Instagram: { username: `ig${i}`, followers: 100*i } },
    visitorProfile: { type: 'regular', groupType: 'couple' },
    loyaltyData: { tier: 'gold', points: 500 },
    socialPosts: [],
    isActive: false,
  }));
  const n = await db.insertUserBatch(users);
  check('insertUserBatch returns count', n === 3, `got ${n}`);
  check('getUserCount', await db.getUserCount() === 3);

  const u = await db.getUser('USR_1');
  check('getUser camelCase aliasing', u && u.userId === 'USR_1' && u.personalInfo.firstName === 'First1');
  check('getUser JSONB parsed to object', u && typeof u.personalInfo === 'object');

  // upsert idempotency
  await db.insertUserBatch(users);
  check('batch upsert is idempotent', await db.getUserCount() === 3);

  // the USING SAMPLE replacement
  const rnd = await db.getRandomInactiveUsers(2);
  check('getRandomInactiveUsers (USING SAMPLE fix)', rnd.length === 2 && rnd[0].userId, JSON.stringify(rnd));

  const search = await db.searchUsers('first1', 1, 10);
  check('searchUsers matches JSONB text', search.total === 1 && search.users[0].userId === 'USR_1', JSON.stringify(search.total));
  const searchAll = await db.searchUsers('', 1, 2);
  check('searchUsers paging', searchAll.users.length === 2 && searchAll.total === 3);

  // --- visits ---
  const today = new Date().toISOString().slice(0,10);
  await db.insertVisitBatch([
    { visitId:'V1', userId:'USR_1', date: today, entryTime:'09:15', entryGate:'North', ticketType:'single_day', weather:{condition:'sunny'}, isActive:true },
    { visitId:'V2', userId:'USR_2', date: today, entryTime:'10:00', entryGate:'South', ticketType:'annual', weather:{condition:'sunny'}, isActive:true },
  ]);
  check('getActiveVisits', (await db.getActiveVisits()).length === 2);

  // FK enforcement — the original declared none
  let fkBlocked = false;
  try { await db.insertVisitBatch([{ visitId:'V9', userId:'NOPE', date: today, isActive:true }]); }
  catch (e) { fkBlocked = e.code === '23503'; }
  check('FK rejects orphaned visit', fkBlocked);

  // --- events ---
  const now = new Date();
  const mv = await db.insertMovementBatch([
    { id:'M1', visitId:'V1', userId:'USR_1', timestamp:now, area:'Dragon Heights', activity:{type:'ride',name:'Dragon Coaster'}, duration:3, waitTime:25 },
    { id:'M2', visitId:'V1', userId:'USR_1', timestamp:now, area:'Pirate Cove', activity:{type:'ride'}, duration:12, waitTime:10 },
  ]);
  check('insertMovementBatch', mv === 2, `got ${mv}`);
  check('getRecentMovements bound interval', (await db.getRecentMovements(60)).length === 2);

  const pu = await db.insertPurchaseBatch([
    { id:'P1', visitId:'V1', userId:'USR_1', timestamp:now, type:'merchandise', location:'Dragon Treasures', items:[{item:'Pin',price:10}], amount:10.50, paymentMethod:'card', weatherRelated:false },
    { id:'P2', visitId:'V2', userId:'USR_2', timestamp:now, type:'food', location:'Dragon BBQ', items:[{item:'BBQ',price:22}], amount:22.00, paymentMethod:'cash', weatherRelated:false },
  ]);
  check('insertPurchaseBatch', pu === 2);
  const rev = await db.getTodayRevenue();
  check('getTodayRevenue NUMERIC parsed as number', typeof rev.revenue === 'number' && Math.abs(rev.revenue - 32.5) < 0.001, JSON.stringify(rev));
  check('getTodayRevenue transactions is number', rev.transactions === 2, JSON.stringify(rev));
  check('getRecentPurchases join', (await db.getRecentPurchases(60)).length === 2);

  await db.insertSocialPostBatch([
    { id:'S1', userId:'USR_1', platform:'Instagram', username:'ig1', content:'Great day!', sentiment:'positive', timestamp:now, likes:5, shares:1, currentArea:'Dragon Heights', weather:'sunny' },
    { id:'S2', userId:'USR_2', platform:'Twitter', username:'t2', content:'Long lines', sentiment:'negative', timestamp:now, likes:0, shares:0, currentArea:'Pirate Cove', weather:'sunny' },
  ]);
  const sent = await db.getSentimentAnalytics('today');
  check('getSentimentAnalytics', sent.length === 2 && sent.every(r => typeof r.count === 'number'), JSON.stringify(sent));
  check('getRecentSocialPosts', (await db.getRecentSocialPosts(24)).length === 2);

  // --- weather ---
  await db.upsertWeather({ date: today, condition:'sunny', temperature:78, humidity:45, windSpeed:8, visibility:9.5, uvIndex:6, hourlyForecast:[{hour:9,temp:70}] });
  const w = await db.getCurrentWeather();
  check('getCurrentWeather', w && w.condition === 'sunny' && w.visibility === 9.5, JSON.stringify(w));
  await db.upsertWeather({ date: today, condition:'rainy', temperature:60 });
  check('weather upsert overwrites same day', (await db.getCurrentWeather()).condition === 'rainy');

  // --- active positions (new) ---
  await db.upsertActiveVisitorPositions([
    { userId:'USR_1', visitId:'V1', currentArea:'Dragon Heights', currentActivity:{type:'ride'}, enteredAreaAt:now, nextMovementAt:new Date(Date.now()-1000), visitStartedAt:now, plannedExitAt:new Date(Date.now()+3600e3) },
    { userId:'USR_2', visitId:'V2', currentArea:'Pirate Cove', currentActivity:null, enteredAreaAt:now, nextMovementAt:new Date(Date.now()+600e3), visitStartedAt:now },
  ]);
  check('getActiveVisitorCount', await db.getActiveVisitorCount() === 2);
  const due = await db.getDueVisitorPositions();
  check('getDueVisitorPositions filters by next_movement_at', due.length === 1 && due[0].userId === 'USR_1', JSON.stringify(due.map(d=>d.userId)));
  const pop = await db.getAreaPopulation();
  check('getAreaPopulation', pop.length === 2 && pop.every(p => typeof p.count === 'number'));
  // position upsert must move, not duplicate
  await db.upsertActiveVisitorPositions([{ userId:'USR_1', visitId:'V1', currentArea:'Main Street Plaza', enteredAreaAt:now, visitStartedAt:now }]);
  check('position upsert relocates without duplicating', await db.getActiveVisitorCount() === 2);
  check('removeActiveVisitors', await db.removeActiveVisitors(['USR_2']) === 1);

  // --- operational state (the agent control channel) ---
  await db.setOperationalState('staffAllocation', 'Dragon Heights', { staff: 12, reason:'queue surge' }, { source:'agent:queue-optimizer' });
  await db.setOperationalState('promotion', '*', { discount: 0.15 }, { source:'agent:revenue', expiresAt: new Date(Date.now()-1000) });
  const live = await db.getOperationalState();
  check('expired operational state excluded', live.length === 1 && live[0].controlType === 'staffAllocation', JSON.stringify(live.map(l=>l.controlType)));
  check('operational payload survives as object (not {})', live[0].payload.staff === 12, JSON.stringify(live[0].payload));
  check('deleteExpiredOperationalState', await db.deleteExpiredOperationalState() === 1);

  // --- park state ---
  await db.saveParkState({ isOpen:true, totalVisitors:1234, revenueToday:5678.90, status:{ weather:'rainy' } });
  const ps = await db.loadParkState();
  check('loadParkState', ps && ps.totalVisitors === 1234 && ps.revenueToday === 5678.90 && ps.status.weather === 'rainy', JSON.stringify(ps));
  await db.saveParkState({ isOpen:false, totalVisitors:9, revenueToday:1, status:{} });
  check('park_state single-row constraint holds', (await db.many('SELECT * FROM park_state')).length === 1);

  // --- iot ---
  await db.upsertIotDevices([
    { deviceId:'CAM_01', deviceType:'camera', zone:'Thunder Mountain', area:'Dragon Heights', location:'queue', metadata:{res:'4k'} },
    { deviceId:'SEN_01', deviceType:'ride_sensor', zone:'Splash Zone', area:'Pirate Cove', metadata:{} },
    { deviceId:'PRK_01', deviceType:'camera', zone:'Parking Lot A', area:null, location:'row 3', metadata:{} },
  ]);
  check('upsertIotDevices', (await db.many('SELECT 1 FROM iot_devices')).length === 3);
  check('device outside a guest area stores NULL area', (await db.one("SELECT area FROM iot_devices WHERE device_id='PRK_01'")).area === null);
  check('insertIotReadingBatch', await db.insertIotReadingBatch([
    { deviceId:'SEN_01', deviceType:'ride_sensor', zone:'Splash Zone', area:'Pirate Cove', timestamp:now, metric:'vibration', value:0.42, unit:'g', payload:{axis:'z'} },
  ]) === 1);
  check('insertIotAnomalyBatch', await db.insertIotAnomalyBatch([
    { id:'AN1', deviceId:'SEN_01', area:'Pirate Cove', timestamp:now, anomalyType:'vibration_spike', severity:'HIGH', metric:'vibration', observed:3.9, expected:0.4, sigma:3.6, details:{} },
  ]) === 1);
  check('insertCameraAnalyticsBatch', await db.insertCameraAnalyticsBatch([
    { id:'CA1', deviceId:'CAM_01', zone:'Thunder Mountain', area:'Dragon Heights', timestamp:now, peopleCount:84, dwellSeconds:300, queueLength:40, sentiment:'neutral', demographics:{adults:60} },
  ]) === 1);
  check('insertSecurityEventBatch', await db.insertSecurityEventBatch([
    { id:'SE1', zone:'Main Street', area:'Main Street Plaza', timestamp:now, eventType:'lost_child', severity:'HIGH', description:'reported', details:{} },
  ]) === 1);
  check('insertMaintenanceAlertBatch', await db.insertMaintenanceAlertBatch([
    { id:'MA1', deviceId:'SEN_01', attraction:'Pirates of the Cove', area:'Pirate Cove', timestamp:now, alertType:'bearing_wear', severity:'MEDIUM', predictedFailure:new Date(Date.now()+864e5), confidence:0.82, details:{} },
  ]) === 1);
  await db.insertMaintenanceAlertBatch([
    { id:'MA2', deviceId:'CAM_01', area:'Dragon Heights', timestamp:now, alertType:'lens_fog', severity:'LOW', predictedFailure:new Date(Date.now()-3*864e5), confidence:0.7, details:{} },
    { id:'MA3', deviceId:'CAM_01', area:'Dragon Heights', timestamp:now, alertType:'lens_fog', severity:'LOW', predictedFailure:new Date(Date.now()-3600e3), confidence:0.7, details:{} },
  ]);
  check('repairFailedEquipment resolves only items a day past predicted failure', await db.repairFailedEquipment(new Date()) === 1);
  const repaired = await db.one("SELECT resolved_at, predicted_fail, details FROM maintenance_alerts WHERE id='MA2'");
  check('repair time is predicted failure + 1 day', repaired.resolved_at.getTime() - repaired.predicted_fail.getTime() === 864e5
    && repaired.details.resolvedBy === 'maintenance-crew');
  check('repairFailedEquipment is idempotent', await db.repairFailedEquipment(new Date()) === 0);
  check('resolveMaintenanceAlerts closes open alerts on the target', await db.resolveMaintenanceAlerts('Pirates of the Cove', { at: new Date(), by: 'agent:engineering' }) === 1);
  check('resolveMaintenanceAlerts records who resolved it',
    (await db.one("SELECT details FROM maintenance_alerts WHERE id='MA1'")).details.resolvedBy === 'agent:engineering');
  check('resolveMaintenanceAlerts ignores the park-wide scope', await db.resolveMaintenanceAlerts('*', { at: new Date(), by: 'x' }) === 0);

  // --- cruise ---
  await db.upsertCruiseShips([{ shipId:'SHIP_1', shipName:'Ocean Dream', cruiseLine:'Carnival', tonnage:110000, passengers:3000, length:290, cabins:1500, crew:1100, attributes:{} }]);
  check('upsertCruiseShips', (await db.many('SELECT 1 FROM cruise_ships')).length === 1);
  check('insertCruiseOperationBatch', await db.insertCruiseOperationBatch([
    { id:'OP1', shipId:'SHIP_1', timestamp:now, status:'docked', occupancyPct:92.5, satisfaction:4.2, revenue:125000.00, fuelEfficiency:0.78, details:{} },
  ]) === 1);
  check('insertCruiseMovementBatch', await db.insertCruiseMovementBatch([
    { shipId:'SHIP_1', timestamp:now, latitude:25.77, longitude:-80.19, heading:180, speedKnots:0, destination:'Miami' },
  ]) === 1);
  check('insertCruiseIssueBatch', await db.insertCruiseIssueBatch([
    { id:'CI1', shipId:'SHIP_1', timestamp:now, issueType:'medical', severity:'HIGH', description:'passenger illness', details:{} },
  ]) === 1);
  check('resolveCruiseIssue', (await db.resolveCruiseIssue('CI1','operator')).rowCount === 1);
  check('resolveCruiseIssue is idempotent', (await db.resolveCruiseIssue('CI1','operator')).rowCount === 0);
  check('insertCruisePassengerBatch', await db.insertCruisePassengerBatch([
    { id:'PX1', shipId:'SHIP_1', userId:'USR_1', embarkedAt:now, cabinClass:'balcony', partySize:2, visitedPark:true, details:{} },
  ]) === 1);

  // --- analytics cache: the composite-PK bug fix ---
  await db.cacheAnalytics('revenue','today',{ total: 100 });
  await db.cacheAnalytics('revenue','week',{ total: 700 });
  const ct = await db.getCachedAnalytics('revenue','today');
  const cw = await db.getCachedAnalytics('revenue','week');
  check('analytics_cache composite PK keeps periods distinct', ct.data.total === 100 && cw.data.total === 700, `${JSON.stringify(ct?.data)} / ${JSON.stringify(cw?.data)}`);
  check('getCachedAnalytics honours maxAge', await db.getCachedAnalytics('revenue','today',0) === null);

  // --- settings ---
  await db.saveUserSettings('default', { ui:{ theme:'dark' } });
  check('loadUserSettings', (await db.loadUserSettings('default')).ui.theme === 'dark');
  check('deleteUserSettings', (await db.deleteUserSettings('default')).rowCount === 1);

  // --- housekeeping ---
  const cleanup = await db.cleanupOldData(30);
  check('cleanupOldData runs (never ran in original)', typeof cleanup.total === 'number' && 'movements' in cleanup.perTable, JSON.stringify(cleanup));
  const counts = await db.tableCounts();
  const ownTables = Object.keys(counts).filter((k) => !k.startsWith('change_feed_'));
  check('tableCounts covers all 29 tables', ownTables.length === 29, `got ${ownTables.length}`);

  // --- generation runs ---
  await db.startGenerationRun({ runId:'RUN1', seed:12345, backfillDays:365, targetUsers:2000 });
  await db.completeGenerationRun('RUN1', counts);
  const run = await db.getLastGenerationRun();
  check('generation run bookkeeping', run && run.runId === 'RUN1' && run.status === 'completed' && run.seed === 12345, JSON.stringify(run && run.status));

  // --- transactions ---
  let rolledBack = false;
  try {
    await db.tx(async (c) => {
      await c.query("INSERT INTO users (user_id, personal_info, visitor_profile) VALUES ('TXUSER','{}','{}')");
      throw new Error('boom');
    });
  } catch { rolledBack = true; }
  check('tx rolls back on throw', rolledBack && (await db.getUser('TXUSER')) === null);

  // --- cascade ---
  await db.run("DELETE FROM users WHERE user_id = 'USR_1'");
  check('FK cascade removes dependent rows', (await db.many("SELECT 1 FROM movements WHERE user_id='USR_1'")).length === 0);

  await db.close();
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail === 0 ? 0 : 1);
})().catch(e => { console.error('\nFATAL:', e.message, '\n', e.stack); process.exit(1); });
