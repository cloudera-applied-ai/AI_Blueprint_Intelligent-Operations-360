'use strict';

/**
 * Change feed: what NiFi pulls to land this database in Iceberg.
 *
 * The generator is reachable only over HTTPS, so nothing downstream can open a
 * replication slot or a JDBC connection to Postgres. Instead every exported
 * table carries two columns stamped by a trigger on INSERT and UPDATE:
 *
 *   change_txid  the writing transaction's id (pg_current_xact_id)
 *   change_seq   a global sequence value, taken after the row lock
 *
 * and a consumer reads rows after its cursor (change_txid, change_seq), in that
 * order, *only below the oldest still-running transaction*:
 *
 *   change_txid < pg_snapshot_xmin(pg_current_snapshot())
 *
 * Everything below that horizon has committed or aborted, so a row can never
 * appear behind a cursor that has already passed it — the failure mode of a
 * plain created_at or sequence cursor, where a slow transaction commits a lower
 * value after a faster one was read. Rows above the horizon wait for the next
 * poll.
 *
 * change_seq also orders versions of one row: the trigger runs after the row is
 * locked, so a later write to the same key always has a larger change_seq. The
 * Spark job keeps the version with the largest change_seq.
 *
 * Deletes are captured for the two state tables that delete rows in normal
 * operation (visitor positions, expired controls) as tombstones in
 * change_feed_deletes. Retention deletes of old events are deliberately NOT
 * propagated: the warehouse keeps the history Postgres prunes.
 *
 * Consumers hold a cursor per table in change_feed_consumers. /next leases a
 * batch, /commit advances the cursor; a batch not committed within the lease is
 * handed out again, so delivery is at-least-once and the Spark MERGE makes it
 * effectively exactly-once.
 */

// Exported tables: key columns (the Iceberg MERGE key and the Kafka message
// key) and whether deletes are captured. Topic suffix is the table name with
// dashes; see theme-park-application/cdp/kafka/topics.md.
const FEED_TABLES = [
  { table: 'users', key: ['user_id'] },
  { table: 'visits', key: ['visit_id'] },
  { table: 'weather_data', key: ['weather_date'] },
  { table: 'iot_devices', key: ['device_id'] },
  { table: 'cruise_ships', key: ['ship_id'] },
  { table: 'movements', key: ['id'] },
  { table: 'purchases', key: ['id'] },
  { table: 'social_posts', key: ['id'] },
  { table: 'iot_readings', key: ['id'] },
  { table: 'camera_analytics', key: ['id'] },
  { table: 'iot_anomalies', key: ['id'] },
  { table: 'security_events', key: ['id'] },
  { table: 'maintenance_alerts', key: ['id'] },
  { table: 'cruise_operations', key: ['id'] },
  { table: 'cruise_movements', key: ['id'] },
  { table: 'cruise_issues', key: ['id'] },
  { table: 'cruise_passengers', key: ['id'] },
  { table: 'revenue_adjustments', key: ['id'] },
  { table: 'staff', key: ['staff_id'] },
  { table: 'field_responses', key: ['id'] },
  { table: 'ride_events', key: ['id'] },
  { table: 'park_operational_state', key: ['control_type', 'scope_key'], deletes: true },
  { table: 'active_visitor_positions', key: ['user_id'], deletes: true },
].map((t) => ({ deletes: false, ...t, topic: t.table.replace(/_/g, '-') }));

const BY_NAME = new Map(FEED_TABLES.map((t) => [t.table, t]));
const FEED_COLUMNS = new Set(['change_txid', 'change_seq']);
const CURSOR_RE = /^(\d+)\.(\d+)$/;
const CONSUMER_RE = /^[A-Za-z0-9_.-]{1,64}$/;
const ISO = `'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'`;

function parseCursor(text) {
  const m = CURSOR_RE.exec(String(text || ''));
  if (!m) return null;
  return { txid: m[1], seq: m[2] };
}

function formatCursor(txid, seq) {
  return `${txid}.${seq}`;
}

/** Compare two cursors held as decimal strings. */
function cursorAfter(a, b) {
  const [at, as] = [BigInt(a.txid), BigInt(a.seq)];
  const [bt, bs] = [BigInt(b.txid), BigInt(b.seq)];
  return at > bt || (at === bt && as > bs);
}

const SETUP_SQL = `
CREATE SEQUENCE IF NOT EXISTS change_feed_seq;

CREATE OR REPLACE FUNCTION change_feed_stamp() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  NEW.change_txid := pg_current_xact_id()::text::bigint;
  NEW.change_seq  := nextval('change_feed_seq');
  RETURN NEW;
END $$;

CREATE TABLE IF NOT EXISTS change_feed_deletes (
  table_name  TEXT        NOT NULL,
  row_key     JSONB       NOT NULL,
  change_txid BIGINT      NOT NULL,
  change_seq  BIGINT      NOT NULL,
  deleted_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (table_name, change_txid, change_seq)
);

-- TG_ARGV names the key columns, so one function serves every table.
CREATE OR REPLACE FUNCTION change_feed_tombstone() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  k   JSONB := '{}'::jsonb;
  col TEXT;
BEGIN
  FOREACH col IN ARRAY TG_ARGV LOOP
    k := k || jsonb_build_object(col, to_jsonb(OLD) -> col);
  END LOOP;
  INSERT INTO change_feed_deletes (table_name, row_key, change_txid, change_seq)
  VALUES (TG_TABLE_NAME, k, pg_current_xact_id()::text::bigint, nextval('change_feed_seq'));
  RETURN OLD;
END $$;

CREATE TABLE IF NOT EXISTS change_feed_consumers (
  consumer     TEXT        NOT NULL,
  table_name   TEXT        NOT NULL,
  cursor_txid  BIGINT      NOT NULL DEFAULT 0,
  cursor_seq   BIGINT      NOT NULL DEFAULT 0,
  lease_until  TIMESTAMPTZ,
  batches      BIGINT      NOT NULL DEFAULT 0,
  committed_at TIMESTAMPTZ,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (consumer, table_name)
);
`;

class ChangeFeed {
  /**
   * @param {object} opts
   * @param {import('./database').DatabaseManager} opts.db
   * @param {number} [opts.batchSize]
   * @param {number} [opts.maxBatchSize]
   * @param {number} [opts.leaseSeconds]
   */
  constructor({ db, batchSize = 5000, maxBatchSize = 20000, leaseSeconds = 120 }) {
    this.db = db;
    this.batchSize = batchSize;
    this.maxBatchSize = maxBatchSize;
    this.leaseSeconds = leaseSeconds;
    this.selects = new Map();   // table -> { rows: sql, deletes: sql|null }
    this.consumers = new Set(); // consumers whose cursor rows exist
    this.nextTable = new Map(); // consumer -> round-robin position
    this.stats = { batches: 0, rows: 0, commits: 0 };
  }

  static tables() {
    return FEED_TABLES;
  }

  /**
   * Idempotent setup, run at every start. A table that predates the feed gets
   * its columns, has its existing rows stamped (change_txid 0, so they sort
   * before anything written later) and only then its trigger, all in one
   * transaction, so no row is ever left unstamped.
   */
  async ensure() {
    const started = Date.now();
    await this.db.tx(async (client) => {
      // One setup at a time: the backfill script and the server may start together.
      await client.query("SELECT pg_advisory_xact_lock(hashtext('change_feed_setup'))");
      await client.query('SET LOCAL statement_timeout = 0');
      await client.query(SETUP_SQL);

      const { rows } = await client.query(
        `SELECT table_name FROM information_schema.columns
          WHERE table_schema = 'public' AND column_name = 'change_seq'`);
      const stamped = new Set(rows.map((r) => r.table_name));

      for (const t of FEED_TABLES) {
        if (!stamped.has(t.table)) {
          await client.query(`LOCK TABLE ${t.table} IN SHARE ROW EXCLUSIVE MODE`);
          await client.query(
            `ALTER TABLE ${t.table} ADD COLUMN IF NOT EXISTS change_txid BIGINT,
                                    ADD COLUMN IF NOT EXISTS change_seq  BIGINT`);
          const res = await client.query(
            `UPDATE ${t.table} SET change_txid = 0, change_seq = nextval('change_feed_seq')`);
          if (res.rowCount) console.log(`  change feed: stamped ${res.rowCount} existing ${t.table} rows`);
        }
        await client.query(
          `CREATE OR REPLACE TRIGGER ${t.table}_change_feed
             BEFORE INSERT OR UPDATE ON ${t.table}
             FOR EACH ROW EXECUTE FUNCTION change_feed_stamp()`);
        if (t.deletes) {
          const args = t.key.map((c) => `'${c}'`).join(', ');
          await client.query(
            `CREATE OR REPLACE TRIGGER ${t.table}_change_feed_delete
               AFTER DELETE ON ${t.table}
               FOR EACH ROW EXECUTE FUNCTION change_feed_tombstone(${args})`);
        }
        await client.query(
          `CREATE INDEX IF NOT EXISTS ${t.table}_change_feed_idx
             ON ${t.table} (change_txid, change_seq)`);
      }
    });
    this.selects.clear();
    return { tables: FEED_TABLES.length, ms: Date.now() - started };
  }

  static table(name) {
    return BY_NAME.get(name) || null;
  }

  static validConsumer(name) {
    return CONSUMER_RE.test(String(name || ''));
  }

  clampLimit(limit) {
    const n = Number(limit) || this.batchSize;
    return Math.max(1, Math.min(Math.floor(n), this.maxBatchSize));
  }

  /**
   * SELECT lists that render values the way the Spark job parses them:
   * timestamps as ISO-8601 UTC, dates as YYYY-MM-DD, JSON as a JSON string
   * (Iceberg holds JSON in STRING columns).
   */
  async statements(t) {
    if (this.selects.has(t.table)) return this.selects.get(t.table);

    const cols = await this.db.many(
      `SELECT column_name, data_type FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = $1
        ORDER BY ordinal_position`, [t.table]);
    const columns = cols.filter((c) => !FEED_COLUMNS.has(c.column_name));

    const render = ({ column_name: c, data_type: type }) => {
      switch (type) {
        case 'timestamp with time zone': return `to_char(${c} AT TIME ZONE 'UTC', ${ISO}) AS ${c}`;
        case 'timestamp without time zone': return `to_char(${c}, ${ISO}) AS ${c}`;
        case 'date': return `to_char(${c}, 'YYYY-MM-DD') AS ${c}`;
        case 'json':
        case 'jsonb': return `${c}::text AS ${c}`;
        case 'ARRAY': return `array_to_json(${c})::text AS ${c}`;
        default: return c;
      }
    };
    // A tombstone carries only the key; every other column is NULL. Key
    // columns take the type the row branch renders, so the UNION lines up.
    const rendersAsText = (type) => /^(timestamp|date|json|jsonb|ARRAY)/.test(type);
    const tombstone = ({ column_name: c, data_type: type }) => (t.key.includes(c)
      ? `(row_key ->> '${c}')::${rendersAsText(type) ? 'text' : type} AS ${c}`
      : `NULL AS ${c}`);

    const window = `(change_txid, change_seq) > ($1::bigint, $2::bigint)
                AND change_txid < pg_snapshot_xmin(pg_current_snapshot())::text::bigint`;

    const rowsSql = `
      SELECT 'u'::text AS _op, change_txid AS _txid, change_seq, ${columns.map(render).join(', ')}
        FROM ${t.table}
       WHERE ${window}
       ORDER BY change_txid, change_seq
       LIMIT $3`;

    const sql = t.deletes
      ? `SELECT * FROM (${rowsSql}) u
         UNION ALL
         SELECT * FROM (
           SELECT 'd'::text AS _op, change_txid AS _txid, change_seq, ${columns.map(tombstone).join(', ')}
             FROM change_feed_deletes
            WHERE table_name = '${t.table}' AND ${window}
            ORDER BY change_txid, change_seq
            LIMIT $3) d
         ORDER BY _txid, change_seq
         LIMIT $3`
      : rowsSql;

    const entry = { sql, columns: columns.map((c) => c.column_name) };
    this.selects.set(t.table, entry);
    return entry;
  }

  /**
   * Rows of one table after a cursor.
   * @returns {Promise<{rows: object[], cursor: string|null, more: boolean}>}
   */
  async read(tableName, after, limit) {
    const t = ChangeFeed.table(tableName);
    if (!t) throw Object.assign(new Error(`Unknown table "${tableName}"`), { status: 404 });
    const n = this.clampLimit(limit);
    const { sql } = await this.statements(t);
    const raw = await this.db.many(sql, [after.txid, after.seq, n]);

    let cursor = null;
    const rows = raw.map((r) => {
      cursor = formatCursor(r._txid, r.change_seq);
      const { _txid, ...row } = r;
      // The Kafka message key: the row's key columns, joined.
      row._key = t.key.map((c) => (row[c] === null || row[c] === undefined ? '' : String(row[c]))).join('|');
      return row;
    });
    return { rows, cursor, more: rows.length === n };
  }

  async registerConsumer(consumer) {
    if (this.consumers.has(consumer)) return;
    await this.db.run(
      `INSERT INTO change_feed_consumers (consumer, table_name)
       SELECT $1, unnest($2::text[])
       ON CONFLICT DO NOTHING`, [consumer, FEED_TABLES.map((t) => t.table)]);
    this.consumers.add(consumer);
  }

  /**
   * The next batch for a consumer from any table with changes, round-robin so
   * one busy table (iot_readings) cannot starve the rest. Leases the batch.
   * @returns {Promise<null | {table, topic, rows, cursor, more}>}
   */
  async next(consumer, limit) {
    await this.registerConsumer(consumer);
    const states = await this.db.many(
      `SELECT table_name, cursor_txid::text AS txid, cursor_seq::text AS seq,
              (lease_until IS NOT NULL AND lease_until > now()) AS leased
         FROM change_feed_consumers WHERE consumer = $1`, [consumer]);
    const byTable = new Map(states.map((s) => [s.table_name, s]));

    const start = this.nextTable.get(consumer) || 0;
    for (let i = 0; i < FEED_TABLES.length; i += 1) {
      const idx = (start + i) % FEED_TABLES.length;
      const t = FEED_TABLES[idx];
      const state = byTable.get(t.table);
      if (!state || state.leased) continue;

      const batch = await this.read(t.table, state, limit);
      if (!batch.rows.length) continue;

      // Take the lease only if nobody advanced or leased this table meanwhile.
      const leased = await this.db.run(
        `UPDATE change_feed_consumers
            SET lease_until = now() + ($5::int * INTERVAL '1 second')
          WHERE consumer = $1 AND table_name = $2
            AND cursor_txid = $3::bigint AND cursor_seq = $4::bigint
            AND (lease_until IS NULL OR lease_until <= now())`,
        [consumer, t.table, state.txid, state.seq, this.leaseSeconds]);
      if (!leased.rowCount) continue;

      this.nextTable.set(consumer, (idx + 1) % FEED_TABLES.length);
      this.stats.batches += 1;
      this.stats.rows += batch.rows.length;
      return { table: t.table, topic: t.topic, ...batch };
    }
    return null;
  }

  /**
   * Advance a consumer's cursor and release its lease. Idempotent: a cursor at
   * or behind the committed one is a no-op, so a retried commit is harmless.
   */
  async commit(consumer, tableName, cursorText) {
    const t = ChangeFeed.table(tableName);
    if (!t) throw Object.assign(new Error(`Unknown table "${tableName}"`), { status: 404 });
    const cursor = parseCursor(cursorText);
    if (!cursor) throw Object.assign(new Error('cursor must look like <txid>.<seq>'), { status: 400 });
    await this.registerConsumer(consumer);

    const res = await this.db.run(
      `UPDATE change_feed_consumers
          SET cursor_txid = $3::bigint, cursor_seq = $4::bigint,
              lease_until = NULL, batches = batches + 1, committed_at = now()
        WHERE consumer = $1 AND table_name = $2
          AND (cursor_txid, cursor_seq) < ($3::bigint, $4::bigint)`,
      [consumer, t.table, cursor.txid, cursor.seq]);
    if (res.rowCount) this.stats.commits += 1;
    return { table: t.table, cursor: cursorText, advanced: res.rowCount > 0 };
  }

  /** Rewind one table, or every table, to the beginning for a consumer. */
  async reset(consumer, tableName = null) {
    if (tableName && !ChangeFeed.table(tableName)) {
      throw Object.assign(new Error(`Unknown table "${tableName}"`), { status: 404 });
    }
    await this.registerConsumer(consumer);
    const res = await this.db.run(
      `UPDATE change_feed_consumers
          SET cursor_txid = 0, cursor_seq = 0, lease_until = NULL
        WHERE consumer = $1 AND ($2::text IS NULL OR table_name = $2)`,
      [consumer, tableName]);
    return { reset: res.rowCount };
  }

  /** Per-table cursor against the head of the feed. */
  async status(consumer) {
    await this.registerConsumer(consumer);
    const states = await this.db.many(
      `SELECT table_name, cursor_txid::text AS txid, cursor_seq::text AS seq,
              lease_until, batches, committed_at
         FROM change_feed_consumers WHERE consumer = $1`, [consumer]);
    const byTable = new Map(states.map((s) => [s.table_name, s]));

    const tables = [];
    for (const t of FEED_TABLES) {
      const head = await this.db.one(
        `SELECT change_txid::text AS txid, change_seq::text AS seq FROM ${t.table}
          ORDER BY change_txid DESC, change_seq DESC LIMIT 1`);
      const s = byTable.get(t.table);
      const cursor = { txid: s.txid, seq: s.seq };
      tables.push({
        table: t.table,
        topic: t.topic,
        cursor: formatCursor(cursor.txid, cursor.seq),
        head: head ? formatCursor(head.txid, head.seq) : null,
        caughtUp: !head || !cursorAfter(head, cursor),
        leasedUntil: s.lease_until,
        batches: s.batches,
        committedAt: s.committed_at,
      });
    }
    return { consumer, tables, caughtUp: tables.every((t) => t.caughtUp) };
  }

  /** Tombstones older than every consumer's cursor and a week old. */
  async pruneTombstones(days = 7) {
    const res = await this.db.run(
      `DELETE FROM change_feed_deletes d
        WHERE d.deleted_at < now() - ($1::int * INTERVAL '1 day')
          AND NOT EXISTS (
            SELECT 1 FROM change_feed_consumers c
             WHERE c.table_name = d.table_name
               AND (c.cursor_txid, c.cursor_seq) < (d.change_txid, d.change_seq))`,
      [days]);
    return res.rowCount;
  }
}

module.exports = { ChangeFeed, FEED_TABLES, parseCursor, formatCursor };
