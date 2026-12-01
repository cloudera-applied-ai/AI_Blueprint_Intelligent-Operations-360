'use strict';

// Pin the process to UTC before anything touches a Date.
//
// The generator builds local-time Date objects (date-fns startOfDay, setHours)
// and stores them as TIMESTAMPTZ, while Postgres extracts ts::date in its own
// timezone. On a machine in CDT that put late-evening movements on the following
// UTC date, so they no longer matched their visit_date — and it meant the same
// seed produced a different dataset depending on the host's timezone, which
// defeats the reproducibility guarantee.
//
// The container already sets TZ=UTC; this makes a local run behave identically.
// Must run before the first Date is constructed, which is why it sits at the top
// of the module every entry point requires first.
process.env.TZ = 'UTC';

require('dotenv').config();

function int(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = parseInt(raw, 10);
  if (Number.isNaN(n)) {
    throw new Error(`Environment variable ${name} must be an integer, got "${raw}"`);
  }
  return n;
}

function bool(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  return raw === 'true' || raw === '1' || raw === 'yes';
}

// Port resolution. The original hardcoded 8100 unless CDSW_READONLY_PORT was set
// and ignored PORT entirely, which meant config.json's "PORT": 3000 and the
// helper scripts that targeted 3000 were all silently wrong. PORT is honoured now.
function resolvePort() {
  if (process.env.CDSW_READONLY_PORT) return int('CDSW_READONLY_PORT');
  return int('PORT', 8100);
}

const config = {
  env: process.env.NODE_ENV || 'development',

  server: {
    port: resolvePort(),
    // 0.0.0.0 in a container (Docker's own networking provides the boundary).
    // The original hardcoded 127.0.0.1, which makes a container unreachable.
    host: process.env.HOST || '0.0.0.0',
  },

  db: {
    host: process.env.PGHOST || 'localhost',
    port: int('PGPORT', 5432),
    user: process.env.PGUSER || 'themepark',
    password: process.env.PGPASSWORD || 'themepark',
    database: process.env.PGDATABASE || 'themepark',
    max: int('PG_POOL_MAX', 20),
    idleTimeoutMillis: int('PG_IDLE_TIMEOUT_MS', 30000),
    connectionTimeoutMillis: int('PG_CONNECT_TIMEOUT_MS', 10000),
    statementTimeoutMillis: int('PG_STATEMENT_TIMEOUT_MS', 30000),
  },

  simulation: {
    totalUsers: int('TOTAL_USERS', 2000),
    targetActiveVisitors: int('TARGET_ACTIVE_VISITORS', 800),
    maxActiveVisitors: int('MAX_ACTIVE_VISITORS', 1500),
    backfillDays: int('BACKFILL_DAYS', 365),
    // null means "random each run"; a number makes the dataset reproducible.
    seed: process.env.GENERATOR_SEED ? int('GENERATOR_SEED') : null,
    autoBackfill: bool('AUTO_BACKFILL', true),
    tickIntervalMs: int('TICK_INTERVAL_MS', 5000),
    retentionDays: int('RETENTION_DAYS', 30),
  },

  // Access control: see src/lib/auth.js. Off only for local development.
  auth: {
    enabled: (process.env.GENERATOR_AUTH || 'on').toLowerCase() !== 'off',
    appToken: process.env.GENERATOR_TOKEN || '',
    ingestToken: process.env.GENERATOR_INGEST_TOKEN || '',
  },

  // The change feed NiFi pulls from (src/db/change-feed.js).
  export: {
    // Rows per /api/export batch, and the ceiling a caller may ask for.
    batchSize: int('EXPORT_BATCH_SIZE', 5000),
    maxBatchSize: int('EXPORT_MAX_BATCH_SIZE', 20000),
    // An unacknowledged batch is handed out again after this long.
    leaseSeconds: int('EXPORT_LEASE_S', 120),
  },

  // Read-only SQL for the application (src/db/warehouse.js).
  warehouse: {
    maxRows: int('WAREHOUSE_MAX_ROWS', 50000),
    timeoutMs: int('WAREHOUSE_TIMEOUT_MS', 30000),
  },

  secrets: {
    // Supplied by the environment. The original generated a .encryption.key file
    // next to a CWD-relative database path, which breaks in a container.
    configEncryptionKey: process.env.CONFIG_ENCRYPTION_KEY || null,
  },

  paths: {
    // Static inputs, mounted read-only in Docker.
    dataDir: process.env.DATA_DIR || require('path').join(__dirname, '..', 'data'),
  },
};

module.exports = config;
