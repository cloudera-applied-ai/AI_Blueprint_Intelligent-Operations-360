'use strict';

const { Pool, types } = require('pg');
const config = require('../config');

// pg returns NUMERIC as a string to avoid precision loss. Every call site here
// treats purchase amounts as numbers, so parse them once centrally rather than
// sprinkling Number() around. Safe for NUMERIC(10,2)/(12,2) money values.
types.setTypeParser(types.builtins.NUMERIC, (v) => (v === null ? null : parseFloat(v)));

// BIGINT (int8) also arrives as a string. COUNT(*) results flow straight into
// arithmetic and comparisons, so parse those too. Row counts here stay far below
// Number.MAX_SAFE_INTEGER.
types.setTypeParser(types.builtins.INT8, (v) => (v === null ? null : parseInt(v, 10)));

let pool = null;

function getPool() {
  if (pool) return pool;

  pool = new Pool({
    host: config.db.host,
    port: config.db.port,
    user: config.db.user,
    password: config.db.password,
    database: config.db.database,
    max: config.db.max,
    idleTimeoutMillis: config.db.idleTimeoutMillis,
    connectionTimeoutMillis: config.db.connectionTimeoutMillis,
    // Belt-and-braces against a runaway analytical query holding a pool slot.
    statement_timeout: config.db.statementTimeoutMillis,
    application_name: 'theme-park-generator',
  });

  // An idle client erroring out (e.g. the server restarted) must not take the
  // process down. pg emits this on the pool, and an unhandled 'error' event
  // would otherwise be fatal.
  pool.on('error', (err) => {
    console.error('Warning: Idle Postgres client error:', err.message);
  });

  return pool;
}

async function closePool() {
  if (!pool) return;
  await pool.end();
  pool = null;
}

module.exports = { getPool, closePool };
