'use strict';

/**
 * Analytics query engine.
 *
 * One `query(sql)` interface over two backends:
 *
 *   generator — the generator's read-only SQL endpoint, over HTTPS with the
 *               ingest token. The deployed default.
 *   postgres  — the generator's database directly. Development and tests.
 *
 * Both are Postgres underneath. The SQL stays portable to Impala through
 * db/dialect.js all the same (see docs/sql-portability.md), so the warehouse
 * the mock Cloudera connectors stand for could serve it unchanged.
 *
 * The original computed all of this in JavaScript over in-memory Maps, so there
 * was no query layer at all and nothing could be verified against stored data.
 */

const config = require('../config');

/** Small TTL cache. Analytics are expensive and the dashboard polls. */
class QueryCache {
  constructor(ttlSeconds) {
    this.ttlMs = ttlSeconds * 1000;
    this.entries = new Map();
    this.hits = 0;
    this.misses = 0;
  }

  get(key) {
    const hit = this.entries.get(key);
    if (!hit) { this.misses += 1; return null; }
    if (Date.now() - hit.at > this.ttlMs) {
      this.entries.delete(key);
      this.misses += 1;
      return null;
    }
    this.hits += 1;
    return hit.rows;
  }

  set(key, rows) {
    // Bound the cache so a wide parameter space cannot grow it without limit.
    if (this.entries.size > 500) {
      const oldest = [...this.entries.entries()].sort((a, b) => a[1].at - b[1].at)[0];
      if (oldest) this.entries.delete(oldest[0]);
    }
    this.entries.set(key, { rows, at: Date.now() });
  }

  clear() { this.entries.clear(); }

  get stats() {
    const total = this.hits + this.misses;
    return {
      size: this.entries.size,
      hits: this.hits,
      misses: this.misses,
      hitRate: total ? Number((this.hits / total).toFixed(3)) : 0,
    };
  }
}

// ---------------------------------------------------------------------------
// Postgres backend
// ---------------------------------------------------------------------------

class PostgresBackend {
  constructor() {
    this.name = 'postgres';
    this.pool = null;
  }

  async connect() {
    const { Pool, types } = require('pg');
    // Keep numeric and bigint as JS numbers, as the generator's DAL does, so
    // analytics results are directly serialisable.
    types.setTypeParser(types.builtins.NUMERIC, (v) => (v === null ? null : parseFloat(v)));
    types.setTypeParser(types.builtins.INT8, (v) => (v === null ? null : parseInt(v, 10)));

    this.pool = new Pool({
      ...config.postgres,
      statement_timeout: config.query.timeoutMs,
      application_name: 'theme-park-application',
    });
    this.pool.on('error', (err) => console.error('Warning: Idle Postgres client error:', err.message));
    await this.pool.query('SELECT 1');
    return true;
  }

  async query(text) {
    const res = await this.pool.query(text);
    return res.rows;
  }

  async close() {
    if (this.pool) await this.pool.end();
    this.pool = null;
  }

  describe() {
    return `postgres://${config.postgres.host}:${config.postgres.port}/${config.postgres.database}`;
  }
}

// ---------------------------------------------------------------------------
// The generator's read-only SQL endpoint
// ---------------------------------------------------------------------------

/**
 * The deployed backend. The Cloudera services are shown with mock connectors
 * (server/services/cloudera-platform.js), so nothing lands the data in Impala:
 * the statements go to the generator's POST /api/export/query instead, with
 * its ingest token. The generator runs each one as a read-only role that can
 * see the exported tables and nothing else (its src/db/warehouse.js). It is
 * Postgres underneath, so the dialect is postgres.
 *
 * `target()` is read per query: the URL and token are entered on the Settings
 * page and may change while the server runs.
 */
class GeneratorBackend {
  constructor(target) {
    this.name = 'postgres';
    this.kind = 'generator';
    this.target = target;
  }

  async connect() {
    // The generator is chosen on the Settings page, so it may not be set yet:
    // start anyway, and let the page fix it.
    try {
      await this.query('SELECT 1');
    } catch (err) {
      console.warn(`Warning: analytics source not reachable yet (${err.message})`);
    }
    return true;
  }

  async query(text) {
    const { baseUrl, token } = this.target();
    if (!baseUrl || !token) {
      throw Object.assign(new Error('Enter the generator URL and ingest token on the Settings page'),
        { status: 503, code: 'NOT_CONFIGURED' });
    }
    const res = await fetch(new URL('/api/export/query', baseUrl), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ sql: text }),
      signal: AbortSignal.timeout(config.query.timeoutMs),
    });
    const body = await res.json().catch(() => ({}));
    if (res.status === 401) {
      throw Object.assign(new Error('The generator refused the ingest token: check it on the Settings page'),
        { status: 503, code: 'NOT_CONFIGURED' });
    }
    if (!res.ok) throw new Error(body.error || `the generator answered ${res.status}`);
    return body.rows || [];
  }

  async close() {}

  describe() {
    return `${this.target().baseUrl || '(generator not set)'}/api/export/query`;
  }
}

// ---------------------------------------------------------------------------
// Facade
// ---------------------------------------------------------------------------

class QueryEngine {
  /**
   * @param {object} [opts]
   * @param {() => {baseUrl: string, token: string}} [opts.generatorTarget]
   *        the generator and its ingest token, for the generator backend
   */
  constructor({
    generatorTarget = () => ({ baseUrl: config.generator.baseUrl, token: process.env.GENERATOR_INGEST_TOKEN || '' }),
  } = {}) {
    this.generatorTarget = generatorTarget;
    this.backend = null;
    this.cache = new QueryCache(config.query.cacheTtlSeconds);
    this.stats = { queries: 0, errors: 0, totalMs: 0, slowest: null };
  }

  async connect() {
    const engine = config.query.engine;
    if (engine === 'generator') this.backend = new GeneratorBackend(this.generatorTarget);
    else if (engine === 'postgres') this.backend = new PostgresBackend();
    else throw new Error(`Unknown QUERY_ENGINE "${engine}" (expected generator or postgres)`);

    await this.backend.connect();
    console.log(`Query engine: ${this.backend.describe()}`);
    return true;
  }

  get engineName() {
    return this.backend ? this.backend.name : config.query.engine;
  }

  isReady() {
    return this.backend !== null;
  }

  /** generator or postgres: where the rows come from (the dialect is postgres for both). */
  get source() {
    return this.backend ? (this.backend.kind || this.backend.name) : config.query.engine;
  }

  /** Forget cached results (the source behind the engine changed). */
  clearCache() {
    this.cache.entries.clear();
  }

  /**
   * Run a query.
   * @param {string} text  complete SQL — values already rendered via db/sql.js
   * @param {object} [opts] { cache = true, label }
   */
  async query(text, { cache = true, label = null } = {}) {
    if (!this.backend) throw new Error('Query engine not connected');

    if (cache) {
      const hit = this.cache.get(text);
      if (hit) return hit;
    }

    const started = Date.now();
    try {
      const rows = await this.backend.query(text);
      const ms = Date.now() - started;
      this.stats.queries += 1;
      this.stats.totalMs += ms;
      if (!this.stats.slowest || ms > this.stats.slowest.ms) {
        this.stats.slowest = { ms, label: label || text.slice(0, 80) };
      }
      if (cache) this.cache.set(text, rows);
      return rows;
    } catch (err) {
      this.stats.errors += 1;
      // Not configured yet is not a query failure: pass it through as it is.
      if (err.code === 'NOT_CONFIGURED') throw err;
      // Include the label and the first line of SQL: an Impala error alone is
      // rarely enough to identify which analytics query failed.
      const detail = label ? ` [${label}]` : '';
      throw Object.assign(
        new Error(`Query failed${detail}: ${err.message}`),
        { sql: text, cause: err },
      );
    }
  }

  /** First row, or null. */
  async one(text, opts) {
    const rows = await this.query(text, opts);
    return rows.length ? rows[0] : null;
  }

  async close() {
    if (this.backend) await this.backend.close();
    this.backend = null;
    this.cache.clear();
  }

  report() {
    return {
      engine: this.engineName,
      source: this.source,
      target: this.backend ? this.backend.describe() : null,
      queries: this.stats.queries,
      errors: this.stats.errors,
      avgMs: this.stats.queries ? Math.round(this.stats.totalMs / this.stats.queries) : 0,
      slowest: this.stats.slowest,
      cache: this.cache.stats,
    };
  }
}

module.exports = { QueryEngine, QueryCache, GeneratorBackend };
