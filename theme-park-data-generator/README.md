# Theme Park Data Generator

Synthetic theme-park and cruise data generator. Simulates visitors, movements,
purchases, social posts, IoT sensors and cruise operations into Postgres, and
serves a thin live API for real-time dashboards.

This is the producer half of a two-service system. The consumer half (React
dashboard, LLM features, agent system, Impala analytics) is
`theme-park-application`, which receives this data through its change feed:
NiFi pulls `/api/export` over HTTPS, then Kafka, Spark, Iceberg and Impala.

## Quick start

```bash
cp .env.example .env          # then set POSTGRES_PASSWORD
docker compose up -d          # Postgres + generator
docker compose exec generator npm run generate   # build the dataset (~25s)
docker compose exec generator npm run verify     # 45 completeness checks
```

The generator listens on `GENERATOR_PORT` (default 8100 here, 8707 in the
repository root's compose) with a WebSocket at `/ws`. Add `--profile tools` for
pgAdmin on port 5050.

### Access

Every route except `/health` needs a token, as `Authorization: Bearer <token>`
or `X-Generator-Token: <token>` (`src/lib/auth.js`):

| Scope | Token | Routes |
|---|---|---|
| app | `GENERATOR_TOKEN` | `/api/live/*`, `/api/control/*`, `/api/stats*`, `/ws` |
| ingest | `GENERATOR_INGEST_TOKEN` | `/api/export/*` |

An unset token refuses its scope (503) instead of opening it. `/health` answers
everyone with only `{"status"}`; the details need the app token.
`GENERATOR_AUTH=off` opens everything, for local development only.

Locally, without containers:

```bash
npm install
docker compose up -d postgres
PGHOST=localhost npm run generate
PGHOST=localhost npm start
```

## Architecture

```
                      ┌──────────────────────────────┐
   scheduler ───────▶ │  ParkSimulator               │
   (10 jobs)          │  IoTSimulator                │ ──▶ Postgres
                      │  CruiseSimulator             │
                      └──────────────────────────────┘
                                   │
                      REST + WebSocket (live path only)
                                   │
                                   ▼
                        theme-park-application
```

| Path | Purpose |
|---|---|
| `src/index.js` | Server: Express, WebSocket, scheduler, graceful shutdown |
| `src/config.js` | All configuration. Pins `process.env.TZ=UTC` — must load first |
| `src/db/database.js` | Postgres DAL. The only place snake_case ↔ camelCase is mapped |
| `src/domain/` | Canonical vocabulary: areas, attractions, IoT devices, cruise fleet |
| `src/generators/` | `data-manager` (entities), `history-generator` (backfill) |
| `src/simulation/` | `park-simulator`, `iot-simulator`, `cruise-simulator`, `agent-actions` |
| `src/lib/` | `random` (seeded RNG), `clock` (pinnable clock) |
| `db/init/` | Schema, indexes, CDC publication — run once on first Postgres init |
| `scripts/` | `backfill.js`, `verify-dataset.js` |

## The dataset

`npm run generate` builds a complete, reproducible dataset. Defaults are 2,000
users over 365 days, about 855,000 rows in ~25 seconds.

```bash
node scripts/backfill.js --reset --seed 12345 --days 365 --users 2000
node scripts/backfill.js --reset --days 30 --skip-iot --skip-cruise   # fast
```

The same `--seed` and `--days` against an empty database reproduce the dataset
exactly, including every generated id. `test/reproducibility.test.sh` asserts it.

Reproducibility depends on three things, all of which must stay true:

- Randomness goes through `src/lib/random.js`. Never call `Math.random()`,
  `uuid`, or `faker.date.*` without `refDate` in generator code.
- The clock is pinned via `src/lib/clock.js` during backfill.
- The process runs in UTC. `src/config.js` sets this and must be the first
  require in every entry point.

## API

Everything the generator alone can answer. Historical and analytical queries
belong to the Application service.

| Method | Path | Purpose |
|---|---|---|
| GET | `/health`, `/api/health` | Liveness, DB latency, client count |
| GET | `/api/stats` | Row counts, producer stats, job status, memory |
| GET | `/api/live/state` | Current park state (the WebSocket payload) |
| GET | `/api/live/movements?minutes=10` | Recent movements |
| GET | `/api/live/visitors` | Active positions and area population |
| GET | `/api/live/weather` | Current weather |
| GET | `/api/live/operational-state` | Active control state |
| GET | `/api/live/cruise/fleet` | Fleet with live positions |
| POST | `/api/control/simulation/start\|stop` | Run state (durable) |
| POST | `/api/control/simulation/reset` | Clear live state, keep history |
| POST | `/api/control/visitors/admit` | `{count}` |
| POST | `/api/control/weather/advance` | Force new weather |
| GET | `/api/control/actions` | The 38 agent action types |
| POST | `/api/control/actions` | Apply an agent action |
| POST | `/api/control/cruise/issues/:id/resolve` | Resolve an issue |

### Agent control plane

The Application service's agent system posts actions here; this replaces the
in-process call that cannot cross a service boundary.

```bash
curl -X POST localhost:8100/api/control/actions \
  -H "Authorization: Bearer $GENERATOR_TOKEN" \
  -H 'content-type: application/json' -H 'x-agent-id: agent:queue-optimizer' \
  -d '{"type":"allocateStaff","area":"Dragon Heights","attraction":"Dragon Coaster"}'
```

Each action rolls a d20 that scales its effect from 0.25× (a natural 1, which
also earns no revenue) to 2.0×. Effects become rows in `park_operational_state`
with an expiry, and the simulator reads them every tick — so staffing really
shortens queues and a lockdown really stops visitors entering an area. Revenue
effects become rows in `revenue_adjustments`, attributed to the agent and roll.

## WebSocket

`ws://host:port/ws`. Messages are `{type, data}`. The server sends one
`initial_data` on connect, then `movement_updates`, `recent_movements` and
`park_state_update` every 5s, plus `weather_update`, `new_purchases`,
`new_visitors`, `new_social_posts`, `sentiment_update`, `iot_anomalies` and
`simulation_reset` on their own cadences. Clients may send `ping` or
`request_initial_data`; commands go over REST.

## Scheduled jobs

| Job | Interval |
|---|---|
| `tick` | 5s |
| `admit-visitors` | 2min |
| `iot-sample`, `expire-controls` | 1min |
| `cruise-positions` | 30s |
| `social-posts` | 10min |
| `weather`, `cruise-operations`, `park-state-snapshot` | 15min / 5min / 5min |
| `retention-cleanup` | daily |

**Run exactly one replica.** These are wall-clock timers with no leader
election, so a second replica would independently admit visitors and generate
purchases, double-counting everything.

## Data model

26 tables. Conventions:

- `snake_case` columns, because Spark → Iceberg → Impala folds
  identifiers to lowercase and quoted mixed-case causes friction. The DAL
  aliases back to camelCase.
- `TIMESTAMPTZ` everywhere, `JSONB` for documents, real foreign keys.
- IoT devices carry both a native `zone` and a nullable canonical `area`;
  parking, perimeter and back-of-house devices have a null area, and analytics
  joining IoT to movements filter on `area IS NOT NULL`.
- Revenue is derived, never counted: `purchases` + `revenue_adjustments`.

### Change feed

`/api/export` is how the data leaves: the NiFi flow in
`theme-park-application/cdp/nifi` pulls it over HTTPS with the ingest token.
`src/db/change-feed.js` sets it up at every start (idempotent):

- every exported table gets `change_txid` and `change_seq`, stamped by a
  trigger on insert and update; rows that predate the feed are stamped once,
  with `change_txid` 0;
- deletes on the two state tables (`active_visitor_positions`,
  `park_operational_state`) leave tombstones in `change_feed_deletes`;
  retention purges of old events are deliberately not propagated;
- a consumer reads after its cursor, but only below the oldest running
  transaction, so a slow transaction can never commit a row behind a cursor
  that has already passed it.

| Method | Path | |
|---|---|---|
| GET | `/api/export/tables` | Exported tables, topics and keys |
| GET | `/api/export/next?consumer=&limit=` | Leases the next batch from any table; 204 when caught up |
| POST | `/api/export/commit?consumer=&table=&cursor=` | Advances the cursor and releases the lease |
| GET | `/api/export/status?consumer=` | Cursor against the head, per table |
| POST | `/api/export/reset?consumer=[&table=]` | Re-send from the beginning |
| GET | `/api/export/tables/:table?after=&limit=` | Stateless read, for inspection |

A batch not committed within `EXPORT_LEASE_S` (120) is handed out again:
delivery is at least once, and the consumer must tolerate duplicates (the Spark
job MERGEs on the key, newest `change_seq` wins). `db/init/03_cdc.sql` still
creates a logical-replication publication; nothing uses it now that Postgres is
not reachable from the cluster.

## Testing

```bash
npm test              # DAL (59) + simulation (44) + export (46), needs Postgres up
npm run test:repro    # reproducibility
npm run verify        # 45 dataset completeness checks
```

All suites truncate on entry and are order-independent.

## Configuration

See `.env.example`. The ones that matter:

| Variable | Default | Notes |
|---|---|---|
| `PGHOST`…`PGDATABASE` | — | Postgres connection |
| `PORT` | 8100 | `CDSW_READONLY_PORT` takes precedence |
| `TOTAL_USERS` | 2000 | User pool |
| `TARGET_ACTIVE_VISITORS` | 800 | Admission target |
| `MAX_ACTIVE_VISITORS` | 1500 | Hard cap |
| `GENERATOR_SEED` | 12345 | Unset for a non-reproducible run |
| `BACKFILL_DAYS` | 365 | History window |
| `CORS_ORIGINS` | — | Comma-separated. Unset accepts all origins |
| `CONFIG_ENCRYPTION_KEY` | — | Required for encrypted config rows |
| `GENERATOR_TOKEN` | — | App scope: live, `/ws`, control, stats |
| `GENERATOR_INGEST_TOKEN` | — | Ingest scope: `/api/export` |
| `GENERATOR_AUTH` | on | `off` opens every route (development only) |
| `EXPORT_BATCH_SIZE` / `EXPORT_LEASE_S` | 5000 / 120 | Change feed batch and lease |
| `DEBUG_MOVEMENTS` | false | Per-movement logging; ~14M lines/day at scale |
