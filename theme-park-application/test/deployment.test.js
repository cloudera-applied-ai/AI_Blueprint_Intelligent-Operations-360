'use strict';

/**
 * Deployment settings suite: the generator settings entered on the Settings
 * page, the analytics backend that reads through the generator, and the mock
 * Cloudera connectors.
 *
 * No database or generator: the generator is a local fake.
 */

process.env.NODE_ENV = 'production';
for (const name of ['GENERATOR_URL', 'GENERATOR_TOKEN', 'GENERATOR_INGEST_TOKEN', 'AGENT_DRY_RUN']) {
  process.env[name] = '';
}

require('../server/config');

const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const express = require('express');
const { DeploymentSettings } = require('../server/services/deployment-settings');
const { GeneratorBackend, QueryEngine } = require('../server/db/query-engine');
const { ClouderaPlatform } = require('../server/services/cloudera-platform');
const { GeneratorClient } = require('../server/services/generator-client');
const { buildRouter } = require('../server/routes');

let pass = 0;
let fail = 0;

function check(name, cond, extra = '') {
  if (cond) { pass += 1; console.log(`  ok   ${name}${extra ? `  (${extra})` : ''}`); }
  else { fail += 1; console.log(`  FAIL ${name}  ${extra}`); }
}

function section(title) {
  console.log(`\n${title}`);
}

const APP_TOKEN = 'app-token-0123456789abcdef';
const INGEST_TOKEN = 'ingest-token-0123456789abcd';

const queries = [];

function fakeGenerator() {
  const server = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/api/live/state') {
      if (req.headers.authorization !== `Bearer ${APP_TOKEN}`) { res.statusCode = 401; return res.end('{"error":"bad token"}'); }
      return res.end('{"activeVisitors":1}');
    }
    if (req.url === '/api/export/tables') {
      if (req.headers['x-generator-token'] !== INGEST_TOKEN || req.headers.authorization) {
        res.statusCode = 401; return res.end('{"error":"bad token"}');
      }
      return res.end('{"tables":[{"table":"users"},{"table":"visits"}]}');
    }
    if (req.url === '/api/export/query' && req.method === 'POST') {
      if (req.headers.authorization !== `Bearer ${INGEST_TOKEN}`) { res.statusCode = 401; return res.end('{"error":"bad token"}'); }
      let body = '';
      req.on('data', (c) => { body += c; });
      return req.on('end', () => {
        const { sql } = JSON.parse(body);
        queries.push(sql);
        if (/nope/.test(sql)) { res.statusCode = 400; return res.end('{"error":"column \\"nope\\" does not exist"}'); }
        if (/UNION ALL/.test(sql)) {
          return res.end(JSON.stringify({ rows: [
            { stream: 'movements', n: 900, latest: new Date(Date.now() - 20_000).toISOString() },
            { stream: 'iot_readings', n: 600, latest: new Date(Date.now() - 5_000).toISOString() },
          ] }));
        }
        return res.end('{"rows":[{"n":64}],"truncated":false}');
      });
    }
    res.statusCode = 404;
    return res.end('{}');
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

async function call(base, method, url, body, headers = {}) {
  const res = await fetch(`${base}${url}`, {
    method,
    headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { json = { text }; }
  return { status: res.status, body: json, headers: res.headers };
}

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deploy-settings-'));
  const file = path.join(dir, 'state', 'settings.json');
  const gen = await fakeGenerator();
  const genUrl = `http://127.0.0.1:${gen.address().port}`;

  section('Settings');
  const empty = new DeploymentSettings({ file, env: {} });
  check('with nothing saved the generator settings are missing', empty.missing().join(',') === 'GENERATOR_URL,GENERATOR_TOKEN,GENERATOR_INGEST_TOKEN', empty.missing().join(','));
  check('agents default to observe-only', empty.get('AGENT_DRY_RUN') === 'true');
  check('no Cloudera setting is asked for', !empty.view().fields.some((f) => /CDP|KAFKA|CDE|IMPALA/.test(f.key)));
  const fromEnv = new DeploymentSettings({ file, env: { GENERATOR_URL: 'https://env.example' } });
  check('an environment variable is the fallback', fromEnv.get('GENERATOR_URL') === 'https://env.example'
    && fromEnv.view().fields.find((f) => f.key === 'GENERATOR_URL').source === 'environment');

  const store = new DeploymentSettings({ file, env: { GENERATOR_URL: 'https://env.example' } });
  const changes = [];
  store.onChange((keys) => changes.push(keys));
  const view = store.save({ values: {
    GENERATOR_URL: `${genUrl}/`, GENERATOR_TOKEN: APP_TOKEN, GENERATOR_INGEST_TOKEN: INGEST_TOKEN, AGENT_DRY_RUN: 'false',
  } });
  check('a saved value wins over the environment', store.get('GENERATOR_URL') === genUrl);
  check('a trailing slash is dropped from URLs', store.get('GENERATOR_URL') === genUrl);
  check('nothing is missing after a full save', view.missing.length === 0);
  check('the file is written with mode 0600', (fs.statSync(file).mode & 0o777) === 0o600);
  const text = JSON.stringify(view);
  check('the view carries no secret', ![APP_TOKEN, INGEST_TOKEN].some((v) => text.includes(v)));
  const key = view.fields.find((f) => f.key === 'GENERATOR_INGEST_TOKEN');
  check('a secret shows only that it is set and its last four characters', key.set && key.hint === '...abcd' && !('value' in key));
  check('listeners hear which settings changed', changes[0]?.includes('GENERATOR_URL') && changes[0]?.includes('AGENT_DRY_RUN'));

  store.save({ values: { GENERATOR_TOKEN: '', AGENT_DRY_RUN: 'true' } });
  check('a blank secret keeps the saved one', store.get('GENERATOR_TOKEN') === APP_TOKEN);
  check('only what changed is reported', changes[1]?.length === 1 && changes[1][0] === 'AGENT_DRY_RUN');
  let err = (() => { try { store.merge({ values: { GENERATOR_URL: 'https://elsewhere.example' } }); return null; } catch (e) { return e; } })();
  check('the generator tokens are not sent to a new URL', err?.status === 400 && /again/.test(err.message));
  check('a new URL with both tokens re-entered is accepted', store.merge({ values: {
    GENERATOR_URL: 'https://elsewhere.example', GENERATOR_TOKEN: APP_TOKEN, GENERATOR_INGEST_TOKEN: INGEST_TOKEN,
  } }).GENERATOR_URL === 'https://elsewhere.example');
  err = (() => { try { store.merge({ values: { GENERATOR_URL: 'not a url' } }); return null; } catch (e) { return e; } })();
  check('a malformed URL is refused', err?.status === 400);
  err = (() => { try { store.merge({ values: { IMPALA_WAREHOUSE: 'x' } }); return null; } catch (e) { return e; } })();
  check('a removed setting is refused', err?.status === 400);
  check('clear removes a saved secret', store.merge({ clear: ['GENERATOR_TOKEN'] }).GENERATOR_TOKEN === undefined);
  check('a fresh load reads the file', new DeploymentSettings({ file, env: {} }).get('GENERATOR_URL') === genUrl);

  section('Analytics through the generator');
  let target = { baseUrl: genUrl, token: INGEST_TOKEN };
  const backend = new GeneratorBackend(() => target);
  const rows = await backend.query('SELECT COUNT(*) AS n FROM iot_devices');
  check('a statement goes to /api/export/query with the ingest token', rows[0]?.n === 64 && queries.at(-1) === 'SELECT COUNT(*) AS n FROM iot_devices');
  err = await backend.query('SELECT nope').then(() => null, (e) => e);
  check('a bad statement reports the generator\'s error', err && /nope/.test(err.message));
  target = { baseUrl: genUrl, token: 'wrong' };
  err = await backend.query('SELECT 1').then(() => null, (e) => e);
  check('a refused token says where to fix it', err?.code === 'NOT_CONFIGURED' && /Settings/.test(err.message));
  target = { baseUrl: genUrl, token: '' };
  err = await backend.query('SELECT 1').then(() => null, (e) => e);
  check('no token is not configured, not a failure', err?.code === 'NOT_CONFIGURED' && err.status === 503);
  target = { baseUrl: genUrl, token: INGEST_TOKEN };
  const engine = new QueryEngine({ generatorTarget: () => target });
  process.env.QUERY_ENGINE = 'generator';
  require('../server/config').query.engine = 'generator';
  await engine.connect();
  check('the engine selects the generator backend with the postgres dialect', engine.source === 'generator' && engine.engineName === 'postgres');

  section('Mock Cloudera connectors');
  const platform = new ClouderaPlatform({ engine });
  const st = await platform.status();
  check('every connector reports', ['dataflow', 'kafka', 'spark', 'iceberg', 'impala', 'cai'].every((k) => st.connectors.some((c) => c.key === k)));
  check('throughput comes from the rows that arrived', st.throughput.rows === 1500 && st.throughput.perMinute === 100, JSON.stringify(st.throughput));
  check('arriving data shows live', st.status === 'live' && st.connectors.every((c) => c.status === 'live'));
  check('freshness is the newest arrival', st.freshness.lagSeconds >= 4 && st.freshness.lagSeconds < 15, String(st.freshness.lagSeconds));
  check('the counts are one portable query', /UNION ALL/.test(queries.at(-1)) && /CAST\('/.test(queries.at(-1)) && !/interval/i.test(queries.at(-1)));
  const kafka = st.connectors.find((c) => c.key === 'kafka');
  check('topics carry their per-minute rate', kafka.topics.find((t) => t.topic === 'themepark.movements').messagesPerMinute === 60);
  const quiet = new ClouderaPlatform({ engine: { query: async () => [], report: () => engine.report() } });
  check('no arrivals shows idle, not live', (await quiet.status()).status === 'idle');
  const broken = new ClouderaPlatform({ engine: { query: async () => { throw new Error('down'); }, report: () => engine.report() } });
  const bs = await broken.status();
  check('a failed count degrades instead of throwing', bs.status === 'degraded' && bs.error === 'down');

  section('HTTP');
  store.save({ values: { GENERATOR_TOKEN: APP_TOKEN } });
  const generator = new GeneratorClient(store.generator('http://localhost:1'));
  const failing = { query: async () => { throw new Error('generator said no'); }, report: () => engine.report() };
  const app = express();
  app.use(express.json());
  app.use(buildRouter({ engine: failing, generator, ai: {}, vector: {}, agents: {}, notifier: {}, deployment: store, platform }));
  // eslint-disable-next-line no-unused-vars
  app.use((e, rq, rs, _next) => rs.status(e.status || 500).json({ error: e.message }));
  const api = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const base = `http://127.0.0.1:${api.address().port}`;

  let r = await call(base, 'GET', '/api/settings/deployment');
  check('GET carries no secret', r.status === 200 && ![APP_TOKEN, INGEST_TOKEN].some((v) => JSON.stringify(r.body).includes(v)));
  r = await call(base, 'PUT', '/api/settings/deployment', { values: { AGENT_DRY_RUN: 'false' } }, { 'Sec-Fetch-Site': 'cross-site' });
  check('a cross-site change is refused', r.status === 403 && store.get('AGENT_DRY_RUN') === 'true');
  r = await call(base, 'PUT', '/api/settings/deployment', { values: { AGENT_DRY_RUN: 'false' } }, { 'Sec-Fetch-Site': 'same-origin' });
  check('a same-origin change is saved', r.status === 200 && store.get('AGENT_DRY_RUN') === 'false');
  r = await call(base, 'POST', '/api/settings/deployment/check', {});
  check('the check accepts the app token', r.body.generator?.ok === true, JSON.stringify(r.body.generator));
  check('the check sends only the ingest token to the feed', r.body.ingest?.ok === true && /2 tables/.test(r.body.ingest.detail),
    JSON.stringify(r.body.ingest));
  check('an analytics failure is reported, not thrown', r.status === 200 && r.body.analytics?.ok === false
    && /generator said no/.test(r.body.analytics.error));
  r = await call(base, 'GET', '/api/platform/status');
  check('the connectors are served', r.status === 200 && r.body.connectors.length === 6 && r.body.status === 'live');
  r = await call(base, 'POST', '/api/deploy/run', {});
  check('there is no deploy route', r.status === 404);

  api.close();
  gen.close();
  fs.rmSync(dir, { recursive: true, force: true });
  console.log(`\n${pass} passed, ${fail} failed\n`);
  process.exit(fail === 0 ? 0 : 1);
})().catch((e) => {
  console.error('\nFATAL:', e.message, '\n', e.stack);
  process.exit(1);
});
