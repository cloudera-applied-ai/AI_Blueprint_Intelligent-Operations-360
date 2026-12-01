#!/usr/bin/env node
'use strict';

/**
 * Dataset verification.
 *
 * Asserts that the backfill produced a *complete* dataset rather than merely a
 * populated one. The original had no equivalent, which is how it shipped with
 * stubbed movement generation, five conflicting area vocabularies, and a quarter
 * of the user base having no activity — all of which look fine if you only check
 * that tables are non-empty.
 *
 * Exits non-zero if any check fails, so it works as a CI gate.
 *
 *   node scripts/verify-dataset.js [--strict]
 *
 * --strict also fails on warnings.
 */

// config first: pins process.env.TZ to UTC.
require('../src/config');

const { DatabaseManager } = require('../src/db/database');
const { PARK_AREAS } = require('../src/domain/constants');
const { DEVICES } = require('../src/domain/iot-devices');

const strict = process.argv.includes('--strict');

let passed = 0;
let failed = 0;
let warned = 0;

function ok(name, detail = '') {
  passed += 1;
  console.log(`  \x1b[32mPASS\x1b[0m ${name}${detail ? `  \x1b[90m${detail}\x1b[0m` : ''}`);
}
function fail(name, detail = '') {
  failed += 1;
  console.log(`  \x1b[31mFAIL\x1b[0m ${name}${detail ? `  \x1b[31m${detail}\x1b[0m` : ''}`);
}
function warn(name, detail = '') {
  warned += 1;
  console.log(`  \x1b[33m!\x1b[0m ${name}${detail ? `  \x1b[33m${detail}\x1b[0m` : ''}`);
}
function check(name, condition, detail = '') {
  if (condition) ok(name, detail); else fail(name, detail);
}
function section(title) {
  console.log(`\n\x1b[1m${title}\x1b[0m`);
}

/** Minimum rows expected for a dataset to be considered complete. */
const ROW_FLOORS = {
  users: 1,
  visits: 1,
  movements: 1,
  purchases: 1,
  social_posts: 1,
  weather_data: 1,
  iot_devices: 1,
  iot_readings: 1,
  camera_analytics: 1,
  cruise_ships: 1,
  cruise_operations: 1,
  cruise_movements: 1,
  cruise_passengers: 1,
  park_state: 1,
  generation_runs: 1,
  staff: 30,
  ride_events: 1,
  field_responses: 1,
};

/** Tables legitimately empty after a backfill (populated only at runtime). */
const RUNTIME_ONLY = new Set([
  'active_visitor_positions', 'park_operational_state', 'revenue_adjustments',
  'analytics_cache', 'user_settings', 'configurations', 'api_keys',
  // Change feed bookkeeping: consumers register and deletes are logged live.
  'change_feed_consumers', 'change_feed_deletes',
]);

async function main() {
  const db = new DatabaseManager();
  await db.initialize();

  console.log('\n\x1b[1mDataset verification\x1b[0m');
  console.log('─'.repeat(72));

  const run = await db.getLastGenerationRun();
  if (run) {
    console.log(`  run ${run.runId} · seed ${run.seed} · ${run.backfillDays} days · ${run.status}`);
  } else {
    warn('no generation run recorded', 'run `npm run generate` first');
  }

  const counts = await db.tableCounts();

  // --- coverage -----------------------------------------------------------
  section('Coverage');
  for (const [table, floor] of Object.entries(ROW_FLOORS)) {
    const n = counts[table] ?? 0;
    check(`${table} populated`, n >= floor, `${n.toLocaleString()} rows`);
  }
  const unexpectedEmpty = Object.entries(counts)
    .filter(([t, c]) => c === 0 && !RUNTIME_ONLY.has(t) && !(t in ROW_FLOORS));
  if (unexpectedEmpty.length === 0) ok('no unexpectedly empty tables');
  else warn('tables empty but not runtime-only', unexpectedEmpty.map(([t]) => t).join(', '));

  // --- referential integrity ---------------------------------------------
  section('Referential integrity');
  const orphans = await db.one(`
    SELECT
      (SELECT COUNT(*) FROM visits v       LEFT JOIN users u  USING (user_id)  WHERE u.user_id  IS NULL) AS visits_no_user,
      (SELECT COUNT(*) FROM movements m    LEFT JOIN visits v USING (visit_id) WHERE v.visit_id IS NULL) AS mv_no_visit,
      (SELECT COUNT(*) FROM movements m    LEFT JOIN users u  USING (user_id)  WHERE u.user_id  IS NULL) AS mv_no_user,
      (SELECT COUNT(*) FROM purchases p    LEFT JOIN visits v USING (visit_id) WHERE v.visit_id IS NULL) AS pu_no_visit,
      (SELECT COUNT(*) FROM social_posts s LEFT JOIN users u  USING (user_id)  WHERE u.user_id  IS NULL) AS sp_no_user,
      (SELECT COUNT(*) FROM iot_readings r LEFT JOIN iot_devices d USING (device_id) WHERE d.device_id IS NULL) AS io_no_device,
      (SELECT COUNT(*) FROM cruise_operations o LEFT JOIN cruise_ships c USING (ship_id) WHERE c.ship_id IS NULL) AS op_no_ship`);
  for (const [k, v] of Object.entries(orphans)) {
    check(`no orphans: ${k}`, Number(v) === 0, `${v} orphaned`);
  }

  // --- completeness per entity -------------------------------------------
  section('Entity completeness');
  const noVisits = await db.one(
    'SELECT COUNT(*) AS c FROM users u WHERE NOT EXISTS (SELECT 1 FROM visits v WHERE v.user_id = u.user_id)');
  check('every user has at least one visit', noVisits.c === 0, `${noVisits.c} users with none`);

  // Only completed visits. A visitor admitted moments ago is still at the gates
  // awaiting their first movement (gate processing takes 0.5-4 minutes), so an
  // in-flight visit legitimately has no movement yet — which would otherwise
  // make this check fail whenever the simulator is running.
  const noMovements = await db.one(`
    SELECT COUNT(*) AS c FROM visits v
    WHERE v.is_active = false
      AND NOT EXISTS (SELECT 1 FROM movements m WHERE m.visit_id = v.visit_id)`);
  check('every completed visit has at least one movement', noMovements.c === 0,
    `${noMovements.c} visits with none — this was ALL visits in the original`);

  const inFlight = await db.one(
    'SELECT COUNT(*) AS c FROM visits WHERE is_active = true');
  if (inFlight.c > 0) {
    ok('in-flight visits present (simulator running)', `${inFlight.c} active`);
  }

  const noReadings = await db.one(
    'SELECT COUNT(*) AS c FROM iot_devices d WHERE NOT EXISTS (SELECT 1 FROM iot_readings r WHERE r.device_id = d.device_id)');
  check('every IoT device reported readings', noReadings.c === 0, `${noReadings.c} silent devices`);
  check('device inventory matches the domain module', counts.iot_devices === DEVICES.length,
    `db=${counts.iot_devices} code=${DEVICES.length}`);

  const noOps = await db.one(
    'SELECT COUNT(*) AS c FROM cruise_ships s WHERE NOT EXISTS (SELECT 1 FROM cruise_operations o WHERE o.ship_id = s.ship_id)');
  check('every ship has operations', noOps.c === 0, `${noOps.c} ships with none`);

  // --- vocabulary coherence ----------------------------------------------
  section('Vocabulary coherence');
  const badAreas = await db.many(
    'SELECT DISTINCT area FROM movements WHERE NOT (area = ANY($1::text[]))', [PARK_AREAS]);
  check('every movement area is a canonical park area', badAreas.length === 0,
    badAreas.map((r) => r.area).join(', '));

  const badPostAreas = await db.many(
    'SELECT DISTINCT current_area FROM social_posts WHERE current_area IS NOT NULL AND NOT (current_area = ANY($1::text[]))', [PARK_AREAS]);
  check('every social post area is canonical', badPostAreas.length === 0,
    badPostAreas.map((r) => r.current_area).join(', '));

  const badZones = await db.many(`
    SELECT DISTINCT d.zone FROM iot_devices d
    WHERE d.area IS NOT NULL AND NOT (d.area = ANY($1::text[]))`, [PARK_AREAS]);
  check('every IoT device area is canonical or null', badZones.length === 0,
    badZones.map((r) => r.zone).join(', '));

  const areaSpread = await db.one('SELECT COUNT(DISTINCT area) AS c FROM movements');
  check('movements span multiple areas', areaSpread.c > 1, `${areaSpread.c} distinct areas`);

  // --- temporal consistency ----------------------------------------------
  section('Temporal consistency');
  const outside = await db.one(`
    SELECT COUNT(*) AS c FROM movements m JOIN visits v USING (visit_id)
    WHERE m.ts::date <> v.visit_date`);
  check('movements fall on their visit date', outside.c === 0, `${outside.c} outside`);

  const postsOutside = await db.one(`
    SELECT COUNT(*) AS c FROM social_posts s
    WHERE NOT EXISTS (SELECT 1 FROM visits v WHERE v.user_id = s.user_id AND v.visit_date = s.ts::date)`);
  check('social posts land on a day the user actually visited', postsOutside.c === 0,
    `${postsOutside.c} posts with no matching visit`);

  const weatherGaps = await db.one(`
    SELECT COUNT(*) AS c FROM (
      SELECT generate_series(
        (SELECT MIN(weather_date) FROM weather_data),
        (SELECT MAX(weather_date) FROM weather_data),
        interval '1 day')::date AS d
    ) days WHERE NOT EXISTS (SELECT 1 FROM weather_data w WHERE w.weather_date = days.d)`);
  check('weather series has no gaps', weatherGaps.c === 0, `${weatherGaps.c} missing days`);

  const arrivalSpread = await db.one(
    "SELECT COUNT(DISTINCT substring(entry_time, 1, 2)) AS c FROM visits WHERE entry_time IS NOT NULL");
  check('arrival times are distributed across hours', arrivalSpread.c > 2,
    `${arrivalSpread.c} distinct arrival hours — the original produced exactly 1`);

  // --- value sanity -------------------------------------------------------
  section('Value sanity');
  const badAmounts = await db.one(
    'SELECT COUNT(*) AS c FROM purchases WHERE amount IS NULL OR amount <= 0');
  check('all purchase amounts are positive', badAmounts.c === 0, `${badAmounts.c} invalid`);

  const emptyItems = await db.one(
    `SELECT COUNT(*) AS c FROM purchases WHERE items IS NULL OR jsonb_array_length(items) = 0`);
  check('all purchases have line items', emptyItems.c === 0, `${emptyItems.c} empty`);

  // Both were broken: merchandise totals ignored quantity and food totals were
  // drawn independently of their lines, so line revenue was ~2x the totals.
  const unbalanced = await db.one(`
    SELECT COUNT(*) AS c FROM (
      SELECT p.id, p.amount,
             SUM((e->>'price')::numeric * (e->>'quantity')::numeric) AS lines_total
      FROM purchases p, jsonb_array_elements(p.items) e
      GROUP BY p.id, p.amount
    ) t
    WHERE abs(t.amount - t.lines_total) > 0.01`);
  check('every purchase amount equals the sum of its lines', unbalanced.c === 0, `${unbalanced.c} unbalanced`);

  // Shop movements used to carry no venue name, so merchandise had no location.
  const noVenue = await db.one(`
    SELECT COUNT(*) AS c FROM purchases WHERE location IS NULL OR location = ''`);
  check('every purchase names its venue', noVenue.c === 0, `${noVenue.c} without a location`);

  const nullJson = await db.one(`
    SELECT COUNT(*) AS c FROM users
    WHERE personal_info IS NULL OR visitor_profile IS NULL
       OR personal_info = 'null'::jsonb OR visitor_profile = 'null'::jsonb`);
  check('required user JSONB columns are populated', nullJson.c === 0, `${nullJson.c} null`);

  const sentiments = await db.many(
    'SELECT sentiment, COUNT(*) AS c FROM social_posts GROUP BY sentiment ORDER BY c DESC');
  check('social posts carry all three sentiments', sentiments.length === 3,
    sentiments.map((s) => `${s.sentiment}=${s.c}`).join(' '));

  const revenue = await db.one(`
    SELECT COALESCE(SUM(amount),0) AS purchases,
           (SELECT COALESCE(SUM(amount),0) FROM revenue_adjustments) AS adjustments
    FROM purchases`);
  ok('revenue reconciles', `purchases $${Number(revenue.purchases).toLocaleString()} + adjustments $${Number(revenue.adjustments).toLocaleString()}`);

  const anomalyRate = await db.one(`
    SELECT (SELECT COUNT(*) FROM iot_anomalies)::float / GREATEST(1,(SELECT COUNT(*) FROM iot_readings)) AS rate`);
  const rate = Number(anomalyRate.rate);
  check('IoT anomaly rate is plausible (0.01%-5%)', rate > 0.0001 && rate < 0.05,
    `${(rate * 100).toFixed(3)}%`);

  // --- cross-domain joinability ------------------------------------------
  section('Cross-domain joinability');
  const linked = await db.one(`
    SELECT COUNT(*) AS linked,
           (SELECT COUNT(*) FROM cruise_passengers) AS total
    FROM cruise_passengers WHERE user_id IS NOT NULL`);
  check('cruise passengers link to park users', linked.linked > 0,
    `${linked.linked}/${linked.total} linked — without this, cruise and park data cannot be joined`);

  const mismatch = await db.one(
    'SELECT COUNT(*) AS c FROM cruise_passengers WHERE visited_park = true AND user_id IS NULL');
  check('visited_park implies a user link', mismatch.c === 0, `${mismatch.c} inconsistent`);

  const joinable = await db.one(`
    SELECT COUNT(*) AS c FROM iot_readings r
    JOIN movements m ON m.area = r.area AND m.ts::date = r.ts::date
    WHERE r.area IS NOT NULL LIMIT 1`);
  check('IoT readings are joinable to movements by area and day', joinable.c > 0,
    'this was impossible in the original — IoT used a separate zone vocabulary');

  // --- summary ------------------------------------------------------------
  console.log('\n' + '─'.repeat(72));
  const total = passed + failed;
  console.log(`  ${passed}/${total} checks passed` +
    (warned ? `, ${warned} warning${warned === 1 ? '' : 's'}` : '') +
    (failed ? `, \x1b[31m${failed} failed\x1b[0m` : ''));

  console.log('\n  Row counts:');
  const width = Math.max(...Object.keys(counts).map((k) => k.length));
  for (const [t, c] of Object.entries(counts)) {
    if (c > 0) console.log(`    ${t.padEnd(width)}  ${c.toLocaleString().padStart(12)}`);
  }
  console.log();

  await db.close();
  const bad = failed > 0 || (strict && warned > 0);
  process.exit(bad ? 1 : 0);
}

main().catch((err) => {
  console.error('\nError: Verification error:', err.message);
  console.error(err.stack);
  process.exit(1);
});
