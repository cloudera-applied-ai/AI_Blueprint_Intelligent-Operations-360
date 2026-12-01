#!/usr/bin/env node
'use strict';

// config first: pins process.env.TZ to UTC before any Date is constructed.
const config = require('./config');

const http = require('http');
const express = require('express');
const helmet = require('helmet');
const cors = require('cors');
const compression = require('compression');
const morgan = require('morgan');

const rng = require('./lib/random');
const clock = require('./lib/clock');
const { DatabaseManager } = require('./db/database');
const { ThemeParkDataGenerator } = require('./generators/data-manager');
const { ParkSimulator } = require('./simulation/park-simulator');
const { IoTSimulator } = require('./simulation/iot-simulator');
const { CruiseSimulator } = require('./simulation/cruise-simulator');
const { Scheduler } = require('./scheduler');
const { BroadcastHub } = require('./ws/broadcast');
const { buildRouter } = require('./routes');
const { buildExportRouter } = require('./routes/export');
const { ChangeFeed } = require('./db/change-feed');
const { WarehouseReader } = require('./db/warehouse');
const { FieldOpsStore } = require('./db/field-ops-store');
const { FieldOps } = require('./simulation/field-ops');
const { Auth } = require('./lib/auth');

const SHUTDOWN_GRACE_MS = 15_000;

// The backfill is a script that pins the clock and reseeds the RNG for its
// whole run, so it runs in its own process rather than inside this one.
function runBackfill(args) {
  const { spawn } = require('child_process');
  const path = require('path');
  const script = path.join(__dirname, '..', 'scripts', 'backfill.js');
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [script, ...args], { stdio: 'inherit', env: process.env });
    child.on('error', (err) => { console.error(`Error: backfill did not start: ${err.message}`); resolve(false); });
    child.on('exit', (code) => {
      if (code !== 0) console.error(`Error: backfill exited with code ${code}`);
      resolve(code === 0);
    });
  });
}

async function main() {
  console.log('\nTheme Park Data Generator');
  console.log('─'.repeat(60));
  console.log(`  env        ${config.env}`);
  console.log(`  bind       ${config.server.host}:${config.server.port}`);
  console.log(`  database   ${config.db.user}@${config.db.host}:${config.db.port}/${config.db.database}`);
  console.log(`  users      ${config.simulation.totalUsers} target, ${config.simulation.targetActiveVisitors} active`);
  const auth = Auth.fromConfig(config);
  for (const line of auth.describe()) console.log(`  ${line}`);
  console.log('─'.repeat(60));

  // The live simulation runs on the real clock. Only the backfill pins it.
  clock.setReference(null);
  rng.seed(config.simulation.seed);

  // --- wiring -------------------------------------------------------------
  const db = new DatabaseManager();
  await db.initialize();

  // Field operations tables (staff, responses, ride events). Created here, not
  // in db/init, so a database that already exists gets them; before the feed,
  // which stamps them.
  const fieldStore = new FieldOpsStore(db);
  await fieldStore.ensure();

  // Change tracking for the export feed. Idempotent; the first start on an
  // existing database stamps its rows, which takes a few seconds per million.
  const feed = new ChangeFeed({ db, ...config.export });
  const setup = await feed.ensure();
  console.log(`Change feed ready: ${setup.tables} tables (${setup.ms} ms)`);

  // Read-only SQL for the application's analytics. Needs CREATEROLE; without
  // it the endpoint answers 503 and everything else runs.
  const warehouse = new WarehouseReader({ db, ...config.warehouse });
  const reader = await warehouse.ensure();
  if (reader.ok) console.log(`Warehouse reader ready: ${reader.tables} tables`);
  else console.warn(`Warning: /api/export/query is off: ${reader.error}`);

  const dataGenerator = new ThemeParkDataGenerator();
  const simulator = new ParkSimulator({ dataGenerator, dbManager: db, config });
  const iot = new IoTSimulator({ dbManager: db, config });
  const cruise = new CruiseSimulator({ dbManager: db, config });

  // Visitors are admitted from the user pool, so an empty database has nobody
  // to simulate. AUTO_BACKFILL builds the dataset on first boot, before the
  // simulator reads anything; --reset clears the guest-less sensor history an
  // empty database may already have collected.
  let userCount = await db.getUserCount();
  if (userCount === 0 && config.simulation.autoBackfill) {
    console.log('\nThe database holds no users: running the backfill (AUTO_BACKFILL)');
    await runBackfill(['--reset']);
    userCount = await db.getUserCount();
  }
  if (userCount === 0) {
    console.warn('\nWarning: The database holds no users.');
    console.warn('   Run `npm run generate` to build the dataset, then restart.');
    console.warn('   The server will start, but the simulation has nobody to admit.\n');
  }

  const fieldOps = new FieldOps({ store: fieldStore, db });
  const field = await fieldOps.initialize();
  console.log(`Field operations ready: ${field.staff} staff, ${field.rides} attractions with a known state`);

  const restored = await simulator.initialize();
  await iot.initialize();
  await cruise.initialize();

  // --- http ---------------------------------------------------------------
  const app = express();
  app.disable('x-powered-by');

  // The original ran helmet with contentSecurityPolicy:false and
  // crossOriginEmbedderPolicy:false — i.e. with its two most useful protections
  // switched off. This service serves JSON only, so a restrictive policy costs
  // nothing.
  app.use(helmet({
    contentSecurityPolicy: { directives: { defaultSrc: ["'none'"], frameAncestors: ["'none'"] } },
    crossOriginEmbedderPolicy: true,
  }));

  // The original used cors({ origin: true, credentials: true }), which reflects
  // any Origin and allows credentials — effectively no cross-origin protection.
  // The Application service's origin is configured explicitly.
  const allowedOrigins = (process.env.CORS_ORIGINS || '')
    .split(',').map((s) => s.trim()).filter(Boolean);
  app.use(cors({
    origin: allowedOrigins.length ? allowedOrigins : true,
    credentials: false,
  }));
  if (!allowedOrigins.length) {
    console.warn('Warning: CORS_ORIGINS is unset — all origins accepted. Set it in any shared deployment.');
  }

  app.use(compression({ level: 6, threshold: 1024 }));
  app.use(express.json({ limit: '1mb' }));
  if (config.env !== 'test') {
    // 'combined' logs every request including the health probe every 15s.
    app.use(morgan('tiny', {
      skip: (req) => req.path === '/health' || req.path === '/api/health',
    }));
  }

  const server = http.createServer(app);

  const hub = new BroadcastHub({
    server,
    getInitialState: () => simulator.getLiveState(),
    // The live channel is app scope, like /api/live.
    authorize: (req) => auth.check('app', req.headers),
  });

  const scheduler = new Scheduler();

  // Scopes: the application's token for live, control and stats; NiFi's
  // ingest token for the change feed. /health stays open for the proxy.
  app.use(['/api/live', '/api/control', '/api/stats'], auth.require('app'));
  app.use('/api/export', auth.require('ingest'), buildExportRouter({ feed, warehouse }));
  app.use(buildRouter({ db, simulator, iot, cruise, scheduler, hub, config, auth, fieldOps }));

  app.use((req, res) => {
    res.status(404).json({ error: 'Not found', path: req.path });
  });

  // Error middleware must be last and must take four arguments.
  app.use((err, req, res, _next) => {
    console.error(`Error: ${req.method} ${req.path}:`, err.message);
    res.status(500).json({
      error: 'Internal server error',
      // Detail in development only; the original returned a bare generic
      // message always, which made debugging the API quite hard.
      ...(config.env === 'development' ? { detail: err.message, stack: err.stack } : {}),
    });
  });

  // --- scheduled work ----------------------------------------------------
  //
  // Cadences match the original: 5s movement tick, 2min purchases and arrivals,
  // 10min social posts, 15min weather, 1min IoT, 5min state snapshot, daily
  // cleanup. Every job is registered with the scheduler so shutdown stops it.
  // Do NOT force-start: simulator.initialize() restored the run state from
  // park_state.is_open, so a simulation an operator paused stays paused across a
  // restart. The scheduler still runs; tick() returns early when paused.
  if (restored.running) {
    console.log('Simulation active');
  } else {
    console.log('Simulation paused (restored state) — POST /api/control/simulation/start to resume');
  }

  scheduler.every('tick', config.simulation.tickIntervalMs, async () => {
    const result = await simulator.tick();
    if (result.skipped) return;
    if (result.movements?.length) {
      hub.broadcast('movement_updates', result.movements);
      hub.broadcast('recent_movements', result.movements.slice(-20));
    }
    hub.broadcast('park_state_update', await simulator.getLiveState());
  });

  scheduler.every('admit-visitors', 120_000, async () => {
    const active = await db.getActiveVisitorCount();
    const target = config.simulation.targetActiveVisitors;
    if (active >= target) return;
    const admitted = await simulator.admitVisitors(Math.min(25, target - active));
    if (admitted.length) {
      hub.broadcast('new_visitors', { count: admitted.length, userIds: admitted });
    }
  });

  scheduler.every('social-posts', 600_000, async () => {
    const posts = await simulator.generateRealtimeSocialPosts(25);
    if (!posts.length) return;
    hub.broadcast('new_social_posts', posts);
    hub.broadcast('sentiment_update', await db.getSentimentAnalytics('today'));
  });

  scheduler.every('weather', 900_000, async () => {
    const weather = await simulator.updateWeather();
    hub.broadcast('weather_update', weather);
  });

  scheduler.every('iot-sample', 60_000, async () => {
    const activeVisitors = await db.getActiveVisitorCount();
    const { anomalies } = await iot.sample({ activeVisitors, weather: simulator.currentWeather });
    const events = await iot.sampleEvents({ activeVisitors });
    if (anomalies.length) hub.broadcast('iot_anomalies', anomalies);
    if (events.securityEvents.length) hub.broadcast('iot_anomalies', events.securityEvents);
  }, { runImmediately: true });

  // Field teams answer events and dispatches; attractions open, close, break
  // down and are repaired. After the IoT sample, which raises the events.
  scheduler.every('field-ops', 60_000, async () => {
    const { rideEvents } = await fieldOps.step(clock.now(), {
      running: simulator.running, weather: simulator.currentWeather,
    });
    if (rideEvents.length) hub.broadcast('ride_status', rideEvents);
  }, { runImmediately: true });

  scheduler.every('cruise-positions', 30_000, async () => {
    await cruise.sampleMovements(0.5);
  });

  scheduler.every('cruise-operations', 300_000, async () => {
    await cruise.sampleOperations();
    await cruise.sampleIssues();
  }, { runImmediately: true });

  scheduler.every('park-state-snapshot', 300_000, async () => {
    await simulator.saveParkState();
  });

  scheduler.every('maintenance-crew', 600_000, async () => {
    const repaired = await db.repairFailedEquipment(clock.now());
    if (repaired > 0) console.log(`Maintenance crew repaired ${repaired} item(s) past predicted failure`);
  }, { runImmediately: true });

  scheduler.every('expire-controls', 60_000, async () => {
    const removed = await db.deleteExpiredOperationalState(clock.now());
    if (removed > 0) await simulator.refreshOperationalState();
  });

  scheduler.every('retention-cleanup', 86_400_000, async () => {
    // This never ran in the original: the cron body referenced an undeclared
    // `db` variable, so it threw a ReferenceError that the surrounding catch
    // swallowed every night.
    const { total, perTable } = await db.cleanupOldData(config.simulation.retentionDays);
    console.log(`Retention purge removed ${total} rows:`, perTable);
    const pruned = await feed.pruneTombstones();
    if (pruned) console.log(`Change feed: pruned ${pruned} delivered tombstones`);
  });

  // --- listen -------------------------------------------------------------
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.server.port, config.server.host, resolve);
  });

  console.log(`\nListening on http://${config.server.host}:${config.server.port}`);
  console.log(`   WebSocket  ws://${config.server.host}:${config.server.port}/ws`);
  console.log(`   Health     /health`);
  console.log(`   Jobs       ${scheduler.status().map((j) => j.name).join(', ')}\n`);

  // --- shutdown -----------------------------------------------------------
  let shuttingDown = false;

  async function shutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`\n${signal} — shutting down`);

    const forced = setTimeout(() => {
      console.error('Error: Graceful shutdown timed out; forcing exit');
      process.exit(1);
    }, SHUTDOWN_GRACE_MS);
    forced.unref();

    try {
      // Order matters: stop producing, stop accepting, then close resources.
      const stopped = scheduler.stop();
      console.log(`   stopped jobs: ${stopped.join(', ')}`);

      await simulator.shutdown();
      await hub.close();
      await new Promise((resolve) => server.close(resolve));
      await warehouse.close();
      await db.close();

      clearTimeout(forced);
      console.log('Shutdown complete');
      process.exit(0);
    } catch (err) {
      console.error('Error: Shutdown error:', err.message);
      process.exit(1);
    }
  }

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));

  // The original registered gracefulShutdown for uncaughtException AND
  // unhandledRejection, so any stray rejection anywhere tore down the whole
  // server. A rejection is logged; only a genuinely uncaught exception, which
  // leaves the process in an unknown state, triggers a shutdown.
  process.on('unhandledRejection', (reason) => {
    console.error('Warning: Unhandled rejection:', reason instanceof Error ? reason.message : reason);
  });
  process.on('uncaughtException', (err) => {
    console.error('Error: Uncaught exception:', err.message, err.stack);
    shutdown('uncaughtException');
  });
}

main().catch((err) => {
  console.error('Error: Startup failed:', err.message);
  console.error(err.stack);
  process.exit(1);
});
