'use strict';

// UTC before any Date exists — same reasoning as the generator: the two services
// compare timestamps, and a timezone mismatch silently shifts day boundaries.
process.env.TZ = 'UTC';

const os = require('os');
const path = require('path');

require('dotenv').config();

function int(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = parseInt(raw, 10);
  if (Number.isNaN(n)) throw new Error(`${name} must be an integer, got "${raw}"`);
  return n;
}

function bool(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  return raw === 'true' || raw === '1' || raw === 'yes';
}

/** The value of the first of these variables that is set, or ''. */
function firstOf(...names) {
  const name = names.find((n) => process.env[n]);
  return name ? process.env[name].trim() : '';
}

function list(name) {
  return (process.env[name] || '').split(',').map((s) => s.trim()).filter(Boolean);
}

const config = {
  env: process.env.NODE_ENV || 'development',

  server: {
    // A Cloudera AI application listens on CDSW_APP_PORT.
    port: int('CDSW_APP_PORT', int('CDSW_READONLY_PORT', int('PORT', 8300))),
    host: process.env.HOST || '0.0.0.0',
    corsOrigins: list('CORS_ORIGINS'),
  },

  /**
   * Where analytics SQL runs:
   *
   *   generator — the generator's read-only SQL endpoint (POST
   *               /api/export/query) with the ingest token from the Settings
   *               page. The default, and what Cloudera AI runs.
   *   postgres  — the generator's database directly (local development, tests)
   *
   * The Cloudera services (DataFlow, Kafka, Spark, Impala) are shown on the
   * Settings page with mock connectors; see server/services/cloudera-platform.js.
   */
  query: {
    engine: (process.env.QUERY_ENGINE || 'generator').toLowerCase(),
    timeoutMs: int('QUERY_TIMEOUT_MS', 60000),
    cacheTtlSeconds: int('QUERY_CACHE_TTL_S', 60),
  },

  // Postgres, for development query mode.
  postgres: {
    host: process.env.PGHOST || 'localhost',
    port: int('PGPORT', 5432),
    user: process.env.PGUSER || 'themepark',
    password: process.env.PGPASSWORD || 'themepark',
    database: process.env.PGDATABASE || 'themepark',
    max: int('PG_POOL_MAX', 10),
  },

  /** The Data Generator: live state, and the agent control plane. */
  generator: {
    baseUrl: process.env.GENERATOR_URL || 'http://localhost:8707',
    // The generator's app-scope token (its GENERATOR_TOKEN): live API, /ws and
    // the control plane. Added server-side; the browser never sees it.
    token: process.env.GENERATOR_TOKEN || '',
    timeoutMs: int('GENERATOR_TIMEOUT_MS', 10000),
  },


  ai: {
    // The provider, endpoint, model and key are chosen on the Settings page and
    // saved to this file (server/services/llm-settings.js). Until it exists,
    // the CLOUDERA_API_* variables below (or the OPENAI_* names they replaced)
    // and MISTRAL_API_KEY seed it, for local development with a .env.
    settingsFile: process.env.LLM_SETTINGS_FILE || path.join(os.homedir(), '.themepark', 'llm-settings.json'),
    endpoint: firstOf('CLOUDERA_API_BASE_URL', 'OPENAI_BASE_URL', 'OPENAI_ENDPOINT') || 'https://api.openai.com/v1',
    apiKey: firstOf('CLOUDERA_API_KEY', 'OPENAI_API_KEY'),
    model: firstOf('CLOUDERA_API_MODEL', 'OPENAI_MODEL') || 'gpt-4o',
    embeddingModel: firstOf('CLOUDERA_API_EMBEDDING_MODEL', 'OPENAI_EMBEDDING_MODEL') || 'text-embedding-3-small',
    maxTokens: int(process.env.CLOUDERA_API_MAX_TOKENS ? 'CLOUDERA_API_MAX_TOKENS' : 'OPENAI_MAX_TOKENS', 1500),
    cacheTtlSeconds: int('AI_CACHE_TTL_S', 300),
  },

  pinecone: {
    apiKey: process.env.PINECONE_API_KEY || '',
    indexName: process.env.PINECONE_INDEX_NAME || 'theme-park-analytics',
    // The original defaulted to 768 while using text-embedding-ada-002, which
    // emits 1536 — so every upsert against a correctly-sized index was rejected.
    // This default matches text-embedding-3-small.
    dimension: int('PINECONE_DIMENSION', 1536),
  },

  agents: {
    enabled: bool('AGENTS_ENABLED', true),
    intervalMs: int('AGENT_INTERVAL_MS', 300000),
    cooldownMs: int('AGENT_COOLDOWN_MS', 900000),
    dryRun: bool('AGENT_DRY_RUN', false),
  },

  // The agent harness (server/harness): orchestrator, specialists, policy.
  harness: {
    // Default mode for every specialist: autonomous | supervised | observe.
    // AGENT_DRY_RUN=true forces observe regardless.
    defaultMode: process.env.HARNESS_DEFAULT_MODE || 'supervised',
    // Specialists dispatched at once in a cycle.
    concurrency: int('HARNESS_CONCURRENCY', 3),
    // A specialist with no triggering light still patrols every N cycles.
    patrolEvery: int('HARNESS_PATROL_EVERY', 3),
    // LLM tool-calling budget per specialist run.
    maxSteps: int('HARNESS_MAX_STEPS', 6),
    maxTokensPerRun: int('HARNESS_MAX_TOKENS_PER_RUN', 12000),
    // Guardrails on executed actions.
    actionsPerAgentPerHour: int('HARNESS_ACTIONS_PER_AGENT_PER_HOUR', 6),
    targetCooldownMs: int('HARNESS_TARGET_COOLDOWN_MS', int('AGENT_COOLDOWN_MS', 900000)),
    approvalTtlMs: int('HARNESS_APPROVAL_TTL_MS', 3_600_000),
    // Append-only JSONL audit trail; empty keeps everything in memory.
    logDir: process.env.HARNESS_LOG_DIR || '',
    // false = rules only, even when an LLM is configured.
    useLlm: bool('HARNESS_USE_LLM', true),
  },

  notifications: {
    slackToken: process.env.SLACK_BOT_TOKEN || '',
    slackChannel: process.env.SLACK_CHANNEL || '',
    smtpUrl: process.env.SMTP_URL || '',
    emailFrom: process.env.EMAIL_FROM || '',
    emailTo: list('EMAIL_TO'),
  },
};

module.exports = config;
