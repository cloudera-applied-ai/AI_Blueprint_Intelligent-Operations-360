#!/usr/bin/env node
'use strict';

/**
 * Historical dataset backfill.
 *
 * Builds one complete, reproducible dataset covering every entity the
 * Application service consumes. This replaces two partial paths in the original:
 *
 *   * `npm run generate` (src/data-generator/index.js) wrote users with visit
 *     history and social posts to a JSON file — no movements, purchases, IoT,
 *     cruise or weather, and nothing in a database.
 *   * The live server regenerated users on every boot into an in-memory DuckDB
 *     and produced movements only for the current session.
 *
 * Usage:
 *   node scripts/backfill.js [--seed N] [--days N] [--users N]
 *                            [--iot-interval MINUTES] [--reset] [--skip-iot]
 *
 * The same --seed and --days against an empty database reproduce the dataset
 * exactly, including every id.
 */

// config must be required first — it pins process.env.TZ to UTC before any
// Date is constructed.
const config = require('../src/config');

const { subDays, startOfDay, format } = require('date-fns');
const rng = require('../src/lib/random');
const clock = require('../src/lib/clock');
const { DatabaseManager } = require('../src/db/database');
const { ThemeParkDataGenerator } = require('../src/generators/data-manager');
const { HistoryGenerator } = require('../src/generators/history-generator');
const { DEVICES } = require('../src/domain/iot-devices');
const { loadFleet } = require('../src/domain/cruise-fleet');
const { FieldOpsStore } = require('../src/db/field-ops-store');
const { FieldOps } = require('../src/simulation/field-ops');

const USER_CHUNK = 100;

function parseArgs(argv) {
  const out = {
    seed: config.simulation.seed,
    days: config.simulation.backfillDays,
    users: config.simulation.totalUsers,
    iotInterval: Number(process.env.IOT_BACKFILL_INTERVAL_MIN || 60),
    reset: false,
    skipIot: false,
    skipCruise: false,
  };
  for (let i = 2; i < argv.length; i += 1) {
    const a = argv[i];
    const next = () => argv[++i];
    if (a === '--seed') out.seed = Number(next());
    else if (a === '--days') out.days = Number(next());
    else if (a === '--users') out.users = Number(next());
    else if (a === '--iot-interval') out.iotInterval = Number(next());
    else if (a === '--reset') out.reset = true;
    else if (a === '--skip-iot') out.skipIot = true;
    else if (a === '--skip-cruise') out.skipCruise = true;
    else if (a === '--help' || a === '-h') { printUsage(); process.exit(0); }
    else { console.error(`Unknown argument: ${a}`); printUsage(); process.exit(2); }
  }
  return out;
}

function printUsage() {
  console.log(`
Usage: node scripts/backfill.js [options]

  --seed N            RNG seed; same seed reproduces the dataset  (default ${config.simulation.seed})
  --days N            days of history to generate                 (default ${config.simulation.backfillDays})
  --users N           size of the user pool                       (default ${config.simulation.totalUsers})
  --iot-interval MIN  IoT sampling interval in minutes            (default 60)
  --reset             TRUNCATE all data first
  --skip-iot          skip IoT generation (much faster)
  --skip-cruise       skip cruise generation
`);
}

const TRUNCATE_SQL = `TRUNCATE
  users, visits, movements, purchases, social_posts, weather_data,
  active_visitor_positions, park_operational_state, park_state,
  iot_devices, iot_readings, iot_anomalies, camera_analytics,
  security_events, maintenance_alerts, staff, field_responses, ride_events,
  cruise_ships, cruise_operations, cruise_movements, cruise_issues, cruise_passengers,
  analytics_cache, user_settings, revenue_adjustments, generation_runs CASCADE`;

function bar(label, done, total, extra = '') {
  const pct = total ? Math.floor((done / total) * 100) : 100;
  const width = 28;
  const filled = Math.round((pct / 100) * width);
  process.stdout.write(
    `\r  ${label.padEnd(16)} [${'█'.repeat(filled)}${'·'.repeat(width - filled)}] ${String(pct).padStart(3)}%  ${extra}`.padEnd(100),
  );
  if (done >= total) process.stdout.write('\n');
}

async function main() {
  const opts = parseArgs(process.argv);
  const started = Date.now();

  // Reference instant for the whole run. Pinning it is what makes the dataset
  // reproducible — without it every faker.date.* call and `new Date()` drifts.
  const referenceDate = startOfDay(new Date());
  clock.setReference(referenceDate);
  const appliedSeed = rng.seed(opts.seed);

  console.log('\nTheme Park dataset backfill');
  console.log('─'.repeat(72));
  console.log(`  seed             ${appliedSeed === null ? 'random (not reproducible)' : appliedSeed}`);
  console.log(`  reference date   ${format(referenceDate, 'yyyy-MM-dd')}`);
  console.log(`  history          ${opts.days} days`);
  console.log(`  user pool        ${opts.users}`);
  console.log(`  iot sampling     ${opts.skipIot ? 'skipped' : `every ${opts.iotInterval} min`}`);
  console.log('─'.repeat(72));

  const db = new DatabaseManager();
  await db.initialize();
  // The field-ops tables are created at start, not in db/init (see the module).
  const fieldStore = new FieldOpsStore(db);
  await fieldStore.ensure();

  if (opts.reset) {
    console.log('\nWarning: --reset: truncating all tables');
    await db.run(TRUNCATE_SQL);
  }

  const existing = await db.getUserCount();
  if (existing > 0 && !opts.reset) {
    console.error(`\nError: Database already holds ${existing} users. Re-run with --reset to rebuild.`);
    await db.close();
    process.exit(1);
  }

  const runId = `RUN_${format(referenceDate, 'yyyyMMdd')}_${appliedSeed ?? 'rand'}`;
  await db.startGenerationRun({
    runId, seed: appliedSeed ?? 0, backfillDays: opts.days, targetUsers: opts.users,
  });

  const dataGenerator = new ThemeParkDataGenerator();
  const history = new HistoryGenerator({ dataGenerator, config });

  // Day window, oldest first, so time-ordered inserts stay roughly sequential.
  const days = [];
  for (let i = opts.days; i >= 0; i -= 1) days.push(startOfDay(subDays(referenceDate, i)));
  // Guests, sensors and ships are generated for whole days, so today is left
  // to the live simulation; generating it here wrote rows timed later today,
  // ahead of the clock. Weather keeps today's row, which the simulator restores.
  const pastDays = days.filter((day) => day < referenceDate);

  const totals = {
    users: 0, visits: 0, movements: 0, purchases: 0, socialPosts: 0, weather: 0,
    iotDevices: 0, iotReadings: 0, iotAnomalies: 0, cameraAnalytics: 0,
    securityEvents: 0, maintenanceAlerts: 0, rideEvents: 0, fieldResponses: 0,
    cruiseShips: 0, cruiseOperations: 0, cruiseMovements: 0, cruiseIssues: 0, cruisePassengers: 0,
  };

  // --- 1. weather, one row per day ----------------------------------------
  console.log('\nPhase 1 — weather');
  const weatherSeries = history.generateWeatherSeries(days);
  totals.weather = await db.insertWeatherBatch(weatherSeries);
  const weatherByDate = new Map(weatherSeries.map((w) => [w.date, w]));
  bar('weather', 1, 1, `${totals.weather} days`);

  // --- 2. users, visits, movements, purchases, posts -----------------------
  //
  // Chunked so memory stays flat: 2,000 users with full visit timelines would be
  // ~1 GB resident if accumulated. Insert order respects the foreign keys
  // (users -> visits -> movements/purchases/posts).
  console.log('\nPhase 2 — users, visits, movements, purchases, social posts');
  // Which park users were present on a given date, for the cruise passenger link.
  const parkUsersByDate = new Map();

  for (let offset = 0; offset < opts.users; offset += USER_CHUNK) {
    const size = Math.min(USER_CHUNK, opts.users - offset);
    const users = [];
    const visitRows = [];
    const movementRows = [];
    const purchaseRows = [];
    const postRows = [];

    for (let i = 0; i < size; i += 1) {
      const user = dataGenerator.generateUser(offset + i + 1);
      user.isActive = false;
      users.push(user);

      // Visit dates are drawn from the requested window rather than taken from
      // user.visitHistory, which hardcodes 7-365 days back. Inheriting those
      // meant a short --days window produced almost no visits at all, since only
      // the few that happened to land inside it survived filtering.
      const visitCount = dataGenerator.getVisitCount(user.visitorProfile.type);
      const visitDates = rng.pickMany(pastDays, Math.min(visitCount, pastDays.length));

      for (const visitDate of visitDates) {
        const visit = dataGenerator.generateParkVisit(user, visitDate);

        // Clamp the window to operating hours so entryTime/exitTime/duration
        // agree with each other and every movement falls on the visit date.
        const window = history.normaliseVisitWindow(visit, visitDate);
        const row = {
          ...visit,
          userId: user.userId,
          isActive: false,
          entryTime: format(window.entry, 'HH:mm:ss'),
          exitTime: format(window.exit, 'HH:mm:ss'),
          duration: window.duration,
        };
        visitRows.push(row);

        if (!parkUsersByDate.has(visit.date)) parkUsersByDate.set(visit.date, []);
        parkUsersByDate.get(visit.date).push(user.userId);

        const weather = weatherByDate.get(visit.date) || visit.weather;
        const movements = history.generateVisitMovements(row, weather, visitDate);
        movementRows.push(...movements);
        purchaseRows.push(...history.generateVisitPurchases(row, movements, weather));
        postRows.push(...history.generateVisitSocialPosts(row, movements, weather, user));
      }
    }

    totals.users += await db.insertUserBatch(users);
    totals.visits += await db.insertVisitBatch(visitRows);
    totals.movements += await db.insertMovementBatch(movementRows);
    totals.purchases += await db.insertPurchaseBatch(purchaseRows);
    totals.socialPosts += await db.insertSocialPostBatch(postRows);

    bar('users', offset + size, opts.users,
      `${totals.visits} visits · ${totals.movements} movements · ${totals.purchases} purchases`);
  }

  // --- 3. IoT --------------------------------------------------------------
  if (!opts.skipIot) {
    console.log('\nPhase 3 — IoT devices, readings, anomalies, events');
    totals.iotDevices = await db.upsertIotDevices(DEVICES);

    for (let d = 0; d < pastDays.length; d += 1) {
      const day = pastDays[d];
      const weather = weatherByDate.get(format(day, 'yyyy-MM-dd'));
      // Attendance drives the crowd-sensitive metrics; weekends are busier and
      // bad weather thins the park out.
      const dow = day.getDay();
      let attendance = dow === 0 || dow === 6 ? 1.0 : 0.65;
      if (weather) {
        const c = String(weather.condition).toLowerCase();
        if (c.includes('rain') || c.includes('storm') || c.includes('snow')) attendance *= 0.6;
        if (c === 'hot' && weather.temperature > 95) attendance *= 0.8;
      }

      const { readings, anomalies, cameraAnalytics } =
        history.generateIotDay(day, { intervalMinutes: opts.iotInterval, attendance });
      const { securityEvents, maintenanceAlerts } = history.generateIotEvents(day, { attendance });

      totals.iotReadings += await db.insertIotReadingBatch(readings);
      totals.iotAnomalies += await db.insertIotAnomalyBatch(anomalies);
      totals.cameraAnalytics += await db.insertCameraAnalyticsBatch(cameraAnalytics);
      totals.securityEvents += await db.insertSecurityEventBatch(securityEvents);
      totals.maintenanceAlerts += await db.insertMaintenanceAlertBatch(maintenanceAlerts);

      bar('iot', d + 1, pastDays.length, `${totals.iotReadings.toLocaleString()} readings · ${totals.iotAnomalies} anomalies`);
    }
  } else {
    console.log('\nPhase 3 — IoT  (skipped)');
  }

  // --- 4. cruise -----------------------------------------------------------
  if (!opts.skipCruise) {
    console.log('\nPhase 4 — cruise fleet, operations, positions, issues, passengers');
    const { fleet, source } = loadFleet(config.paths.dataDir);
    console.log(`  fleet source: ${source} (${fleet.length} ships)`);
    totals.cruiseShips = await db.upsertCruiseShips(fleet);

    for (let d = 0; d < pastDays.length; d += 1) {
      const day = pastDays[d];
      const { operations, movements, issues } = history.generateCruiseDay(day, fleet);
      const parkUsers = parkUsersByDate.get(format(day, 'yyyy-MM-dd')) || [];
      const passengers = history.generateCruisePassengers(day, fleet, parkUsers);

      totals.cruiseOperations += await db.insertCruiseOperationBatch(operations);
      totals.cruiseMovements += await db.insertCruiseMovementBatch(movements);
      totals.cruiseIssues += await db.insertCruiseIssueBatch(issues);
      totals.cruisePassengers += await db.insertCruisePassengerBatch(passengers);

      bar('cruise', d + 1, pastDays.length,
        `${totals.cruiseOperations} ops · ${totals.cruiseIssues} issues · ${totals.cruisePassengers} pax`);
    }
  } else {
    console.log('\nPhase 4 — cruise  (skipped)');
  }

  // --- 5. field operations -------------------------------------------------
  //
  // Each past day's attractions (open, breakdowns, weather holds, close) and a
  // field team's response to every security event, with the event resolved
  // when they finished. Today is left to the live simulation from now on, and
  // nothing is written with a time still in the future.
  console.log('\nPhase 5 — staff, ride events, field responses');
  const fieldOps = new FieldOps({ store: fieldStore, db });
  await fieldOps.initialize();
  const realNow = new Date();
  const today = format(referenceDate, 'yyyy-MM-dd');
  for (let d = 0; d < days.length; d += 1) {
    const day = days[d];
    const key = format(day, 'yyyy-MM-dd');
    const responses = [];
    if (key !== today) {
      const { events, responses: rideResponses } = fieldOps.rideDay(day, weatherByDate.get(key));
      totals.rideEvents += await fieldStore.insertRideEvents(events);
      responses.push(...rideResponses);
    }
    const dayEnd = new Date(Math.min(realNow.getTime(), day.getTime() + 86_400_000));
    const events = await fieldStore.unansweredSecurityEvents(new Date(day.getTime() - 1), dayEnd);
    const done = fieldOps.securityResponses(events).filter((r) => r.resolvedAt <= realNow);
    responses.push(...done);
    totals.fieldResponses += await fieldStore.insertResponses(responses);
    await fieldStore.resolveSecurityEvents(done.filter((r) => r.sourceType === 'security_event'));
    bar('field ops', d + 1, days.length, `${totals.rideEvents} ride events · ${totals.fieldResponses} responses`);
  }

  // --- 6. seed the scalar park state --------------------------------------
  const revenue = await db.getTodayRevenue(clock.now());
  await db.saveParkState({
    // isOpen true so a freshly backfilled database starts simulating on boot.
    isOpen: true, totalVisitors: 0, revenueToday: revenue.revenue,
    status: { backfilledAt: clock.now().toISOString(), runId },
  });

  const counts = await db.tableCounts();
  await db.completeGenerationRun(runId, counts);

  const elapsed = ((Date.now() - started) / 1000).toFixed(1);
  console.log('\n' + '─'.repeat(72));
  console.log(`Backfill complete in ${elapsed}s  (run ${runId})\n`);
  const width = Math.max(...Object.keys(counts).map((k) => k.length));
  for (const [table, count] of Object.entries(counts)) {
    if (count > 0) console.log(`   ${table.padEnd(width)}  ${count.toLocaleString().padStart(12)}`);
  }
  const empty = Object.entries(counts).filter(([, c]) => c === 0).map(([t]) => t);
  if (empty.length) console.log(`\n   empty tables: ${empty.join(', ')}`);
  console.log('\n   Next: npm run verify\n');

  await db.close();
}

main().catch((err) => {
  console.error('\nError: Backfill failed:', err.message);
  console.error(err.stack);
  process.exit(1);
});
