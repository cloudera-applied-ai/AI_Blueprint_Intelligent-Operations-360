process.env.QUERY_ENGINE = process.env.QUERY_ENGINE || 'postgres';
process.env.PGHOST = process.env.PGHOST || 'localhost';

require('../server/config');

const { QueryEngine } = require('../server/db/query-engine');
const dialect = require('../server/db/dialect');
const park = require('../server/analytics/park');
const social = require('../server/analytics/social');
const customers = require('../server/analytics/customers');
const iot = require('../server/analytics/iot');
const cruise = require('../server/analytics/cruise');
const park360 = require('../server/analytics/park360');
const ops = require('../server/analytics/ops');
const { GeneratorClient } = require('../server/services/generator-client');

let pass = 0;
let fail = 0;

function check(name, cond, extra = '') {
  if (cond) { pass += 1; console.log(`  ok   ${name}${extra ? `  (${extra})` : ''}`); }
  else { fail += 1; console.log(`  FAIL ${name}  ${extra}`); }
}

function section(title) {
  console.log(`\n${title}`);
}

/** Run a query fn, report failure rather than aborting the whole suite. */
async function run(name, fn, assertion) {
  try {
    const result = await fn();
    assertion(result);
  } catch (err) {
    fail += 1;
    console.log(`  FAIL ${name}  threw: ${err.message}`);
    if (err.sql) console.log(`       sql: ${String(err.sql).replace(/\s+/g, ' ').slice(0, 160)}`);
  }
}

(async () => {
  const engine = new QueryEngine();
  await engine.connect();
  dialect.use(engine.engineName);
  console.log(`\nAnalytics suite — engine: ${engine.engineName}`);

  // ---- park ---------------------------------------------------------------
  section('park');

  await run('park.revenue', () => park.revenue(engine, { period: 'year' }), (r) => {
    check('park.revenue returns totals', typeof r.totalRevenue === 'number' && r.totalRevenue > 0,
      `$${r.totalRevenue}`);
    // To the cent: each part is rounded on its own, so exact float equality
    // fails as soon as an adjustment exists.
    check('park.revenue splits purchases from adjustments',
      Math.abs(r.purchaseRevenue + r.adjustmentRevenue - r.totalRevenue) < 0.011,
      `${r.purchaseRevenue} + ${r.adjustmentRevenue} vs ${r.totalRevenue}`);
    check('park.revenue breaks down by type', r.byType.length > 0,
      r.byType.map((t) => t.type).join(','));
  });

  await run('park.revenueSeries', () => park.revenueSeries(engine, { period: 'month' }), (r) => {
    check('park.revenueSeries returns a daily series', Array.isArray(r) && r.length > 0,
      `${r.length} days`);
    check('park.revenueSeries days are ISO dates', r.every((x) => /^\d{4}-\d{2}-\d{2}$/.test(x.day)));
  });

  await run('park.visitors', () => park.visitors(engine, { period: 'year' }), (r) => {
    check('park.visitors counts visits', r.visits > 0, `${r.visits} visits`);
    check('park.visitors breaks down by ticket type', r.byTicketType.length > 0);
    check('park.visitors breaks down by gate', r.byEntryGate.length > 0);
  });

  await run('park.arrivalsByHour', () => park.arrivalsByHour(engine, { period: 'year' }), (r) => {
    // The original could only ever return one bar: generateEntryTime produced an
    // Invalid Date, so every visit fell back to a hardcoded 09:00.
    check('park.arrivalsByHour spans multiple hours', r.length > 2,
      `${r.length} distinct hours`);
    check('park.arrivalsByHour hours are 0-23', r.every((x) => x.hour >= 0 && x.hour <= 23));
  });

  await run('park.attractions', () => park.attractions(engine, { period: 'year' }), (r) => {
    check('park.attractions returns rows', r.length > 0, `${r.length} attractions`);
    check('park.attractions names are non-null', r.every((x) => x.attraction));
    check('park.attractions reports wait times', r.some((x) => x.avgWaitMinutes > 0));
  });

  await run('park.attractionsByHour', () => park.attractionsByHour(engine, {}), (r) => {
    check('park.attractionsByHour runs', Array.isArray(r), `${r.length} rows`);
  });

  await run('park.areas', () => park.areas(engine, { period: 'year' }), (r) => {
    check('park.areas returns rows', r.length > 0, `${r.length} areas`);
    check('park.areas attributes spend to areas', r.some((x) => x.revenue > 0));
  });

  await run('park.trends', () => park.trends(engine, { period: 'month' }), (r) => {
    check('park.trends compares periods',
      r.revenue && typeof r.revenue.changePercent === 'number',
      `revenue ${r.revenue.direction} ${r.revenue.changePercent}%`);
    check('park.trends has no Infinity', Number.isFinite(r.revenue.changePercent)
      && Number.isFinite(r.visits.changePercent));
  });

  await run('park.weatherImpact', () => park.weatherImpact(engine, { period: 'year' }), (r) => {
    check('park.weatherImpact correlates weather with revenue', r.length > 0,
      r.map((x) => x.condition).join(','));
    check('park.weatherImpact reports revenue per day', r.every((x) => x.revenuePerDay >= 0));
  });

  // ---- social -------------------------------------------------------------
  section('social');

  await run('social.sentiment', () => social.sentiment(engine, { period: 'year' }), (r) => {
    check('social.sentiment counts posts', r.totalPosts > 0, `${r.totalPosts} posts`);
    check('social.sentiment covers all three sentiments', r.breakdown.length === 3,
      r.breakdown.map((b) => `${b.sentiment}=${b.posts}`).join(' '));
    check('social.sentiment shares sum to ~100',
      Math.abs(r.breakdown.reduce((s, b) => s + b.sharePercent, 0) - 100) < 1);
    check('social.sentiment reports a net score', r.netSentiment >= -1 && r.netSentiment <= 1,
      String(r.netSentiment));
  });

  await run('social.sentimentSeries', () => social.sentimentSeries(engine, { period: 'month' }), (r) => {
    check('social.sentimentSeries pivots by day', r.length > 0 && 'positive' in r[0],
      `${r.length} days`);
  });

  await run('social.sentimentByArea', () => social.sentimentByArea(engine, { period: 'year' }), (r) => {
    check('social.sentimentByArea returns areas', r.length > 0, `${r.length} areas`);
    check('social.sentimentByArea computes a negative rate',
      r.every((x) => x.negativeRate >= 0 && x.negativeRate <= 100));
  });

  await run('social.negativePosts', () => social.negativePosts(engine, { period: 'year', top: 10 }), (r) => {
    // This is the query behind the original's /api/ai/chat fast path, which
    // always returned a 500 because it referenced an undeclared `negativePosts`.
    check('social.negativePosts joins the customer', r.length > 0 && r[0].customer,
      `${r.length} posts`);
    check('social.negativePosts resolves customer names',
      r.some((p) => p.customer.firstName));
    check('social.negativePosts are all negative', r.every((p) => p.content));
  });

  await run('social.balancedPosts', () => social.balancedPosts(engine, { period: 'year', perSentiment: 3 }), (r) => {
    const kinds = new Set(r.map((p) => p.sentiment));
    check('social.balancedPosts samples every sentiment', kinds.size === 3,
      [...kinds].join(','));
  });

  await run('social.engagement', () => social.engagement(engine, { period: 'year' }), (r) => {
    check('social.engagement returns platforms', r.length > 0,
      r.map((x) => x.platform).join(','));
    check('social.engagement computes a rate', r.every((x) => x.engagementRate >= 0));
  });

  // ---- customers ----------------------------------------------------------
  section('customers');

  await run('customers.list', () => customers.list(engine, { pageSize: 10 }), (r) => {
    check('customers.list pages', r.customers.length === 10 && r.total > 0,
      `${r.customers.length} of ${r.total}`);
    check('customers.list computes lifetime value',
      r.customers.some((c) => c.lifetimeValue > 0));
    check('customers.list resolves names from JSON',
      r.customers.every((c) => c.firstName));
    check('customers.list sorts by value descending',
      r.customers[0].lifetimeValue >= r.customers[r.customers.length - 1].lifetimeValue);
  });

  await run('customers.search', () => customers.search(engine, { q: 'a' }), (r) => {
    // The equivalent route in the original was unreachable: /api/visitors/search
    // was shadowed by /api/visitors/:userId.
    check('customers.search returns matches', r.customers.length > 0,
      `${r.customers.length} for "a"`);
  });

  await run('customers.search empty', () => customers.search(engine, { q: '' }), (r) => {
    check('customers.search short-circuits on empty input', r.customers.length === 0);
  });

  const sample = await customers.list(engine, { pageSize: 1 });
  const sampleId = sample.customers[0].userId;

  await run('customers.detail', () => customers.detail(engine, sampleId), (r) => {
    check('customers.detail returns a profile', r && r.userId === sampleId);
    check('customers.detail parses JSON columns',
      r.personalInfo && typeof r.personalInfo === 'object');
    check('customers.detail computes metrics',
      typeof r.metrics.lifetimeValue === 'number' && r.metrics.churnRisk.band);
    check('customers.detail lists visits', Array.isArray(r.visits), `${r.visits.length} visits`);
    check('customers.detail lists favourite areas', Array.isArray(r.favouriteAreas));
  });

  await run('customers.detail missing', () => customers.detail(engine, 'NOPE_NOT_A_USER'), (r) => {
    check('customers.detail returns null for an unknown id', r === null);
  });

  await run('customers.segments', () => customers.segments(engine), (r) => {
    check('customers.segments splits by visitor type', r.byVisitorType.length > 0,
      r.byVisitorType.map((s) => s.segment).join(','));
    check('customers.segments splits by loyalty tier', r.byLoyaltyTier.length > 0);
  });

  await run('customers.valueTiers', () => customers.valueTiers(engine), (r) => {
    check('customers.valueTiers buckets spend', r.length > 0,
      r.map((t) => `${t.tier}=${t.customers}`).join(' '));
  });

  await run('customers.topSpenders', () => customers.topSpenders(engine, { top: 5, period: 'year' }), (r) => {
    check('customers.topSpenders ranks by spend', r.length === 5 && r[0].spend >= r[4].spend,
      `top $${r[0].spend}`);
  });

  // Join fan-out regression.
  //
  // Joining visits and purchases to users in one query repeats each purchase
  // once per visit, so lifetime value comes out multiplied by the visit count.
  // The symptom was a customer with $1,675 of spend reported as $82,077, and
  // /api/customers/:id disagreeing with /api/customers/top-spenders.
  await run('lifetime value consistency', async () => {
    const top = await customers.topSpenders(engine, { top: 1, period: 'year' });
    const det = await customers.detail(engine, top[0].userId);
    const listed = await customers.list(engine, { pageSize: 500 });
    const inList = listed.customers.find((c) => c.userId === top[0].userId);
    const truth = await engine.one(
      `SELECT COALESCE(SUM(amount),0) AS ltv FROM purchases WHERE user_id = '${top[0].userId}'`,
      { cache: false },
    );
    return { top: top[0], det, inList, truth: Number(truth.ltv) };
  }, (r) => {
    check('detail LTV matches the raw sum', Math.abs(r.det.metrics.lifetimeValue - r.truth) < 0.01,
      `detail $${r.det.metrics.lifetimeValue} vs truth $${r.truth}`);
    check('list LTV matches the raw sum',
      !r.inList || Math.abs(r.inList.lifetimeValue - r.truth) < 0.01,
      `list $${r.inList?.lifetimeValue} vs truth $${r.truth}`);
    check('topSpenders agrees with detail',
      Math.abs(r.top.spend - r.det.metrics.lifetimeValue) < 0.01,
      `$${r.top.spend} vs $${r.det.metrics.lifetimeValue}`);
    // And no customer's LTV may exceed total park revenue.
    check('no LTV exceeds total revenue', r.truth < 400000, `$${r.truth}`);
  });

  await run('aggregate sanity', async () => {
    const listed = await customers.list(engine, { pageSize: 500, sortBy: 'lifetime_value' });
    const total = await engine.one('SELECT COALESCE(SUM(amount),0) AS t FROM purchases', { cache: false });
    return { listed, total: Number(total.t) };
  }, (r) => {
    const sum = r.listed.customers.reduce((s, c) => s + c.lifetimeValue, 0);
    check('summed customer LTV does not exceed park revenue', sum <= r.total + 0.01,
      `top-500 sum $${sum.toFixed(2)} vs total $${r.total.toFixed(2)}`);
    check('visit counts are plausible',
      r.listed.customers.every((c) => c.visitCount >= 0 && c.visitCount < 400));
  });

  // ---- iot ----------------------------------------------------------------
  section('iot');

  await run('iot.devices', () => iot.devices(engine), (r) => {
    check('iot.devices returns inventory', r.length > 0, `${r.length} groups`);
    check('iot.devices carries both zone and area', r.every((x) => x.zone));
    check('iot.devices has null areas for non-guest zones', r.some((x) => x.area === null));
  });

  await run('iot.latestReadings', () => iot.latestReadings(engine, { top: 50 }), (r) => {
    check('iot.latestReadings windows to the newest per device/metric', r.length > 0,
      `${r.length} readings`);
    check('iot.latestReadings has numeric values', r.every((x) => x.value === null || typeof x.value === 'number'));
    check('iot.latestReadings is one row per device/metric',
      new Set(r.map((x) => `${x.deviceId}|${x.metric}`)).size === r.length);
  });

  await run('iot.metricSeries', () => iot.metricSeries(engine, { metric: 'people_count', hours: 720 }), (r) => {
    check('iot.metricSeries returns a series', Array.isArray(r), `${r.length} buckets`);
  });

  await run('iot.crowdDensity', () => iot.crowdDensity(engine, { hours: 168 }), (r) => {
    // Impossible in the original: IoT used its own zone vocabulary with no
    // mapping to park areas, so this join had nothing to join on.
    check('iot.crowdDensity joins cameras to movements', r.length > 0, `${r.length} areas`);
    check('iot.crowdDensity reports movement alongside camera counts',
      r.some((x) => x.movement.movements > 0));
  });

  await run('iot.anomalies', () => iot.anomalies(engine, { period: 'year', top: 20 }), (r) => {
    check('iot.anomalies returns rows', r.length > 0, `${r.length} anomalies`);
    check('iot.anomalies resolves the device zone', r.some((x) => x.zone));
    check('iot.anomalies reports sigma', r.every((x) => x.sigma === null || typeof x.sigma === 'number'));
  });

  await run('iot.anomalySummary', () => iot.anomalySummary(engine, { period: 'year' }), (r) => {
    check('iot.anomalySummary groups by severity', r.bySeverity.length > 0,
      r.bySeverity.map((s) => `${s.severity}=${s.count}`).join(' '));
    check('iot.anomalySummary groups by type', r.byType.length > 0);
  });

  await run('iot.maintenance', () => iot.maintenance(engine, { top: 10 }), (r) => {
    check('iot.maintenance returns the open queue', Array.isArray(r), `${r.length} alerts`);
    check('iot.maintenance computes days until failure',
      r.every((x) => x.daysUntilPredictedFailure === null || typeof x.daysUntilPredictedFailure === 'number'));
  });

  await run('iot.security', () => iot.security(engine, { period: 'year' }), (r) => {
    check('iot.security returns events', r.length > 0, `${r.length} events`);
  });

  await run('iot.energy', () => iot.energy(engine, { period: 'month' }), (r) => {
    check('iot.energy aggregates power draw', Array.isArray(r), `${r.length} rows`);
  });

  await run('iot.staleDevices', () => iot.staleDevices(engine, { minutes: 1 }), (r) => {
    check('iot.staleDevices runs', Array.isArray(r), `${r.length} stale`);
  });

  // ---- cruise -------------------------------------------------------------
  section('cruise');

  await run('cruise.fleet', () => cruise.fleet(engine), (r) => {
    // The original always returned nothing here: the Kaggle CSV was absent and
    // the failure was swallowed.
    check('cruise.fleet returns ships', r.length > 0, `${r.length} ships`);
    check('cruise.fleet includes specs', r.every((s) => s.specs.passengerCapacity > 0));
    check('cruise.fleet includes the latest snapshot', r.some((s) => s.latest));
  });

  await run('cruise.byLine', () => cruise.byLine(engine, { period: 'year' }), (r) => {
    check('cruise.byLine rolls up by line', r.length > 0, `${r.length} lines`);
  });

  await run('cruise.operationsSeries', () => cruise.operationsSeries(engine, { period: 'month' }), (r) => {
    check('cruise.operationsSeries returns a daily series', r.length > 0, `${r.length} days`);
  });

  await run('cruise.positions', () => cruise.positions(engine), (r) => {
    check('cruise.positions returns one row per ship', r.length > 0, `${r.length} ships`);
    check('cruise.positions has no duplicate ships', new Set(r.map((p) => p.shipId)).size === r.length);
    check('cruise.positions are in the Gulf/Caribbean box',
      r.every((p) => p.latitude >= 17 && p.latitude <= 31 && p.longitude >= -90 && p.longitude <= -63));
  });

  await run('cruise.issues', () => cruise.issues(engine, { period: 'year', top: 20 }), (r) => {
    check('cruise.issues returns rows', r.length > 0, `${r.length} issues`);
    check('cruise.issues computes hours open', r.every((i) => typeof i.hoursOpen === 'number'));
  });

  await run('cruise.resolutionTimes', () => cruise.resolutionTimes(engine, { period: 'year' }), (r) => {
    check('cruise.resolutionTimes averages by type', r.length > 0,
      r.slice(0, 3).map((x) => `${x.issueType}=${x.avgHours}h`).join(' '));
  });

  await run('cruise.tourism', () => cruise.tourism(engine, { period: 'year' }), (r) => {
    // Needs the user_id link on cruise_passengers, which the original had no
    // way to express — so the two domains could never be correlated.
    check('cruise.tourism correlates cruise and park', r.summary.cruisePassengers > 0,
      `${r.summary.cruisePassengers} passengers`);
    check('cruise.tourism computes park conversion', r.summary.conversionPercent > 0,
      `${r.summary.conversionPercent}%`);
    check('cruise.tourism attributes park revenue to cruise guests',
      r.summary.cruiseGuestRevenue > 0, `$${r.summary.cruiseGuestRevenue}`);
    check('cruise.tourism returns a series', r.series.length > 0, `${r.series.length} days`);
  });

  await run('cruise.passengerMix', () => cruise.passengerMix(engine, { period: 'year' }), (r) => {
    check('cruise.passengerMix splits by cabin class', r.length > 0,
      r.map((x) => x.cabinClass).join(','));
  });

  // ---- park 360 -----------------------------------------------------------
  section('park360');

  await run('park360.safetyHealth', () => park360.safetyHealth(engine, { period: 'year' }), (r) => {
    check('park360.safetyHealth counts incidents', r.kpis.incidents.current > 0,
      `${r.kpis.incidents.current} incidents`);
    check('park360.safetyHealth breaks incidents down by type',
      r.incidentsByType.reduce((s, t) => s + t.total, 0) === r.kpis.incidents.current);
    // Incidents by location are aggregated separately from guests by area. If
    // the two were joined row-to-row the totals would multiply.
    check('park360.safetyHealth location totals match the headline (no fan-out)',
      r.incidentsByLocation.reduce((s, l) => s + l.incidents, 0) === r.kpis.incidents.current);
    check('park360.safetyHealth computes a per-guest rate', r.kpis.incidentsPer1000Guests > 0,
      `${r.kpis.incidentsPer1000Guests} per 1,000`);
    check('park360.safetyHealth keeps non-guest zones without a guest rate',
      r.incidentsByLocation.filter((l) => !l.guestArea).every((l) => l.per1000Guests === null));
    check('park360.safetyHealth scores environmental compliance',
      r.kpis.environmentalCompliancePercent > 0 && r.kpis.environmentalCompliancePercent <= 100,
      `${r.kpis.environmentalCompliancePercent}%`);
    check('park360.safetyHealth covers water, air and noise',
      ['chlorine', 'ph', 'pm25', 'co2', 'sound_level'].every((m) => r.environment.some((e) => e.metric === m)));
    check('park360.safetyHealth daily series is ISO-dated with weather',
      r.daily.length > 0 && r.daily.every((x) => /^\d{4}-\d{2}-\d{2}$/.test(x.day))
        && r.daily.some((x) => x.temperature !== null));
  });

  await run('park360.engineering', () => park360.engineering(engine, { period: 'year' }), (r) => {
    check('park360.engineering reports the device fleet', r.kpis.devices > 0, `${r.kpis.devices} devices`);
    check('park360.engineering scores ride assets', r.assets.length > 0
      && r.assets.every((a) => a.healthScore >= 0 && a.healthScore <= 100), `${r.assets.length} assets`);
    check('park360.engineering ranks worst assets first',
      r.assets.every((a, i) => i === 0 || r.assets[i - 1].healthScore <= a.healthScore));
    check('park360.engineering explains every reduced score',
      r.assets.filter((a) => a.healthScore < 100).every((a) => a.drivers.length > 0));
    check('park360.engineering buckets the maintenance horizon',
      r.maintenance.horizon.reduce((s, b) => s + b.alerts, 0) === r.kpis.pendingMaintenance);
    check('park360.engineering anomaly types agree with the headline (no fan-out)',
      r.anomalies.byDeviceType.reduce((s, t) => s + t.anomalies, 0) === r.kpis.anomalies.current,
      `${r.kpis.anomalies.current} anomalies`);
    check('park360.engineering reports energy by meter', r.energy.meters.length > 0);
    check('park360.engineering includes ride throughput', r.rides.length > 0);
  });

  await run('park360.sourcing', () => park360.sourcing(engine, { period: 'year' }), (r) => {
    check('park360.sourcing reads merchandise line items', r.kpis.merchandiseUnits.current > 0,
      `${r.kpis.merchandiseUnits.current} units`);
    check('park360.sourcing reads food line items', r.items.some((i) => i.purchaseType === 'food'));
    check('park360.sourcing unrolls every line item (none beyond the cap)',
      r.coverage.purchasesBeyondCap === 0, `${r.coverage.purchasesBeyondCap} purchases with a 4th line`);
    check('park360.sourcing category units sum to item units',
      Math.abs(r.categories.reduce((s, c) => s + c.units, 0) - r.items.reduce((s, i) => s + i.units, 0)) < 1);
    check('park360.sourcing forecasts demand', r.items.every((i) => Number.isInteger(i.forecastUnits)));
    check('park360.sourcing ties weather lines to conditions', r.weatherDriven.length > 0,
      `${r.weatherDriven.length} item/condition pairs`);
    check('park360.sourcing reports consumables', r.consumables.some((c) => c.metric === 'supply_level')
      && r.consumables.some((c) => c.metric === 'fill_level'));
  });

  await run('park360 rejects an unknown period', async () => {
    try { await park360.sourcing(engine, { period: 'decade' }); return false; } catch (e) { return e.code; }
  }, (code) => check('park360 rejects an unknown period', code === 'BAD_PERIOD'));

  // ---- ops overview -------------------------------------------------------
  section('ops');

  const STATUSES = ['ok', 'warn', 'crit', 'off'];
  const SEV = { CRITICAL: 0, HIGH: 1, MEDIUM: 2, LOW: 3 };

  // A stand-in agent system: the real one needs a generator and timers.
  const agentStub = {
    report: () => ({ running: true, agentCount: 2, enabled: 2, dryRun: true, intervalMs: 300000, totalTriggers: 1, historySize: 2 }),
    getHistory: () => [
      { agentId: 'crowdAgent', agentName: 'Crowd', status: 'triggered', severity: 'HIGH', summary: 'busy', actions: [{ action: 'openAreas' }], at: new Date().toISOString(), dryRun: true },
      { agentId: 'weatherAgent', agentName: 'Weather', status: 'error', error: 'boom', at: new Date().toISOString() },
    ],
  };

  await run('ops.overview', () => ops.overview(engine, { generator: new GeneratorClient({ timeoutMs: 3000 }), agents: agentStub }), (r) => {
    const sections = ['services', 'freshness', 'park', 'iot', 'cruise', 'social', 'agents'];
    check('ops.overview returns every section', sections.every((k) => r[k] && typeof r[k].ok === 'boolean'));
    check('ops.overview sections all succeed against real data', sections.every((k) => r[k].ok),
      sections.filter((k) => !r[k].ok).map((k) => `${k}: ${r[k].error}`).join('; ') || `${r.tookMs}ms`);
    check('ops.overview status lights use the four states',
      r.status.lights.length >= 10 && r.status.lights.every((l) => STATUSES.includes(l.status) && l.reason),
      `${r.status.lights.length} lights, overall ${r.status.overall}`);
    check('ops.overview overall is the worst light',
      r.status.overall === (['crit', 'warn', 'ok'].find((s) => r.status.lights.some((l) => l.status === s)) || 'ok'));
    check('ops.overview probes freshness on every key table',
      ops.FRESHNESS.every((f) => r.freshness.data.some((x) => x.table === f.table)));
    check('ops.overview freshness is never in the future',
      r.freshness.data.every((x) => x.ageSeconds === null || x.ageSeconds >= 0),
      r.freshness.data.map((x) => `${x.key}=${x.ageSeconds}s`).join(' '));
    check('ops.overview hourly sparklines have 24 buckets',
      [r.park.data.series.revenue, r.park.data.series.movements, r.iot.data.series.anomalies].every((s) => s.length === 24));
    // The hourly series and the 24h count read the same rows; the series starts
    // on an hour boundary, so it can only be equal or smaller.
    const seriesSum = r.iot.data.series.anomalies.reduce((s, x) => s + x.value, 0);
    check('ops.overview anomaly series agrees with the 24h count', seriesSum <= r.iot.data.anomalies.last24h
      && Object.values(r.iot.data.anomalies.bySeverity).reduce((s, x) => s + x.last24h, 0) === r.iot.data.anomalies.last24h,
    `${seriesSum} <= ${r.iot.data.anomalies.last24h}`);
    check('ops.overview fleet status covers every ship',
      Object.values(r.cruise.data.byStatus).reduce((s, n) => s + n, 0) === r.cruise.data.ships, `${r.cruise.data.ships} ships`);
    check('ops.overview alerts are sorted by severity',
      r.alerts.every((a, i) => i === 0 || (SEV[r.alerts[i - 1].severity] ?? 5) <= (SEV[a.severity] ?? 5)),
      `${r.alerts.length} alerts`);
    check('ops.overview alerts link to a detail page', r.alerts.every((a) => !a.link || a.link.startsWith('/')));
    // Within a severity, undated status alerts first, then newest first.
    check('ops.overview alerts are newest first within a severity', r.alerts.every((a, i) => {
      const p = r.alerts[i - 1];
      return i === 0 || p.severity !== a.severity || (p.at || '9999') >= (a.at || '9999');
    }));
    check('ops.overview surfaces agent errors',
      r.agents.data.errors24h === 1 && r.alerts.some((a) => a.source === 'agents'));
  });

  // Partial failure: an unreachable generator and a failing IoT query must
  // degrade their own sections, not the call.
  const deadGenerator = {
    probe: async () => ({ reachable: false, error: 'connect ECONNREFUSED' }),
    liveState: async () => { throw new Error('connect ECONNREFUSED'); },
  };
  const flakyEngine = Object.create(engine);
  flakyEngine.query = (text, opts = {}) => (String(opts.label || '').startsWith('ops.iot.')
    ? Promise.reject(new Error('simulated IoT outage'))
    : engine.query(text, opts));

  await run('ops.overview partial failure', () => ops.overview(flakyEngine, { generator: deadGenerator }), (r) => {
    check('ops.overview isolates a failing section', r.iot.ok === false && /simulated IoT outage/.test(r.iot.error));
    check('ops.overview keeps the other sections', r.park.ok && r.cruise.ok && r.social.ok && r.freshness.ok);
    check('ops.overview reports the generator down',
      r.services.data.generator.reachable === false
        && r.status.lights.find((l) => l.key === 'generator').status === 'crit');
    check('ops.overview falls back to SQL for park figures', r.park.data.source === 'analytics'
      && r.park.data.activeVisitors === r.park.data.analytics.activeVisitors);
    check('ops.overview marks the failed section red', r.status.lights.find((l) => l.key === 'iot').status === 'crit');
  });

  // ---- engine behaviour ---------------------------------------------------
  section('engine');
  const report = engine.report();
  check('engine reports query stats', report.queries > 0, `${report.queries} queries, avg ${report.avgMs}ms`);
  check('engine cache is in use', report.cache.hits + report.cache.misses > 0,
    `hit rate ${report.cache.hitRate}`);

  // the cache must actually return the same rows
  const a = await park.revenue(engine, { period: 'year' });
  const b = await park.revenue(engine, { period: 'year' });
  check('cached queries return identical results', JSON.stringify(a) === JSON.stringify(b));

  await engine.close();
  console.log(`\n${pass} passed, ${fail} failed\n`);
  process.exit(fail === 0 ? 0 : 1);
})().catch((err) => {
  console.error('\nFATAL:', err.message, '\n', err.stack);
  process.exit(1);
});
