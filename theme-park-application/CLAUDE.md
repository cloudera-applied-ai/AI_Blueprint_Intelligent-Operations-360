# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

The consumer half of a two-service system in the
[AI Blueprint Intelligent Operations 360](https://github.com/cloudera-applied-ai/AI_Blueprint_Intelligent-Operations-360)
Cloudera AMP: Operations 360 for a theme park. The
producer is `theme-park-data-generator`, which simulates the park into
Postgres. This service turns that into one command center for safety,
security, maintenance and guest flow, an incident queue worked through
playbooks, an agent harness, and an LLM shift handover.

The architecture it describes is NiFi → Kafka → Spark → Iceberg → Impala on
Cloudera, but those services are **mock connectors**
(`server/services/cloudera-platform.js`): the Settings page shows them live,
with throughput taken from the rows actually arriving, and nothing calls them.
The analytics SQL goes to the generator's read-only endpoint
(`POST /api/export/query`, ingest token). `cdp/` keeps the real pipeline as
reference material.

Scope boundary: if a change *generates or persists* simulation data, it belongs
in the generator. This service reads, analyses and acts.

## Commands

```bash
npm install

# Needs the generator's Postgres running and populated.
QUERY_ENGINE=postgres PGHOST=localhost npm run dev   # Vite 3000 + API 8300
npm run dev:api                                      # API only
npm run build && npm start                           # one process serves both
# Or through a running generator, as deployed (the default engine):
QUERY_ENGINE=generator GENERATOR_URL=http://localhost:8707 GENERATOR_INGEST_TOKEN=... npm start

npm test                      # every suite below, in order
node test/sql.test.js         # literal/ident/dialect rendering — no database needed
node test/llm.test.js         # LLM settings and providers — no network
node test/deployment.test.js  # settings, the generator backend, the mock connectors
npm run test:analytics        # 135 analytics assertions against real data (needs Postgres)
node test/operations.test.js  # command center, domains, incidents, playbooks, handover (needs Postgres)
npm run test:harness          # agent harness
npm run lint
```

Deployment: the generator runs in Docker (the root `../docker-compose.yml`,
Postgres and the generator only). This service runs in Cloudera AI
(`../cml/start_app.py`, `QUERY_ENGINE=generator`). Nothing is configured at
launch: the generator's URL and two tokens and the LLM are entered on the
Settings page and saved under `~/.themepark/`
(`server/services/deployment-settings.js`, `llm-settings.js`). The server
proxies the generator's browser-facing paths (`/api/live`, `/api/control`,
`/ws`) through `server/lib/generator-proxy.js` and adds `GENERATOR_TOKEN`, and
sends analytics SQL with `GENERATOR_INGEST_TOKEN`, so the bundle is built with
`VITE_BACKEND_URL=/` and everything is one origin.

The host has no node and its `node_modules` may hold another platform's
binaries; run npm inside the `theme-park-test` image (built from this
directory's Dockerfile, target `test`), mounting the source over `/app` and
keeping the image's `/app/node_modules`.

Tests are plain Node scripts with a hand-rolled `check()`, matching the
generator's style. There is no framework, no per-test filter and no TypeScript;
to narrow a run, comment out sections of the script. `test/sql.test.js` is the
fast loop for anything touching `db/sql.js` or `db/dialect.js` — it renders every
dialect construct for both engines without a connection.

`eslint.config.js` is CommonJS flat config: `server/` and `test/` lint as Node
CommonJS, `web/src/` as browser ES modules with the React and hooks rules.

Server config is `.env` at the repo root (loaded by `server/config.js` via
dotenv; see `.env.example`). Frontend config is build-time `VITE_*` variables in
`web/.env`.

The frontend build config files are `.mjs` (`web/vite.config.mjs`,
`web/postcss.config.mjs`, `web/tailwind.config.mjs`) because the server is
CommonJS. Do **not** add `"type": "module"` to package.json — it breaks every
`require()` in `server/`.

## Five things that are easy to get wrong

**1. `server/config.js` must be the first require in every entry point.** It
pins `process.env.TZ = 'UTC'` before any `Date` exists. The two services compare
timestamps and the generator does the same; a mismatch shifts day boundaries.

**2. Analytics SQL must stay portable to Impala.** It runs on Postgres (the
generator's endpoint, or `QUERY_ENGINE=postgres` in tests), but it is written so
the warehouse the connectors stand for could serve it unchanged. Four constructs
differ and must go through `server/db/dialect.js`: JSON extraction, hour/day
extraction, case-insensitive matching, and date arithmetic. Never write
`interval '7 days'` — compute the cutoff in JavaScript and pass it as a value, so
`db/sql.js` renders a portable `TIMESTAMP` literal. The dialect is module-global
state selected once with `dialect.use(engine)`, so dialect calls made before that
render Postgres syntax.

**3. Never interpolate a value into SQL.** Impala has no server-side parameter
binding, so statements are sent as text. Every value goes through `lit()` or a
`sql` template. `raw()` exists for exactly two things: dialect output and
identifiers already through `ident()`. Anything derived from a request must not
reach it.

**4. Aggregate before joining.** Joining `visits` and `purchases` to `users` in
one query is a fan-out — each purchase repeats once per visit, so `SUM(amount)`
comes out multiplied by the visit count. This shipped once: a customer with
$1,675 of spend reported $82,077, and `/api/customers/:id` disagreed with
`/api/customers/top-spenders`. Use pre-aggregated derived tables, and
`test/analytics.test.js` has a regression for it.

**5. Literal routes before parameterised ones.** `/api/customers/search` is
declared above `/api/customers/:userId` deliberately. The predecessor registered
`/api/visitors/:userId` first, so Express matched the parameter and `/search` ran
the detail handler with `userId === "search"` — unreachable for the life of the
project.

## Architecture notes

**Operations 360 is one module per question.** `server/analytics/operations.js`
holds the Command Center payload (a light per domain, the zone map, the
attraction board, the feed) and the Safety, Security, Maintenance and Guest
Flow pages (`/api/ops/*`). The generator writes safety and security events to
one `security_events` table; `DOMAINS` there says which event and device types
belong to which domain, and every page and light splits them through it. A
camera's headcount far *below* normal is a blind camera (security), not a crowd.
Ride state is the generator's `ride_events`, integrated into availability in
JS (`rideRecord`); a generator from before field operations has no such table,
and the board falls back to inferring state from queues.

**Incidents are this service's own records** (`server/services/incidents.js`),
mirrored to `incidents.jsonl` beside the harness trail. Every 30 seconds
`sync()` opens incidents from the generator's events, serious anomalies,
overdue predicted failures and ride breakdowns (`RULES`), folds a repeat in the
same zone into the open incident, and reads the generator's `field_responses`
onto the timeline; when the field team resolves, so does the incident.
Response times run from the report, not from detection. Playbooks
(`server/services/playbooks.js`) are steps: a check, a dispatch (sent to the
generator's field operations, which picks the person), or a park action run
through `AgentHarness.operatorAction()`, recorded in the audit trail; high-risk
actions need `confirm`. The shift handover (`server/services/handover.js`)
gathers facts and lets the LLM write them up, or lays them out itself.

**Two services, one origin.** `web/src/services/api.js` sends `/api/live/*`,
`/api/control/*` and `/ws` to the generator and everything else here; both are
this server's origin, which proxies the generator paths with the token. The
generator owns the live channel because Iceberg commits batch to minutes and
cannot serve a 5-second tick. Don't move a live path here or an analytics path
there, and never give the browser a generator token.

**Analytics are modules of pure functions** taking `(engine, opts)` and returning
shaped JSON. They never touch Express. Adding one means a function in
`server/analytics/`, a route, and an assertion in the suite.

**Park 360 is one payload per persona.** `server/analytics/park360.js` serves
Safety & Health, Engineering and Sourcing at `/api/park360/*`, each a single call
the page renders whole. Two data facts shape it: the generator never sets
`resolved_at` on security events or anomalies, so "open" counts for those are
meaningless — maintenance alerts are the exception, resolved by the generator's
maintenance crew a day after predicted failure and by agent maintenance actions
on their target, so maintenance queries filter `resolved_at IS NULL`; and `purchases.items` is a JSON array of at most three
lines, read with `dialect.jsonArrayField` unrolled by `UNION ALL` because the
engines have no common way to explode it. The suite asserts no purchase has a
fourth line. Two generator data gaps show up in Sourcing and are labelled, not
hidden: shop movements carry no venue name, so every merchandise purchase has a
null `location`; and `amount` prices each line once regardless of `quantity`, so
units × price is about twice the transaction totals.

**Agents run in a harness.** `server/harness/` is an orchestrator over six
specialist agents (`specialists.js`). Each cycle it reads the ops overview,
dispatches a specialist when one of its status lights is amber/red or it is due
a patrol, and runs them in parallel. A specialist reasons with the LLM in a
bounded tool-calling loop (`tools.js`) when one is configured, else runs its
rule playbook — the 14 SQL detectors in `server/services/agent-system.js`, which
is now a detector library, not the thing that acts. Detectors must return `null`
when there is nothing to do.

**Every action goes through `harness/policy.js`.** Risk is per action type
(low/medium/high; unknown is high); the agent's mode (autonomous / supervised /
observe) maps risk to execute, approve (queued for a person) or observe; out of
remit, per-target cooldown and an hourly budget block or escalate. High-risk
actions (lockdowns, evacuations, ticket prices, refunds) always need a person.
`AGENT_DRY_RUN` and the kill switch force observe. Never call the generator's
control plane from an agent except through `AgentHarness.propose()`.

**The harness keeps an audit trail** (`harness/store.js`): cycles, runs with
every step and tool call, proposals with decisions, approvals, operator changes.
In memory, mirrored to JSONL in `HARNESS_LOG_DIR` and replayed on start. It keeps
`report()`/`getHistory()` in the old agent system's shape for `analytics/ops.js`.
`test/harness.test.js` covers policy, triage, both reasoning paths (with a
scripted fake LLM), approvals and persistence, against a stub generator that
records instead of acting.

**The agent control plane is HTTP.** Agents never mutate simulation state
directly; they POST to the generator, which rolls a d20, scales the effect,
and persists it. The predecessor called `parkSimulator.handleAgentAction()`
in-process, which cannot cross a service boundary.

**Failures degrade, they don't cascade.** An unreachable generator makes `/health`
report `degraded` and leaves live panels empty while historical analytics keep
working. No LLM chosen on the Settings page (`server/services/llm-settings.js`,
Cloudera AI Inference or Mistral AI) returns 503 from AI routes rather than
failing startup. An unhandled rejection is logged, not fatal — the predecessor shut the
whole server down on any rejection.

**No pseudo-embeddings.** If `PINECONE_API_KEY` is unset, vector search is
unavailable and says so. The predecessor fell back to hash-based vectors with no
semantic meaning, which made similarity search return confident nonsense.

## Testing

`test/analytics.test.js` runs every analytics function against the generator's
real dataset, so it needs Postgres up and backfilled. Several assertions encode
bugs the predecessor shipped — treat a failure as a real defect:

- `arrivalsByHour` spans multiple hours (it was a single hardcoded value)
- lifetime value agrees across `detail`, `list` and `topSpenders` (the fan-out)
- `crowdDensity` joins IoT to movements (impossible before the zone/area mapping)
- `tourism` correlates cruise passengers with park spend (needs the `user_id` link)
- `negativePosts` joins the customer (the route it replaces always 500'd)

**The Cloudera connectors are mocks.** `services/cloudera-platform.js` reports
DataFlow, Streams Messaging, Data Engineering, Iceberg, the Data Warehouse and
Cloudera AI as connected, with throughput and freshness from one count over the
event tables; it takes no credentials and calls nothing. The Impala dialect is
still rendered and tested by `sql.test.js`, but no live Impala is queried.
