'use strict';

/**
 * Read-only SQL over the exported tables, for the application's analytics.
 *
 * The application's analytics are SQL written for Postgres and Impala (see
 * theme-park-application/docs/sql-portability.md). Where the Cloudera pipeline
 * is shown with mock connectors, nothing lands the data in Impala, so the
 * application sends those statements here instead: POST /api/export/query,
 * ingest scope, the same data the change feed already exports.
 *
 * The statement runs with three guards, any one of which stops a write:
 *
 *   - a separate login role, themepark_reader, holding SELECT on the feed
 *     tables and nothing else: no other table (api_keys, user_settings, the
 *     feed's own cursors), no CREATE, no superuser file functions. Its password
 *     is random and set at every start, so only this process knows it;
 *   - a READ ONLY transaction with its own statement timeout;
 *   - the extended query protocol, which refuses more than one statement, so
 *     "...; COMMIT; DELETE ..." cannot leave the transaction.
 */

const crypto = require('crypto');
const { Pool } = require('pg');
const config = require('../config');
const { FEED_TABLES } = require('./change-feed');

const ROLE = 'themepark_reader';
const MAX_SQL_BYTES = 200_000;
const LEADING = /^\s*(?:--[^\n]*\n\s*|\/\*[\s\S]*?\*\/\s*)*(select|with)\b/i;

class WarehouseReader {
  /**
   * @param {object} opts
   * @param {import('./database').DatabaseManager} opts.db  the owner's connection, for setup
   * @param {number} [opts.maxRows]
   * @param {number} [opts.timeoutMs]
   */
  constructor({ db, maxRows = 50_000, timeoutMs = 30_000 }) {
    this.db = db;
    this.maxRows = maxRows;
    this.timeoutMs = timeoutMs;
    this.pool = null;
    this.error = null;
    this.stats = { queries: 0, errors: 0, rows: 0, totalMs: 0 };
  }

  /** Create or refresh the reader role and its grants. Idempotent. */
  async ensure() {
    const password = crypto.randomBytes(24).toString('hex');
    const tables = FEED_TABLES.map((t) => t.table);
    try {
      await this.db.tx(async (client) => {
        await client.query("SELECT pg_advisory_xact_lock(hashtext('warehouse_reader_setup'))");
        const { rows } = await client.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [ROLE]);
        // The password is generated here, hex only, so it is safe as a literal.
        const verb = rows.length ? 'ALTER' : 'CREATE';
        await client.query(`${verb} ROLE ${ROLE} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT PASSWORD '${password}'`);
        await client.query(`REVOKE ALL ON ALL TABLES IN SCHEMA public FROM ${ROLE}`);
        await client.query(`GRANT USAGE ON SCHEMA public TO ${ROLE}`);
        await client.query(`GRANT SELECT ON ${tables.join(', ')} TO ${ROLE}`);
        await client.query(`ALTER ROLE ${ROLE} SET default_transaction_read_only = on`);
        await client.query(`ALTER ROLE ${ROLE} SET statement_timeout = ${Number(this.timeoutMs)}`);
      });
    } catch (err) {
      // Without CREATEROLE the endpoint is off, not the generator.
      this.error = `the reader role could not be set up: ${err.message}`;
      return { ok: false, error: this.error };
    }

    if (this.pool) await this.pool.end().catch(() => {});
    this.pool = new Pool({
      host: config.db.host,
      port: config.db.port,
      database: config.db.database,
      user: ROLE,
      password,
      max: 4,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: config.db.connectionTimeoutMillis,
      statement_timeout: this.timeoutMs,
      application_name: 'theme-park-warehouse',
    });
    this.pool.on('error', (err) => console.error('Warning: Idle warehouse client error:', err.message));
    this.error = null;
    return { ok: true, tables: tables.length };
  }

  /** The reason a statement is refused before it reaches Postgres, or null. */
  static refuse(sql) {
    if (typeof sql !== 'string' || !sql.trim()) return 'sql is required';
    if (Buffer.byteLength(sql) > MAX_SQL_BYTES) return `sql is longer than ${MAX_SQL_BYTES} bytes`;
    if (!LEADING.test(sql)) return 'only SELECT or WITH statements are accepted';
    return null;
  }

  /**
   * Run one read-only statement.
   * @returns {Promise<{rows: object[], truncated: boolean, ms: number}>}
   */
  async query(sql) {
    if (!this.pool) {
      throw Object.assign(new Error(this.error || 'the warehouse reader is not ready'), { status: 503 });
    }
    const refusal = WarehouseReader.refuse(sql);
    if (refusal) throw Object.assign(new Error(refusal), { status: 400 });

    const text = sql.trim().replace(/;\s*$/, '');
    const started = Date.now();
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN READ ONLY');
      const res = await client.query({ text, queryMode: 'extended' });
      await client.query('COMMIT');
      const ms = Date.now() - started;
      const truncated = res.rows.length > this.maxRows;
      const rows = truncated ? res.rows.slice(0, this.maxRows) : res.rows;
      this.stats.queries += 1;
      this.stats.rows += rows.length;
      this.stats.totalMs += ms;
      return { rows, truncated, ms };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      this.stats.errors += 1;
      // A Postgres error is about the statement: a 400 the caller can show.
      throw Object.assign(new Error(err.message), { status: err.code ? 400 : 500 });
    } finally {
      client.release();
    }
  }

  report() {
    const { queries, errors, rows, totalMs } = this.stats;
    return {
      ready: Boolean(this.pool),
      error: this.error,
      queries,
      errors,
      rows,
      avgMs: queries ? Math.round(totalMs / queries) : 0,
    };
  }

  async close() {
    if (this.pool) await this.pool.end();
    this.pool = null;
  }
}

module.exports = { WarehouseReader, READER_ROLE: ROLE };
