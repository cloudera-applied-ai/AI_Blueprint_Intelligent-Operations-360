#!/usr/bin/env node
'use strict';

// config first: pins process.env.TZ to UTC before any Date is constructed.
const config = require('./config');

const http = require('http');
const path = require('path');
const fs = require('fs');
const express = require('express');
const helmet = require('helmet');
const cors = require('cors');
const compression = require('compression');
const morgan = require('morgan');

const { QueryEngine } = require('./db/query-engine');
const dialect = require('./db/dialect');
const { GeneratorClient } = require('./services/generator-client');
const { AiService } = require('./services/ai-service');
const { VectorService } = require('./services/vector-service');
const { AgentHarness } = require('./harness');
const { Notifier } = require('./services/notifier');
const { buildRouter } = require('./routes');
const { createGeneratorProxy } = require('./lib/generator-proxy');
const { DeploymentSettings } = require('./services/deployment-settings');
const { ClouderaPlatform } = require('./services/cloudera-platform');
const { IncidentService } = require('./services/incidents');

const SHUTDOWN_GRACE_MS = 15_000;

async function main() {
  // Settings entered on the Settings page (the generator and its tokens).
  const deployment = new DeploymentSettings();
  const generatorTarget = () => deployment.generator(config.generator.baseUrl);
  config.agents.dryRun = deployment.get('AGENT_DRY_RUN') === 'true';

  console.log('\nTheme Park Application');
  console.log('─'.repeat(60));
  console.log(`  env          ${config.env}`);
  console.log(`  bind         ${config.server.host}:${config.server.port}`);
  console.log(`  query engine ${config.query.engine}`);
  console.log(`  generator    ${generatorTarget().baseUrl}`);
  const unset = deployment.missing();
  if (unset.length) console.log(`  settings     not yet entered: ${unset.join(', ')} (Settings page)`);
  console.log('─'.repeat(60));

  // --- data layer ---------------------------------------------------------
  // Analytics SQL goes to the generator's read-only endpoint with the ingest
  // token, read per query so a change on the Settings page applies at once.
  const engine = new QueryEngine({
    generatorTarget: () => ({
      baseUrl: generatorTarget().baseUrl,
      token: deployment.get('GENERATOR_INGEST_TOKEN'),
    }),
  });
  await engine.connect();
  // The Cloudera services, as mock connectors fed by real arrival counts.
  const platform = new ClouderaPlatform({ engine });
  // The analytics SQL is dialect-aware; tell it which engine it is talking to.
  dialect.use(engine.engineName);

  const generator = new GeneratorClient(generatorTarget());
  const probe = await generator.probe();
  if (probe.reachable) {
    console.log(`Generator reachable at ${generator.baseUrl}`);
  } else {
    console.warn(`Warning: Generator unreachable (${probe.error}) — live panels will be empty`);
  }

  // --- services -----------------------------------------------------------
  const ai = new AiService({ queryEngine: engine });
  ai.initialize();

  const vector = new VectorService({ aiService: ai, queryEngine: engine });
  await vector.initialize();

  const notifier = new Notifier();
  await notifier.initialize();

  // The agent harness: an orchestrator over specialist agents, with policy,
  // approvals and an audit trail. Exposed to the routes as `agents` (it keeps
  // the old agent system's report()/getHistory() for the ops overview).
  const agents = new AgentHarness({ queryEngine: engine, generator, ai, vector, notifier });
  const restored = agents.init();
  if (restored.persisted) {
    console.log(`Harness audit trail: ${restored.file} (${restored.restored.cycles} cycles restored)`);
  } else if (restored.error) {
    console.warn(`Warning: Harness audit trail not persisted: ${restored.error}`);
  }

  // Incidents: opened from the generator's events, anomalies and predicted
  // failures, worked by operators. Kept next to the harness audit trail.
  const incidents = new IncidentService({ engine, logDir: config.harness.logDir });
  const incidentStore = incidents.open();
  if (incidentStore.persisted) console.log(`Incidents: ${incidentStore.file} (${incidentStore.restored} restored)`);
  else if (incidentStore.error) console.warn(`Warning: Incidents not persisted: ${incidentStore.error}`);
  incidents.start();

  // --- http ---------------------------------------------------------------
  const app = express();
  app.disable('x-powered-by');

  // The frontend bundle needs inline styles (recharts, dynamic widths),
  // so CSP is scoped rather than disabled — the original turned it off entirely
  // along with crossOriginEmbedderPolicy.
  app.use(helmet({
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'", "'unsafe-inline'"],
        // Fonts are bundled; Vite inlines the smallest subsets as data: URIs.
        fontSrc: ["'self'", 'data:'],
        imgSrc: ["'self'", 'data:'],
        // Everything, the generator's paths and /ws included, is this origin.
        connectSrc: ["'self'"],
        frameSrc: ["'none'"],
        objectSrc: ["'none'"],
      },
    },
  }));

  app.use(cors({
    origin: config.server.corsOrigins.length ? config.server.corsOrigins : true,
    credentials: false,
  }));
  if (!config.server.corsOrigins.length) {
    console.warn('Warning: CORS_ORIGINS is unset — all origins accepted. Set it in any shared deployment.');
  }

  // The generator's browser-facing paths, same origin, token added here. Before
  // compression and the body parser: both directions are streamed through.
  // Rebuilt when the Settings page changes the generator.
  const makeProxy = () => createGeneratorProxy({ ...generatorTarget(), timeoutMs: config.generator.timeoutMs });
  let generatorProxy = makeProxy();
  app.use(['/api/live', '/api/control'], (req, res) => generatorProxy.middleware(req, res));

  deployment.onChange((changed) => {
    if (changed.includes('GENERATOR_URL') || changed.includes('GENERATOR_TOKEN')) {
      generator.configure(generatorTarget());
      generatorProxy = makeProxy();
      console.log(`Generator: now ${generator.baseUrl}`);
    }
    if (changed.includes('AGENT_DRY_RUN')) {
      config.agents.dryRun = deployment.get('AGENT_DRY_RUN') === 'true';
      console.log(`Agents: ${config.agents.dryRun ? 'observe-only' : 'may act within policy'}`);
    }
    if (changed.includes('GENERATOR_URL') || changed.includes('GENERATOR_INGEST_TOKEN')) engine.clearCache();
  });

  app.use(compression({ level: 6, threshold: 1024 }));
  app.use(express.json({ limit: '1mb' }));
  app.use(morgan('tiny', {
    skip: (req) => req.path === '/health' || req.path === '/api/health',
  }));

  app.use(buildRouter({ engine, generator, ai, vector, agents, notifier, deployment, platform, incidents }));

  // --- static frontend ----------------------------------------------------
  // Serve the built bundle when it exists, so one process serves both in CML.
  const distDir = path.join(__dirname, '..', 'web', 'dist');
  if (fs.existsSync(distDir)) {
    console.log(`Serving the built frontend from web/dist`);
    // Hashed assets never change; index.html must revalidate so a rebuild shows up.
    app.use('/assets', express.static(path.join(distDir, 'assets'), { immutable: true, maxAge: '365d' }));
    app.use(express.static(distDir, { maxAge: 0, index: false }));
    // SPA fallback, but never for /api — an unknown API path must 404 as JSON
    // rather than returning index.html, which is maddening to debug.
    app.get(/^(?!\/api\/).*/, (req, res) => {
      res.set('Cache-Control', 'no-cache');
      res.sendFile(path.join(distDir, 'index.html'));
    });
  } else {
    console.log('web/dist not present — run `npm run build` to serve the UI from this process');
  }

  app.use((req, res) => {
    res.status(404).json({ error: 'Not found', path: req.path });
  });

  // Express identifies an error handler by its four-argument signature.
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, _next) => {
    const status = err.status || (err.code === 'BAD_PERIOD' ? 400 : 500);
    // Not configured yet is the operator's to fix, so its message is shown.
    const shown = status < 500 || err.code === 'NOT_CONFIGURED';
    if (status >= 500 && !shown) {
      console.error(`Error: ${req.method} ${req.path}:`, err.message);
      if (err.sql) console.error(`   sql: ${String(err.sql).replace(/\s+/g, ' ').slice(0, 200)}`);
    }
    res.status(status).json({
      error: shown ? err.message : 'Internal server error',
      ...(err.valid ? { valid: err.valid } : {}),
      ...(config.env === 'development' && status >= 500
        ? { detail: err.message, sql: err.sql } : {}),
    });
  });

  const server = http.createServer(app);
  server.on('upgrade', (req, socket, head) => {
    if (req.url === '/ws' || req.url.startsWith('/ws?')) return generatorProxy.upgrade(req, socket, head);
    return socket.destroy();
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.server.port, config.server.host, resolve);
  });

  console.log(`\nListening on http://${config.server.host}:${config.server.port}`);
  console.log(`   Health     /health`);
  console.log(`   Analytics  /api/analytics/*  /api/social/*  /api/customers/*`);
  console.log(`              /api/iot/*  /api/cruise/*`);
  console.log(`   AI         /api/ai/chat  /api/ai/insight`);
  console.log(`   Agents     /api/harness  (${agents.list().length} specialists)`);
  console.log(`   Generator  /api/live/*  /api/control/*  /ws  -> ${generatorProxy.target}`);

  if (config.agents.enabled) {
    agents.start();
  } else {
    console.log('Agent system disabled (AGENTS_ENABLED=false)');
  }
  console.log();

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
      agents.close();
      incidents.close();
      await new Promise((resolve) => server.close(resolve));
      await engine.close();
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

  // A stray rejection is logged, not fatal. The original shut the whole server
  // down on any unhandledRejection.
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
