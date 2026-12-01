process.env.PGHOST = process.env.PGHOST || 'localhost';
process.env.PGPORT = process.env.PGPORT || '5432';
process.env.NODE_ENV = 'test';
const http = require('http');
const express = require('express');
const { DatabaseManager } = require('../src/db/database.js');
const { ChangeFeed, FEED_TABLES } = require('../src/db/change-feed.js');
const { buildExportRouter } = require('../src/routes/export.js');
const { Auth } = require('../src/lib/auth.js');
const { WarehouseReader } = require('../src/db/warehouse.js');

// The change feed and the token check. Truncates, like the other suites.
(async () => {
  const db = new DatabaseManager();
  await db.initialize();
  await new (require('../src/db/field-ops-store').FieldOpsStore)(db).ensure();
  let pass = 0, fail = 0;
  const check = (name, cond, extra='') => {
    if (cond) { pass++; console.log(`  ok   ${name}`); }
    else { fail++; console.log(`  FAIL ${name} ${extra}`); }
  };

  // --- setup on a table that predates the feed ---
  await db.run('DROP TABLE IF EXISTS change_feed_consumers, change_feed_deletes');
  for (const t of FEED_TABLES) {
    await db.run(`DROP TRIGGER IF EXISTS ${t.table}_change_feed ON ${t.table}`);
    await db.run(`DROP TRIGGER IF EXISTS ${t.table}_change_feed_delete ON ${t.table}`);
    await db.run(`ALTER TABLE ${t.table} DROP COLUMN IF EXISTS change_txid, DROP COLUMN IF EXISTS change_seq`);
  }
  await db.run(`TRUNCATE users, visits, movements, purchases, social_posts, weather_data,
                         active_visitor_positions, park_operational_state, park_state,
                         iot_devices, iot_readings, iot_anomalies, camera_analytics,
                         security_events, maintenance_alerts, staff, field_responses, ride_events,
                         cruise_ships, cruise_operations,
                         cruise_movements, cruise_issues, cruise_passengers,
                         analytics_cache, user_settings, revenue_adjustments,
                         generation_runs CASCADE`);
  await db.run(`INSERT INTO users (user_id, personal_info, visitor_profile)
                VALUES ('OLD_1', '{"firstName":"Old"}', '{}'), ('OLD_2', '{}', '{}')`);

  const feed = new ChangeFeed({ db, batchSize: 3, maxBatchSize: 10, leaseSeconds: 60 });
  await feed.ensure();
  const stamped = await db.many("SELECT change_txid, change_seq FROM users WHERE user_id LIKE 'OLD_%'");
  check('existing rows are stamped with txid 0', stamped.length === 2 && stamped.every(r => r.change_txid === 0 && r.change_seq > 0), JSON.stringify(stamped));
  await feed.ensure();
  check('ensure is idempotent', (await db.many('SELECT 1 FROM users')).length === 2);

  // --- reading ---
  const zero = { txid: '0', seq: '0' };
  let b = await feed.read('users', zero, 10);
  check('read returns pre-existing rows first', b.rows.length === 2 && b.rows[0].user_id === 'OLD_1', JSON.stringify(b.rows.map(r => r.user_id)));
  const r0 = b.rows[0];
  check('rows carry _op, _key and change_seq', r0._op === 'u' && r0._key === 'OLD_1' && typeof r0.change_seq === 'number');
  check('JSON columns are JSON strings', typeof r0.personal_info === 'string' && JSON.parse(r0.personal_info).firstName === 'Old');
  check('timestamps are ISO-8601 UTC', /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/.test(r0.created_at), r0.created_at);
  check('feed columns are not exported', !('change_txid' in r0) && !('_txid' in r0));
  check('cursor is <txid>.<seq>', /^0\.\d+$/.test(b.cursor), b.cursor);

  await db.run(`INSERT INTO users (user_id, personal_info, visitor_profile)
                VALUES ('NEW_1', '{}', '{}'), ('NEW_2', '{}', '{}'), ('NEW_3', '{}', '{}')`);
  const after = { txid: b.cursor.split('.')[0], seq: b.cursor.split('.')[1] };
  b = await feed.read('users', after, 2);
  check('new rows follow the cursor, limit respected', b.rows.length === 2 && b.rows[0].user_id === 'NEW_1' && b.more === true, JSON.stringify(b.rows.map(r => r.user_id)));

  await db.run(`INSERT INTO weather_data (weather_date, condition, temperature, humidity, wind_speed, visibility, uv_index)
                VALUES ('2026-10-15', 'sunny', 75, 40, 5, 10, 6)`);
  const w = (await feed.read('weather_data', zero, 10)).rows[0];
  check('dates are YYYY-MM-DD', w && w.weather_date === '2026-10-15', w && w.weather_date);

  // --- the horizon: nothing past a running transaction is exported ---
  const blocker = await db.pool.connect();
  await blocker.query('BEGIN');
  await blocker.query(`INSERT INTO users (user_id, personal_info, visitor_profile) VALUES ('SLOW', '{}', '{}')`);
  await db.run(`INSERT INTO users (user_id, personal_info, visitor_profile) VALUES ('FAST', '{}', '{}')`);
  let ids = (await feed.read('users', zero, 10)).rows.map(r => r.user_id);
  check('a later commit waits behind an open transaction', !ids.includes('SLOW') && !ids.includes('FAST'), JSON.stringify(ids));
  await blocker.query('COMMIT');
  blocker.release();
  ids = (await feed.read('users', zero, 10)).rows.map(r => r.user_id);
  check('both appear once the transaction commits', ids.includes('SLOW') && ids.includes('FAST'), JSON.stringify(ids));

  // --- updates produce a new version ---
  const before = (await db.one("SELECT change_seq FROM users WHERE user_id = 'OLD_1'")).change_seq;
  await db.run("UPDATE users SET is_active = true WHERE user_id = 'OLD_1'");
  const v2 = await db.one("SELECT change_seq FROM users WHERE user_id = 'OLD_1'");
  check('an update takes a larger change_seq', v2.change_seq > before);

  // --- deletes become tombstones on state tables ---
  await db.run(`INSERT INTO visits (visit_id, user_id, visit_date) VALUES ('V1', 'NEW_1', '2026-10-15')`);
  await db.run(`INSERT INTO active_visitor_positions (user_id, visit_id, current_area, visit_started_at)
                VALUES ('NEW_1', 'V1', 'Entrance Gates', now())`);
  let pos = (await feed.read('active_visitor_positions', zero, 10)).rows;
  check('a state row is exported as an upsert', pos.length === 1 && pos[0]._op === 'u' && pos[0].current_area === 'Entrance Gates');
  const posCursor = { txid: '0', seq: String(pos[0].change_seq - 1) };
  await db.removeActiveVisitors(['NEW_1']);
  // The row is gone, so only its tombstone remains: the net effect is a delete.
  pos = (await feed.read('active_visitor_positions', zero, 10)).rows;
  check('a deleted row leaves only its tombstone', pos.length === 1 && pos[0]._op === 'd', JSON.stringify(pos.map(p => p._op)));
  check('tombstone carries the key only', pos[0] && pos[0].user_id === 'NEW_1' && pos[0]._key === 'NEW_1' && pos[0].current_area === null);
  check('tombstone sorts after the version it deletes', pos[0].change_seq > Number(posCursor.seq) + 1);
  await db.setOperationalState('processingSpeed', 'Adventure Land', { factor: 1.5 });
  const opsBefore = (await feed.read('park_operational_state', zero, 10)).rows;
  await db.run("DELETE FROM park_operational_state");
  const ops = (await feed.read('park_operational_state', zero, 10)).rows;
  check('composite key joined with |', opsBefore.length === 1 && opsBefore[0]._key === 'processingSpeed|Adventure Land' && ops.length === 1 && ops[0]._op === 'd' && ops[0]._key === opsBefore[0]._key, JSON.stringify(ops));

  // --- consumer loop: next / lease / commit ---
  const first = await feed.next('cdf', 3);
  check('next returns a batch with table, topic and cursor', first && first.table && first.topic === first.table.replace(/_/g, '-') && first.cursor, JSON.stringify(first && { t: first.table, c: first.cursor }));
  const second = await feed.next('cdf', 3);
  check('a leased table is not handed out twice', second && second.table !== first.table, JSON.stringify(second && second.table));
  const c1 = await feed.commit('cdf', first.table, first.cursor);
  check('commit advances', c1.advanced === true);
  const again = await feed.commit('cdf', first.table, first.cursor);
  check('repeat commit is a harmless no-op', again.advanced === false);
  await feed.commit('cdf', second.table, second.cursor);

  // Drain everything.
  let batches = 0, rows = 0, next;
  while ((next = await feed.next('cdf', 10)) && batches < 100) {
    batches++; rows += next.rows.length;
    await feed.commit('cdf', next.table, next.cursor);
  }
  check('the feed drains to nothing', next === null && batches > 0, `batches=${batches}`);
  const status = await feed.status('cdf');
  check('status reports caught up', status.caughtUp === true, JSON.stringify(status.tables.filter(t => !t.caughtUp)));

  await db.run(`INSERT INTO users (user_id, personal_info, visitor_profile) VALUES ('LATE', '{}', '{}')`);
  next = await feed.next('cdf', 10);
  check('new writes reach a caught-up consumer', next && next.table === 'users' && next.rows.length === 1 && next.rows[0].user_id === 'LATE');
  // Not committed: after the lease lapses it is handed out again.
  await db.run("UPDATE change_feed_consumers SET lease_until = now() - interval '1 second' WHERE consumer = 'cdf'");
  const redelivered = await feed.next('cdf', 10);
  check('an uncommitted batch is redelivered after its lease', redelivered && redelivered.rows[0].user_id === 'LATE');
  await feed.commit('cdf', redelivered.table, redelivered.cursor);

  const reset = await feed.reset('cdf', 'users');
  check('reset rewinds one table', reset.reset === 1 && (await feed.next('cdf', 100)).rows.length >= 7);
  await feed.reset('cdf');
  check('consumers are independent', (await feed.status('other')).caughtUp === false);

  // --- tokens ---
  const auth = new Auth({ enabled: true, appToken: 'app-secret', ingestToken: 'ingest-secret' });
  check('app token opens app scope', auth.check('app', { authorization: 'Bearer app-secret' }).ok);
  check('ingest token does not open app scope', auth.check('app', { authorization: 'Bearer ingest-secret' }).status === 401);
  check('app token does not open ingest scope', auth.check('ingest', { authorization: 'Bearer app-secret' }).status === 401);
  check('X-Generator-Token header accepted', auth.check('ingest', { 'x-generator-token': 'ingest-secret' }).ok);
  check('missing token refused', auth.check('ingest', {}).status === 401);
  const unset = new Auth({ enabled: true, appToken: 'x', ingestToken: '' });
  check('an unset scope fails closed (503)', unset.check('ingest', { authorization: 'Bearer ' }).status === 503);
  check('GENERATOR_AUTH=off opens everything', new Auth({ enabled: false }).check('app', {}).ok);

  // --- the warehouse reader ---
  const warehouse = new WarehouseReader({ db, maxRows: 3, timeoutMs: 5000 });
  const setupReader = await warehouse.ensure();
  check('reader role is set up', setupReader.ok === true, setupReader.error);
  check('ensure is idempotent for the reader', (await warehouse.ensure()).ok === true);
  const q = await warehouse.query("SELECT user_id FROM users WHERE user_id LIKE 'OLD_%' ORDER BY user_id;");
  check('reader runs a SELECT', q.rows.length === 2 && q.rows[0].user_id === 'OLD_1' && q.truncated === false);
  const n = await warehouse.query('SELECT count(*) AS n FROM users');
  check('reader returns bigint as a number', typeof n.rows[0].n === 'number');
  check('reader truncates past maxRows', (await warehouse.query('SELECT generate_series(1, 10) AS i')).truncated === true);
  const refused = async (sql) => { try { await warehouse.query(sql); return null; } catch (e) { return e; } };
  let e = await refused("DELETE FROM users");
  check('reader refuses a non-SELECT', e && e.status === 400);
  e = await refused("SELECT 1; DELETE FROM users");
  check('reader refuses a second statement', e && e.status === 400 && (await db.many('SELECT 1 FROM users')).length >= 2, e && e.message);
  e = await refused("WITH d AS (DELETE FROM users RETURNING 1) SELECT * FROM d");
  check('reader cannot write through a CTE', e && e.status === 400 && (await db.many('SELECT 1 FROM users')).length >= 2, e && e.message);
  e = await refused('SELECT * FROM change_feed_consumers');
  check('reader sees only feed tables', e && /permission denied/.test(e.message), e && e.message);
  e = await refused("SELECT pg_read_file('/etc/hostname')");
  check('reader has no file functions', e && /permission denied/.test(e.message), e && e.message);
  e = await refused('SELECT pg_sleep(10)');
  check('reader times out', e && /timeout|cancel/i.test(e.message), e && e.message);

  // --- over HTTP ---
  const app = express();
  app.use(express.json());
  app.use('/api/export', auth.require('ingest'), buildExportRouter({ feed, warehouse }));
  app.use('/api/live', auth.require('app'), (req, res) => res.json({ live: true }));
  const server = http.createServer(app);
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const get = (p, token, method = 'GET') => fetch(base + p, { method, headers: token ? { Authorization: `Bearer ${token}` } : {} });

  check('export without a token is 401', (await get('/api/export/tables')).status === 401);
  check('export with the app token is 401', (await get('/api/export/tables', 'app-secret')).status === 401);
  check('live with the ingest token is 401', (await get('/api/live/x', 'ingest-secret')).status === 401);
  check('live with the app token is 200', (await get('/api/live/x', 'app-secret')).status === 200);
  const tables = await (await get('/api/export/tables', 'ingest-secret')).json();
  check('tables lists every feed table', tables.tables.length === FEED_TABLES.length);
  check('consumer is validated', (await get('/api/export/next?consumer=bad%20name', 'ingest-secret')).status === 400);

  const res = await get('/api/export/next?consumer=http&limit=5', 'ingest-secret');
  const body = await res.json();
  const h = (n) => res.headers.get(n);
  check('next: 200 with batch headers', res.status === 200 && h('x-export-table') && h('x-export-topic') && /^\d+\.\d+$/.test(h('x-export-cursor')) && Number(h('x-export-count')) === body.length);
  const commit = await get(`/api/export/commit?consumer=http&table=${h('x-export-table')}&cursor=${h('x-export-cursor')}`, 'ingest-secret', 'POST');
  check('commit over HTTP advances', commit.status === 200 && (await commit.json()).advanced === true);
  check('bad cursor is 400', (await get('/api/export/commit?consumer=http&table=users&cursor=nope', 'ingest-secret', 'POST')).status === 400);
  check('unknown table is 404', (await get('/api/export/tables/nope', 'ingest-secret')).status === 404);
  let drained;
  for (let i = 0; i < 100; i++) {
    const r = await get('/api/export/next?consumer=http&limit=20', 'ingest-secret');
    if (r.status === 204) { drained = true; break; }
    await r.json();
    await get(`/api/export/commit?consumer=http&table=${r.headers.get('x-export-table')}&cursor=${r.headers.get('x-export-cursor')}`, 'ingest-secret', 'POST');
  }
  check('next answers 204 when caught up', drained === true);

  const post = (p, token, body) => fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) });
  check('query without a token is 401', (await post('/api/export/query', null, { sql: 'SELECT 1' })).status === 401);
  check('query with the app token is 401', (await post('/api/export/query', 'app-secret', { sql: 'SELECT 1' })).status === 401);
  const qr = await post('/api/export/query', 'ingest-secret', { sql: 'SELECT 1 AS one' });
  check('query answers rows', qr.status === 200 && (await qr.json()).rows[0].one === 1);
  check('a bad statement is 400', (await post('/api/export/query', 'ingest-secret', { sql: 'SELECT nope FROM users' })).status === 400);

  server.close();
  await warehouse.close();
  await db.close();
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail === 0 ? 0 : 1);
})().catch(e => { console.error('\nFATAL:', e.message, '\n', e.stack); process.exit(1); });
