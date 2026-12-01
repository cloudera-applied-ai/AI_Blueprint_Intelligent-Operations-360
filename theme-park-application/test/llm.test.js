'use strict';

/**
 * LLM settings suite: providers chosen on the Settings page, saved on disk,
 * applied without a restart, and keys that never come back out.
 *
 * Runs against a local fake of the OpenAI-compatible /chat/completions API that
 * Cloudera AI Inference and Mistral AI both speak. No database or network.
 */

// Only what this suite sets may seed the settings.
for (const name of ['CLOUDERA_API_KEY', 'CLOUDERA_API_BASE_URL', 'CLOUDERA_API_MODEL', 'OPENAI_API_KEY',
  'OPENAI_BASE_URL', 'OPENAI_ENDPOINT', 'OPENAI_MODEL', 'MISTRAL_API_KEY']) {
  process.env[name] = '';
}
// As deployed: development also accepts same-site settings changes.
process.env.NODE_ENV = 'production';

require('../server/config');

const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const express = require('express');
const { LlmSettings } = require('../server/services/llm-settings');
const { AiService } = require('../server/services/ai-service');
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

const GOOD_KEY = 'good-key-1234567890';
const seen = [];

/** A fake provider: answers with text, or with a tool call when tools are offered. */
function fakeProvider() {
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const json = body ? JSON.parse(body) : {};
      seen.push({ path: req.url, auth: req.headers.authorization, body: json });
      res.setHeader('Content-Type', 'application/json');
      if (req.headers.authorization !== `Bearer ${GOOD_KEY}`) {
        res.statusCode = 401;
        return res.end(JSON.stringify({ message: 'Unauthorized' }));
      }
      if (req.url !== '/v1/chat/completions') {
        res.statusCode = 404;
        return res.end('{}');
      }
      const lastTool = json.messages.at(-1)?.role === 'tool';
      const message = json.tools && !lastTool
        ? { role: 'assistant', content: '', tool_calls: [{ id: 'abc123def', type: 'function', function: { name: 'look', arguments: '{}' } }] }
        : { role: 'assistant', content: 'ready' };
      return res.end(JSON.stringify({
        model: json.model, choices: [{ message }], usage: { prompt_tokens: 7, completion_tokens: 2 },
      }));
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

async function call(base, method, url, body, headers = {}) {
  const res = await fetch(`${base}${url}`, {
    method,
    headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, body: await res.json() };
}

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'llm-settings-'));
  const file = path.join(dir, 'nested', 'llm-settings.json');
  const provider = await fakeProvider();
  const fakeUrl = `http://127.0.0.1:${provider.address().port}/v1`;

  section('Defaults and seeding');
  const empty = new LlmSettings({ file, env: {} });
  check('with no file and no environment the LLM is off', empty.view().provider === 'none' && empty.active() === null);
  const ai = new AiService({ settings: empty });
  ai.initialize();
  let err = await ai.complete([{ role: 'user', content: 'hi' }]).catch((e) => e);
  check('an unconfigured LLM answers 503', err.status === 503 && !ai.isConfigured());

  const seeded = new LlmSettings({ file, env: { MISTRAL_API_KEY: GOOD_KEY } });
  const seededActive = seeded.active();
  check('MISTRAL_API_KEY seeds the Mistral provider', seeded.view().provider === 'mistral' && seeded.view().source === 'environment');
  check('Mistral defaults to its own endpoint and model',
    seededActive.endpoint === 'https://api.mistral.ai/v1' && seededActive.model === 'mistral-large-latest'
    && seededActive.embeddingModel === 'mistral-embed');

  section('Saving');
  const store = new LlmSettings({ file, env: {} });
  ai.settings = store;
  const view = ai.saveSettings({ provider: 'mistral', mistral: { apiKey: GOOD_KEY, baseUrl: `${fakeUrl}/` } });
  check('saving switches the running service over', ai.isConfigured() && ai.report().provider === 'mistral'
    && ai.model === 'mistral-large-latest');
  check('a trailing slash is dropped from the base URL', ai.report().endpoint === fakeUrl);
  check('the file is written with mode 0600', (fs.statSync(file).mode & 0o777) === 0o600);
  check('the view never carries the key', !JSON.stringify(view).includes(GOOD_KEY));
  check('the view shows the last four characters', view.providers.mistral.apiKeySet && view.providers.mistral.apiKeyHint === '...7890');
  check('a fresh load reads the saved file', new LlmSettings({ file, env: { MISTRAL_API_KEY: 'other-key-000000' } }).active().apiKey === GOOD_KEY);

  section('Requests');
  const reply = await ai.complete([{ role: 'user', content: 'hi' }]);
  const req = seen.at(-1);
  check('a completion goes to the saved endpoint with the key', req.path === '/v1/chat/completions' && req.auth === `Bearer ${GOOD_KEY}`);
  check('the request names the model', req.body.model === 'mistral-large-latest' && reply.content === 'ready');
  const tools = [{ type: 'function', function: { name: 'look', description: 'look', parameters: { type: 'object', properties: {} } } }];
  const step = await ai.complete([{ role: 'user', content: 'act' }], { tools });
  check('tool calls come back in the OpenAI shape', step.toolCalls[0]?.function?.name === 'look' && seen.at(-1).body.tool_choice === 'auto');
  const after = await ai.complete([
    { role: 'user', content: 'act' },
    { role: 'assistant', content: null, tool_calls: step.toolCalls },
    { role: 'tool', tool_call_id: step.toolCalls[0].id, content: '{}' },
  ], { tools });
  check('a tool result round trip ends in text', after.content === 'ready');
  check('usage is counted', ai.report().tokensIn === 21 && ai.report().calls === 3);

  section('Validation');
  ai.saveSettings({ mistral: { model: 'mistral-small-latest' } });
  check('a blank key field keeps the saved key', ai.report().model === 'mistral-small-latest' && store.active().apiKey === GOOD_KEY);
  err = (() => { try { store.merge({ mistral: { baseUrl: 'https://elsewhere.example/v1' } }); return null; } catch (e) { return e; } })();
  check('a saved key is not sent to a new base URL', err?.status === 400 && /enter the API key again/.test(err.message));
  check('a new base URL with the key re-entered is accepted',
    store.merge({ mistral: { baseUrl: 'https://elsewhere.example/v1', apiKey: GOOD_KEY } }).mistral.baseUrl === 'https://elsewhere.example/v1');
  err = (() => { try { store.save({ provider: 'cloudera', cloudera: { apiKey: GOOD_KEY, baseUrl: fakeUrl } }); return null; } catch (e) { return e; } })();
  check('Cloudera AI Inference needs a model', err?.status === 400 && /needs model/.test(err.message));
  check('a refused save changes nothing', ai.report().provider === 'mistral' && store.view().provider === 'mistral');
  err = (() => { try { store.merge({ provider: 'openai' }); return null; } catch (e) { return e; } })();
  check('an unknown provider is refused', err?.status === 400);
  err = (() => { try { store.merge({ cloudera: { baseUrl: 'ftp://x', apiKey: GOOD_KEY } }); return null; } catch (e) { return e; } })();
  check('a non-http base URL is refused', err?.status === 400);

  section('Test connection');
  const ok = await ai.testSettings({ provider: 'cloudera', cloudera: { apiKey: GOOD_KEY, baseUrl: fakeUrl, model: 'meta/llama-3.1-8b-instruct' } });
  check('an unsaved Cloudera configuration can be tried', ok.ok && ok.model === 'meta/llama-3.1-8b-instruct' && ok.reply === 'ready');
  check('trying does not save', store.view().provider === 'mistral' && !store.view().providers.cloudera.apiKeySet);
  const bad = await ai.testSettings({ provider: 'cloudera', cloudera: { apiKey: 'wrong-key-000000', baseUrl: fakeUrl, model: 'm' } });
  check('a rejected key is reported', !bad.ok && /401/.test(bad.error));
  check('trying does not touch the service counters', ai.report().calls === 3);

  section('HTTP');
  const app = express();
  app.use(express.json());
  app.use(buildRouter({ engine: {}, generator: {}, ai, vector: {}, agents: {}, notifier: {} }));
  // eslint-disable-next-line no-unused-vars
  app.use((e, rq, rs, _next) => rs.status(e.status || 500).json({ error: e.message }));
  const api = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const base = `http://127.0.0.1:${api.address().port}`;

  let r = await call(base, 'GET', '/api/ai/settings');
  check('GET /api/ai/settings has no key', r.status === 200 && r.body.provider === 'mistral' && !JSON.stringify(r.body).includes(GOOD_KEY));
  r = await call(base, 'PUT', '/api/ai/settings', { provider: 'none' }, { 'Sec-Fetch-Site': 'cross-site' });
  check('a cross-site change is refused', r.status === 403 && ai.isConfigured());
  r = await call(base, 'PUT', '/api/ai/settings', { provider: 'none' }, { 'Sec-Fetch-Site': 'same-site' });
  check('a same-site change is refused outside development', r.status === 403);
  r = await call(base, 'POST', '/api/ai/settings/test', { mistral: { baseUrl: 'https://elsewhere.example/v1' } });
  check('a test cannot send the saved key elsewhere', r.status === 400);
  r = await call(base, 'PUT', '/api/ai/settings', { provider: 'none' }, { 'Sec-Fetch-Site': 'same-origin' });
  check('Off switches the LLM off', r.status === 200 && !ai.isConfigured() && r.body.status.provider === 'none');
  check('Off keeps the saved keys', r.body.settings.providers.mistral.apiKeySet);
  r = await call(base, 'PUT', '/api/ai/settings', { provider: 'mistral', mistral: { clearApiKey: true } });
  check('a provider without a key cannot be switched on', r.status === 400 && /needs API key/.test(r.body.error));

  api.close();
  provider.close();
  fs.rmSync(dir, { recursive: true, force: true });
  console.log(`\n${pass} passed, ${fail} failed\n`);
  process.exit(fail === 0 ? 0 : 1);
})().catch((e) => {
  console.error('\nFATAL:', e.message, '\n', e.stack);
  process.exit(1);
});
