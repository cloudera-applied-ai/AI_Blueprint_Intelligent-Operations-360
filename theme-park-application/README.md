# Theme Park Application

Operations 360 for a theme park: a command center for safety, security,
maintenance and guest flow, incidents worked through playbooks with field
teams, an LLM shift handover, and autonomous agents, over data produced by the
[Theme Park Data Generator](../theme-park-data-generator). The Cloudera data
services it describes (NiFi, Kafka, Spark, Iceberg, Impala) are mock
connectors; the analytics read the generator's database through its read-only
SQL endpoint.

This is the consumer half of a two-service system. The generator simulates and
persists; this reads, analyses and acts.

## Quick start

For the deployment (this application in Cloudera AI, the generator in Docker),
see the [repository README](../README.md). In
Cloudera AI, the AMP's **Install dependencies** job runs `npm ci` and its
**Build frontend** job runs `npm run build`, and the
**Theme Park Operations** application runs `cml/start_app.py`, which starts
this server on `CDSW_APP_PORT`. Below is local development.

Needs the generator running with a populated database.

```bash
npm install
cp web/.env.example web/.env        # optional

# Development: Vite on 3000 proxying /api, API on 8300
QUERY_ENGINE=postgres PGHOST=localhost \
  GENERATOR_URL=http://localhost:8707 GENERATOR_TOKEN=<the generator's app token> npm run dev

# Or build the bundle and let one process serve everything
npm run build
npm start                            # http://localhost:8300
```

`npm test` runs the SQL-rendering, LLM and settings checks, then the 135
analytics and 49 operations assertions against the generator's Postgres, then
the agent harness suite.

## Architecture

```
  browser ──▶ Application (one origin) ──── analytics SQL, GENERATOR_INGEST_TOKEN ──▶ Data Generator
                 │  /api/live, /api/control, /ws, dispatch                              (POST /api/export/query)
                 └──────────── proxied with GENERATOR_TOKEN ────────────────────────▶
```

The browser only talks to this server. `/api/live/*`, `/api/control/*` and `/ws`
are proxied to the generator (`server/lib/generator-proxy.js`), which adds
`GENERATOR_TOKEN` server side, so no browser holds a generator credential. The
generator keeps the live channel because Iceberg commits batch to minutes and
cannot serve a 5-second tick. Everything historical is SQL here.

| Path | Purpose |
|---|---|
| `server/index.js` | Express, static bundle, graceful shutdown |
| `server/db/query-engine.js` | One interface over the generator's read-only SQL endpoint and Postgres |
| `server/db/sql.js` | Safe literal rendering; `raw()` is the only escape hatch |
| `server/db/dialect.js` | The four constructs that differ between the engines |
| `server/analytics/` | operations (command center, domains), park, social, customers, iot, cruise, park360 — all SQL |
| `server/services/` | incidents, playbooks, handover, mock Cloudera connectors, generator client, LLM, vector search, agent detectors, notifier |
| `server/harness/` | agent harness: orchestrator, specialists, tools, policy, audit store |
| `web/` | React 18 + Vite + Tailwind 3 dashboard |
| `server/lib/generator-proxy.js` | Same-origin proxy to the generator, token added server side |
| `cdp/` | Reference only: the Cloudera pipeline the connectors stand for (NiFi flow, Kafka contract, Spark stream, Iceberg DDL) |

## Query engines

`QUERY_ENGINE` selects the backend. The same SQL runs against both.

| | `generator` (default) | `postgres` |
|---|---|---|
| Use | Cloudera AI and anywhere the generator is only reachable over HTTPS | development, tests |
| Transport | `POST {GENERATOR_URL}/api/export/query` | `pg` |
| Auth | the ingest token from the Settings page | password |

The generator runs each statement as a role that can SELECT the exported
tables and nothing else, in a read-only transaction, one statement at a time,
with a 30-second timeout and a 50,000-row cap.

## Mock Cloudera connectors

`server/services/cloudera-platform.js` reports Cloudera DataFlow, Streams
Messaging, Data Engineering, Iceberg on SDX, the Data Warehouse and Cloudera AI
as connected (`GET /api/platform/status`): live while rows are arriving, idle
when they are not. Throughput and freshness are one count over the event tables
in the last 15 minutes; the warehouse figures are the query engine's own;
partitions, consumer lag and snapshot ids are derived from those counts. It
takes no credentials and calls nothing.

## Incidents and playbooks

| Route | |
|---|---|
| `GET /api/ops/command-center` | the Command Center payload |
| `GET /api/ops/{safety,security,maintenance,guest-flow}?period=` | one payload per domain page |
| `GET /api/incidents?status=&domain=` | incidents and response metrics (syncs first if the last sync is over 30 s old) |
| `POST /api/incidents/:id/{acknowledge,dispatch,resolve,note}` | lifecycle; `by` is the operator's name |
| `POST /api/incidents/:id/steps/:stepId` | do a playbook step; a high-risk park action needs `confirm: true` |
| `GET /api/playbooks` | every playbook and the field teams |
| `POST /api/ops/handover` | the shift handover for the last `hours` (1 to 24) |

Incidents are kept in `incidents.jsonl` in `HARNESS_LOG_DIR`, replayed on
start. Changing routes refuse requests whose `Sec-Fetch-Site` is not
`same-origin` (`same-site` too in development).

## Deployment settings

The generator's URL and two tokens and the agents' observe-only switch are
entered on the Settings page. `server/services/deployment-settings.js` saves
them to `THEMEPARK_SETTINGS_FILE` (default `~/.themepark/settings.json`, mode
0600). A saved value wins; an environment variable of the same name is the
fallback (local development). Secrets never come back from the API.

| Route | |
|---|---|
| `GET`/`PUT /api/settings/deployment` | the settings, without secrets; save a change (applied live: generator client and proxy, query source, dry run) |
| `POST /api/settings/deployment/check` | try the app token, the ingest token and an analytics query |

The analytics are kept portable to Impala, so the warehouse the connectors
stand for could serve them unchanged; four constructs genuinely differ and go
through `server/db/dialect.js`:

- **JSON extraction** — Postgres `#>>`, Impala `get_json_object()`
- **hour / day** — Postgres `EXTRACT`, Impala `hour()` / `to_date()`
- **case-insensitive match** — Postgres has `ILIKE`, Impala does not
- **date arithmetic** — avoided entirely. Cutoffs are computed in JavaScript and
  rendered as `TIMESTAMP` literals, because interval syntax differs
  (`interval '7 days'` vs `INTERVAL 7 DAYS`) and a mistake there only fails on
  whichever engine you tested least.

## Frontend

The dashboard is React 18, Vite and Tailwind 3 in `web/`. In production the
server serves the built bundle from `web/dist` on the same origin as the API,
so the browser needs no endpoint configuration.

| Page | Path | Data |
|---|---|---|
| Operations | `/` | `/api/ops/overview`: status lights, freshness, exceptions |
| Park | `/park` | `/api/analytics/*`, `/api/social/*`, the generator's live views |
| Live Monitoring | `/iot` | `/api/iot/*`, the generator's live views |
| Cruise Tracking | `/cruise` | `/api/cruise/*`, the generator's live views |
| Park 360 | `/park-360` | `/api/park360/*`, the generator's live views |
| Customer Insights | `/customers` | `/api/customers/*` |
| Agent Control | `/agents` | `/api/harness/*` |
| Settings | `/settings` | service status: `/api/stats`, `/api/ai/status`, `/api/vector/status`, the generator |

Build-time settings are `VITE_*` variables in `web/.env` (see
`web/.env.example`). All of them are optional:

| Variable | Default | Notes |
|---|---|---|
| `VITE_APPLICATION_URL` | the page's origin | the application API; set only when the bundle is served elsewhere |
| `VITE_BACKEND_URL` | the page's origin | the generator's paths; the AMP builds with `/` so they go through this server's proxy |
| `VITE_DEV_API_TARGET` | `http://127.0.0.1:8300` | `npm run dev` only: where Vite proxies `/api` |

They are fixed into the bundle at build time. In Cloudera AI, re-run the
**Build frontend** job after changing one; locally, rebuild with `npm run build`.

## API

| Group | Paths |
|---|---|
| Health | `/health`, `/api/stats` |
| Park | `/api/analytics/{revenue,revenue/series,visitors,arrivals,attractions,attractions/hourly,areas,trends,weather-impact}` |
| Social | `/api/social/{sentiment,sentiment/series,sentiment/areas,negative,balanced,engagement}` |
| Customers | `/api/customers`, `/api/customers/{search,segments,value-tiers,top-spenders}`, `/api/customers/:userId` |
| IoT | `/api/iot/{devices,devices/stale,readings/latest,readings/series,crowd-density,anomalies,anomalies/summary,maintenance,security,energy}` |
| Cruise | `/api/cruise/{fleet,lines,operations/series,positions,issues,issues/resolution-times,passengers/mix,tourism}` |
| Operations | `/api/ops/overview` — status lights, data freshness, park/IoT/cruise/social/agent sections and a severity-ordered exception list in one payload; each section degrades independently. Rendered at `/` |
| Park 360 | `/api/park360/{safety-health,engineering,sourcing}` — one payload per persona, rendered at `/park-360` |
| AI | `/api/ai/{status,chat,insight}` |
| Vector | `/api/vector/{status,search,reindex}` |
| Agents | `/api/agents`, `/api/agents/{history,start,stop,run}`, `/api/agents/:agentId/{run,enable,disable}` |
| Generator (proxied) | `/api/live/*`, `/api/control/*`, `/ws`: passed through to the generator |

Most accept `?period=today|week|month|quarter|year`.

### Grounded chat

`POST /api/ai/chat` assembles context from real queries selected by keyword, then
asks the model to summarise it. The model never sees a question without data, and
is instructed to say so when the data does not answer it.

```bash
curl -X POST localhost:8300/api/ai/chat -H 'content-type: application/json' \
  -d '{"message":"Which areas are generating the most complaints?","period":"month"}'
```

## Agents

An agentic harness (`server/harness/`) manages six specialist agents — Park
Operations, Guest Experience, Safety & Security, Engineering, Commercial and
Cruise Operations — and is operated from the Agent Control page (`/agents`).

```
cycle (AGENT_INTERVAL_MS or on demand)
  situation  ops overview: status lights + exceptions
  triage     dispatch specialists whose lights are amber/red, or due a patrol
  dispatch   in parallel; LLM tool-calling loop, or the rule playbook (14 SQL
             detectors) when no LLM is configured or the LLM fails
  govern     policy per proposed action: execute | approve | observe | block
  brief      shift briefing; everything kept in the audit trail
```

| Mode | low risk | medium risk | high risk |
|---|---|---|---|
| `autonomous` | execute | execute | approval |
| `supervised` (default) | execute | approval | approval |
| `observe` | record | record | record |

Guardrails: per-specialist allowed actions, a per-target cooldown, an hourly
action budget per specialist (over it, actions need approval), an LLM step and
token budget per run, approval expiry, and a kill switch
(`POST /api/harness/pause`). Executed actions POST to the generator's control
plane, which persists the effect to `park_operational_state` and
`revenue_adjustments`.

API: `/api/harness` (status + specialists), `/api/harness/{cycle,start,stop,pause,resume}`,
`/api/harness/{cycles,runs,events,approvals}` and their `/:id` detail routes,
`/api/harness/approvals/:id/{approve,reject}`, `PATCH /api/harness/agents/:id`
(`enabled`, `mode`), `/api/harness/agents/:id/run`. The previous `/api/agents/*`
routes still work and are served by the harness.

```
Application                        Data Generator
  agent detects via SQL
  POST /api/control/actions  ───▶  d20 roll, scale effect
                                   write park_operational_state
                                   write revenue_adjustments
                             ◀───  { diceRoll, outcome, controls }
                                   simulator reads controls each tick
```

Set `AGENT_DRY_RUN=true` to observe without acting. `AGENTS_ENABLED=false`
disables the schedule; cycles can still be run on demand. Harness settings:
`HARNESS_DEFAULT_MODE`, `HARNESS_USE_LLM`, `HARNESS_CONCURRENCY`,
`HARNESS_PATROL_EVERY`, `HARNESS_MAX_STEPS`, `HARNESS_MAX_TOKENS_PER_RUN`,
`HARNESS_ACTIONS_PER_AGENT_PER_HOUR`, `HARNESS_TARGET_COOLDOWN_MS`,
`HARNESS_APPROVAL_TTL_MS`, `HARNESS_LOG_DIR`.

## Configuration

| Variable | Default | Notes |
|---|---|---|
| `PORT` | 8300 | `CDSW_APP_PORT` wins (Cloudera AI applications) |
| `QUERY_ENGINE` | `generator` | or `postgres` |
| `PGHOST`…`PGDATABASE` | localhost/themepark | postgres mode |
| `GENERATOR_URL` | `http://localhost:8707` | live state, `/ws` and control plane, proxied for the browser |
| `GENERATOR_TOKEN` | — | the generator's app-scope token; added server side |
| `GENERATOR_INGEST_TOKEN` | — | the generator's ingest token: analytics SQL in generator mode |
| `LLM_SETTINGS_FILE` | `~/.themepark/llm-settings.json` | where the Settings page saves the LLM provider, model and key |
| `CLOUDERA_API_BASE_URL`, `CLOUDERA_API_KEY`, `CLOUDERA_API_MODEL`, `CLOUDERA_API_EMBEDDING_MODEL` | OpenAI, —, `gpt-4o`, `text-embedding-3-small` | local development only: seed the Cloudera AI Inference provider until settings are saved |
| `MISTRAL_API_KEY`, `MISTRAL_MODEL` | —, `mistral-large-latest` | local development only: seed the Mistral AI provider the same way |
| `CLOUDERA_API_MAX_TOKENS` | 1500 | reply length |
| `PINECONE_API_KEY`, `PINECONE_INDEX_NAME` | — | unset disables vector search |
| `PINECONE_DIMENSION` | 1536 | must match both the index and the embedding model |
| `AGENTS_ENABLED` / `AGENT_DRY_RUN` / `AGENT_INTERVAL_MS` | true/false/300000 | the AMP defaults `AGENT_DRY_RUN` to true |
| `SLACK_BOT_TOKEN`+`SLACK_CHANNEL`, `SMTP_URL`+`EMAIL_TO` | — | optional |
| `CORS_ORIGINS` | — | comma-separated; unset accepts all origins |
| `QUERY_CACHE_TTL_S` | 60 | analytics result cache |

The LLM is chosen on the Settings page: Cloudera AI Inference or Mistral AI
(both through their OpenAI-compatible `/chat/completions`, including tool
calls). `server/services/llm-settings.js` saves it to `LLM_SETTINGS_FILE` and
the server switches without a restart (`GET`/`PUT /api/ai/settings`,
`POST /api/ai/settings/test`). Keys never come back from the API. The
environment variables above only seed the settings while no file exists; once
the page has saved, the file wins. The `CLOUDERA_API_*` names replaced the
`OPENAI_*` ones, which are still read as fallbacks.

Vector search embeds with the provider's embedding model. Mistral's
`mistral-embed` returns 1024 dimensions, so `PINECONE_DIMENSION` and the index
must be 1024 to use it.

Frontend variables are `VITE_`-prefixed and build-time — see `web/.env.example`.

## Known limitations

- **The Cloudera connectors are mocks.** Nothing is deployed to or read from
  DataFlow, Kafka, Data Engineering or the Data Warehouse; `cdp/` describes
  that pipeline but the application does not use it.
- **History is the generator's retention.** The generator keeps 30 days of
  movements, purchases, readings and camera data (`RETENTION_DAYS`), so the
  90-day and 1-year views see 30 days of those.
- **Rides being down does not move guests.** The generator's visitors do not
  avoid an attraction that is down; its queue figures carry on.
