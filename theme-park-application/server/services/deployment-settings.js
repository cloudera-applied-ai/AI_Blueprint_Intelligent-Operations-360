'use strict';

/**
 * Deployment settings, entered on the Settings page and kept on disk.
 *
 * The generator's URL and two tokens, and whether agents may act. The server
 * saves them to SETTINGS_FILE (default ~/.themepark/settings.json, inside the
 * Cloudera AI project). A saved value wins; an environment variable of the
 * same name is the fallback, for local development.
 *
 * The Cloudera services the architecture names (DataFlow, Kafka, Spark,
 * Iceberg, Impala) have no settings: they are mock connectors
 * (server/services/cloudera-platform.js).
 *
 * Secrets (the generator's tokens) go in and never come back out: the browser
 * learns only whether one is saved and its last four characters. The file is
 * mode 0600.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const FILE = process.env.THEMEPARK_SETTINGS_FILE || path.join(os.homedir(), '.themepark', 'settings.json');

/** Every setting, in the order the page shows them. `required` is what the dashboard needs. */
const FIELDS = [
  { key: 'GENERATOR_URL', group: 'generator', label: 'Generator URL', kind: 'url', required: true,
    help: 'HTTPS URL of the data generator, e.g. https://generator.example.com' },
  { key: 'GENERATOR_TOKEN', group: 'generator', label: 'App token', secret: true, required: true,
    help: 'The generator\'s GENERATOR_TOKEN: live views, /ws and agent actions' },
  { key: 'GENERATOR_INGEST_TOKEN', group: 'generator', label: 'Ingest token', secret: true, required: true,
    help: 'The generator\'s GENERATOR_INGEST_TOKEN: the read-only data the analytics query' },
  { key: 'AGENT_DRY_RUN', group: 'agents', label: 'Agents observe only', kind: 'bool', default: 'true',
    help: 'On keeps every agent observe-only; off lets them act within the harness policy' },
];

const BY_KEY = Object.fromEntries(FIELDS.map((f) => [f.key, f]));

function settingsError(message) {
  return Object.assign(new Error(message), { status: 400 });
}

function hint(value) {
  return value && value.length >= 12 ? `...${value.slice(-4)}` : '';
}

function clean(field, raw) {
  let value = String(raw ?? '').trim();
  if (field.kind === 'bool') {
    if (value === '') return '';
    return ['true', '1', 'yes', 'on'].includes(value.toLowerCase()) ? 'true' : 'false';
  }
  if (field.kind === 'url' && value) {
    value = value.replace(/\/+$/, '');
    let parsed;
    try { parsed = new URL(value); } catch { throw settingsError(`${field.label}: "${raw}" is not a URL`); }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      throw settingsError(`${field.label} must be an http or https URL`);
    }
  }
  if (field.choices && !field.choices.includes(value)) {
    throw settingsError(`${field.label} must be one of ${field.choices.filter(Boolean).join(', ')}`);
  }
  return value;
}

class DeploymentSettings {
  constructor({ file = FILE, env = process.env } = {}) {
    this.file = file;
    this.env = env;
    this.listeners = [];
    this.loadError = null;
    this.updatedAt = null;
    this.saved = this.load();
  }

  load() {
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      const saved = {};
      for (const f of FIELDS) if (typeof raw[f.key] === 'string' && raw[f.key]) saved[f.key] = raw[f.key];
      this.updatedAt = raw.updatedAt || null;
      return saved;
    } catch (err) {
      if (err.code !== 'ENOENT') {
        this.loadError = `${this.file}: ${err.message}`;
        console.warn(`Warning: deployment settings unreadable (${this.loadError})`);
      }
      return {};
    }
  }

  /** The value in force: saved, else the environment, else the default. */
  get(key, saved = this.saved) {
    const f = BY_KEY[key];
    return saved[key] || (this.env[key] || '').trim() || f.default || '';
  }

  source(key) {
    if (this.saved[key]) return 'saved';
    if ((this.env[key] || '').trim()) return 'environment';
    return BY_KEY[key].default ? 'default' : 'unset';
  }

  /** Where the server sends the generator's live paths and agent actions. */
  generator(fallbackUrl) {
    return { baseUrl: this.get('GENERATOR_URL') || fallbackUrl, token: this.get('GENERATOR_TOKEN') };
  }

  /**
   * Merge a change from the browser into a copy of the saved values. A blank
   * secret keeps the saved one; `clear` lists keys to remove.
   */
  merge(patch = {}) {
    const next = { ...this.saved };
    const values = patch.values && typeof patch.values === 'object' ? patch.values : {};
    for (const [key, raw] of Object.entries(values)) {
      const f = BY_KEY[key];
      if (!f) throw settingsError(`unknown setting ${key}`);
      const value = clean(f, raw);
      if (f.secret && !value) continue;
      if (value) next[key] = value;
      else delete next[key];
    }
    for (const key of Array.isArray(patch.clear) ? patch.clear : []) {
      if (!BY_KEY[key]) throw settingsError(`unknown setting ${key}`);
      delete next[key];
    }
    // The generator's tokens only go to the URL they were entered for;
    // otherwise anyone with the page could send them to a server of their own.
    if (this.get('GENERATOR_URL', next) !== this.get('GENERATOR_URL')) {
      const stale = ['GENERATOR_TOKEN', 'GENERATOR_INGEST_TOKEN']
        .filter((k) => this.get(k, next) && !String(values[k] || '').trim());
      if (stale.length) {
        throw settingsError(`Enter the ${stale.map((k) => BY_KEY[k].label.toLowerCase()).join(' and ')} again to change the generator URL`);
      }
    }
    return next;
  }

  save(patch) {
    const next = this.merge(patch);
    const before = Object.fromEntries(FIELDS.map((f) => [f.key, this.get(f.key)]));
    const updatedAt = new Date().toISOString();
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify({ ...next, updatedAt }, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(tmp, this.file);
    this.saved = next;
    this.updatedAt = updatedAt;
    this.loadError = null;
    const changed = FIELDS.map((f) => f.key).filter((k) => this.get(k) !== before[k]);
    for (const fn of this.listeners) fn(changed, this);
    return this.view();
  }

  /** Called with the keys whose value in force changed, after every save. */
  onChange(fn) {
    this.listeners.push(fn);
  }

  /** Required settings with no value, by key. */
  missing(groups = null) {
    return FIELDS.filter((f) => f.required && (!groups || groups.includes(f.group)) && !this.get(f.key))
      .map((f) => f.key);
  }

  /** What the browser may see: everything but the secrets. */
  view() {
    return {
      fields: FIELDS.map((f) => {
        const value = this.get(f.key);
        return {
          key: f.key, group: f.group, label: f.label, help: f.help, kind: f.kind || 'text',
          required: Boolean(f.required), secret: Boolean(f.secret), choices: f.choices || null,
          default: f.default || '', source: this.source(f.key),
          ...(f.secret ? { set: Boolean(value), hint: hint(value) } : { value }),
        };
      }),
      missing: this.missing(),
      updatedAt: this.updatedAt,
      error: this.loadError,
    };
  }
}

module.exports = { DeploymentSettings, FIELDS };
