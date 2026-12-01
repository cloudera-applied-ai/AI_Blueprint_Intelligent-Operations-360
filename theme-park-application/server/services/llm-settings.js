'use strict';

/**
 * LLM provider settings, entered on the Settings page and kept on disk.
 *
 * The provider, endpoint, model and API key are not deployment settings: an
 * operator picks them in the browser and the server saves them to
 * LLM_SETTINGS_FILE (default ~/.themepark/llm-settings.json, which in Cloudera
 * AI is inside the project, so it survives restarts). The file is mode 0600 and
 * API keys never leave the server: the browser only learns whether one is set
 * and its last four characters.
 *
 * Until the file exists, the CLOUDERA_API_* / OPENAI_* and MISTRAL_* environment
 * variables seed it, so local development with a .env keeps working.
 */

const fs = require('fs');
const path = require('path');
const config = require('../config');

const PROVIDERS = {
  cloudera: {
    label: 'Cloudera AI Inference',
    baseUrl: '',
    model: '',
    embeddingModel: '',
  },
  mistral: {
    label: 'Mistral AI',
    baseUrl: 'https://api.mistral.ai/v1',
    model: 'mistral-large-latest',
    embeddingModel: 'mistral-embed',
    models: ['mistral-large-latest', 'mistral-medium-latest', 'mistral-small-latest'],
  },
};

const FIELDS = ['apiKey', 'baseUrl', 'model', 'embeddingModel'];

function blank() {
  return {
    provider: 'none',
    cloudera: { apiKey: '', baseUrl: '', model: '', embeddingModel: '' },
    mistral: { apiKey: '', baseUrl: '', model: '', embeddingModel: '' },
  };
}

/** What the environment says, for a deployment that has not saved settings yet. */
function fromEnvironment(env = process.env) {
  const s = blank();
  if (config.ai.apiKey) {
    s.cloudera = {
      apiKey: config.ai.apiKey,
      baseUrl: config.ai.endpoint,
      model: config.ai.model,
      embeddingModel: config.ai.embeddingModel,
    };
    s.provider = 'cloudera';
  }
  const mistralKey = (env.MISTRAL_API_KEY || '').trim();
  if (mistralKey) {
    s.mistral = {
      apiKey: mistralKey,
      baseUrl: (env.MISTRAL_BASE_URL || '').trim(),
      model: (env.MISTRAL_MODEL || '').trim(),
      embeddingModel: (env.MISTRAL_EMBEDDING_MODEL || '').trim(),
    };
    if (s.provider === 'none') s.provider = 'mistral';
  }
  return s;
}

function settingsError(message) {
  return Object.assign(new Error(message), { status: 400 });
}

function cleanUrl(value, provider) {
  const url = value.replace(/\/+$/, '');
  if (!url) return '';
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw settingsError(`${PROVIDERS[provider].label}: base URL "${value}" is not a URL`);
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw settingsError(`${PROVIDERS[provider].label}: base URL must be http or https`);
  }
  return url;
}

function hint(key) {
  return key && key.length >= 12 ? `...${key.slice(-4)}` : '';
}

class LlmSettings {
  constructor({ file = config.ai.settingsFile, env = process.env } = {}) {
    this.file = file;
    this.env = env;
    this.source = 'default';
    this.updatedAt = null;
    this.loadError = null;
    this.stored = this.load();
  }

  load() {
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      const s = blank();
      s.provider = PROVIDERS[raw.provider] ? raw.provider : 'none';
      for (const p of Object.keys(PROVIDERS)) {
        for (const f of FIELDS) s[p][f] = typeof raw[p]?.[f] === 'string' ? raw[p][f] : '';
      }
      this.source = 'saved';
      this.updatedAt = raw.updatedAt || null;
      return s;
    } catch (err) {
      if (err.code !== 'ENOENT') {
        this.loadError = `${this.file}: ${err.message}`;
        console.warn(`Warning: LLM settings unreadable (${this.loadError}); using the environment`);
      }
      const s = fromEnvironment(this.env);
      this.source = s.provider === 'none' ? 'default' : 'environment';
      return s;
    }
  }

  /**
   * Merge a change from the browser into a copy of the stored settings.
   * An empty or missing apiKey keeps the saved one; clearApiKey removes it.
   */
  merge(patch = {}) {
    const next = JSON.parse(JSON.stringify(this.stored));
    if (patch.provider !== undefined) {
      if (patch.provider !== 'none' && !PROVIDERS[patch.provider]) {
        throw settingsError(`unknown provider "${patch.provider}"`);
      }
      next.provider = patch.provider;
    }
    for (const p of Object.keys(PROVIDERS)) {
      const change = patch[p];
      if (!change || typeof change !== 'object') continue;
      for (const f of ['baseUrl', 'model', 'embeddingModel']) {
        if (typeof change[f] === 'string') next[p][f] = change[f].trim();
      }
      next[p].baseUrl = cleanUrl(next[p].baseUrl, p);
      const newKey = typeof change.apiKey === 'string' ? change.apiKey.trim() : '';
      if (change.clearApiKey) next[p].apiKey = '';
      else if (newKey) next[p].apiKey = newKey;
      // A saved key only goes to the endpoint it was saved for; otherwise
      // anyone with the page could send it to a server of their choosing.
      const endpoint = (s) => s[p].baseUrl || PROVIDERS[p].baseUrl;
      if (!newKey && next[p].apiKey && endpoint(next) !== endpoint(this.stored)) {
        throw settingsError(`${PROVIDERS[p].label}: enter the API key again to change the base URL`);
      }
    }
    return next;
  }

  /** The connection the AI service uses for these settings, or null for none. */
  static resolve(s) {
    if (!PROVIDERS[s.provider]) return null;
    const def = PROVIDERS[s.provider];
    const own = s[s.provider];
    const active = {
      provider: s.provider,
      label: def.label,
      endpoint: own.baseUrl || def.baseUrl,
      apiKey: own.apiKey,
      model: own.model || def.model,
      embeddingModel: own.embeddingModel || def.embeddingModel,
    };
    const missing = [
      !active.apiKey && 'API key',
      !active.endpoint && 'base URL',
      !active.model && 'model',
    ].filter(Boolean);
    if (missing.length) {
      throw settingsError(`${def.label} needs ${missing.join(', ')}`);
    }
    return active;
  }

  active() {
    try {
      return LlmSettings.resolve(this.stored);
    } catch (err) {
      console.warn(`Warning: LLM settings incomplete (${err.message}); the LLM is off`);
      return null;
    }
  }

  /** Validate, write the file, and return the connection to use. */
  save(patch) {
    const next = this.merge(patch);
    const active = LlmSettings.resolve(next);
    const updatedAt = new Date().toISOString();
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify({ ...next, updatedAt }, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(tmp, this.file);
    this.stored = next;
    this.source = 'saved';
    this.updatedAt = updatedAt;
    this.loadError = null;
    return active;
  }

  /** What the browser may see: everything but the keys. */
  view() {
    const providers = {};
    for (const [p, def] of Object.entries(PROVIDERS)) {
      const own = this.stored[p];
      providers[p] = {
        label: def.label,
        baseUrl: own.baseUrl,
        model: own.model,
        embeddingModel: own.embeddingModel,
        apiKeySet: Boolean(own.apiKey),
        apiKeyHint: hint(own.apiKey),
        defaults: { baseUrl: def.baseUrl, model: def.model, embeddingModel: def.embeddingModel },
        models: def.models || [],
      };
    }
    return {
      provider: this.stored.provider,
      providers,
      source: this.source,
      updatedAt: this.updatedAt,
      error: this.loadError,
    };
  }
}

module.exports = { LlmSettings, PROVIDERS };
