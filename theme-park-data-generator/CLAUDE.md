# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

The producer half of a two-service system in the
[AI Blueprint Intelligent Operations 360](https://github.com/cloudera-applied-ai/AI_Blueprint_Intelligent-Operations-360)
Cloudera AMP. It simulates a theme park and a cruise
fleet into Postgres and serves a thin live API. The consumer half —
the Operations 360 dashboard, LLM features, agent system, analytics — is the
`theme-park-application` repository. It reads this data through
`POST /api/export/query` (read-only SQL, ingest scope, `src/db/warehouse.js`);
the `/api/export` change feed for NiFi → Kafka → Spark → Iceberg → Impala is
kept, and the application shows those services as mock connectors.

Scope boundary: if a change is about *reading* data to produce insight, it
probably belongs in the Application repo. This service generates and persists.

## Commands

```bash
npm install
docker compose up -d                 # Postgres + generator
docker compose up -d postgres        # Postgres only, for local `npm start`

PGHOST=localhost npm run generate    # build the dataset (~25s for the defaults)
PGHOST=localhost npm run verify      # 50 completeness checks; exits non-zero on failure
PGHOST=localhost npm start

npm test                             # DAL (59) + simulation (44) + export (61) + field ops (25)
node test/dal.test.js                # a single suite
npm run test:repro                   # reproducibility check
```

There is no lint or typecheck step, and no TypeScript. Tests are plain Node
scripts with a hand-rolled `check()`, not a framework — match that style.

All suites and `scripts/backfill.js --reset` TRUNCATE on entry, so running them
destroys the dataset. Re-run `npm run generate` afterwards.

`AUTO_BACKFILL` (on by default) makes the server run `scripts/backfill.js
--reset` in a child process at start when the database holds no users, before
the simulator initialises. Without users nothing is admitted, so the park runs
with sensors and security events but no guests.

Schema changes go in `db/init/*.sql`, which Postgres runs **only on first
init**. To apply one: `docker compose down -v && docker compose up -d postgres`.
There is no migration tool. The exceptions set themselves up at every start
because they must reach databases that already exist: the change feed
(`src/db/change-feed.js`), the field-operations tables (`staff`,
`field_responses`, `ride_events` in `src/db/field-ops-store.js`, created before
the feed so it stamps them), and the `themepark_reader` role behind
`/api/export/query` (`src/db/warehouse.js`; it needs CREATEROLE, and without it
only that endpoint is off). Add a new table the same way, not in db/init. A
new `db/init` file would also have to be listed under `configs:` in the root
`docker-compose.yml`, which mounts no paths.

## Three invariants that are easy to break

**1. `src/config.js` must be the first require in every entry point.** It sets
`process.env.TZ = 'UTC'` before any `Date` exists. The generator builds
local-time Dates and stores them as `TIMESTAMPTZ` while Postgres extracts
`ts::date` in its own timezone; if they disagree, movements land on the wrong
day and the same seed yields different data on different machines.

**2. Randomness goes through `src/lib/random.js`.** Never `Math.random()`, never
`uuid`, never `faker.date.*` without `refDate: clock.now()`. All three sit
outside `faker.seed()`'s control. `rng.faker` is the seeded faker instance.

**3. Time-dependent queries take an explicit `asOf`.** `getDueVisitorPositions`,
`getOperationalState`, `getTodayRevenue` and `deleteExpiredOperationalState`
default to Postgres `now()`, which is wrong whenever the clock is pinned. The
simulator passes `clock.now()`; so should new callers.

## Access and the change feed

Every route but `/health` is behind `src/lib/auth.js`: the app token for
`/api/live`, `/api/control`, `/api/stats` and `/ws`, the ingest token for
`/api/export`. A new route under those prefixes inherits its scope; a route
anywhere else is open, so put it under one of them.

Every exported table carries `change_txid`/`change_seq`, stamped by trigger.
Never write them yourself. Two rules keep the feed complete: a delete that should
reach the warehouse must be a row-level DELETE (TRUNCATE fires no row triggers,
which is why the reset route deletes), and a new table that should reach the
warehouse needs an entry in `FEED_TABLES`, an Iceberg table in
`theme-park-application/cdp/iceberg/01_tables.sql` with the same column names,
and an entry in the Spark job's `TABLES`.

## Architecture notes

**The DAL is the only snake_case boundary.** Postgres columns are snake_case
(downstream Impala folds identifiers to lowercase); JS domain objects are
camelCase. Every SELECT in `src/db/database.js` aliases explicitly. Nothing above
that layer should see a snake_case key.

**Live visitor state lives in `active_visitor_positions`, not in memory.**
`tick()` reads due positions, generates movements, and writes batches through.
There is no in-memory visitor map and no buffering — a restart resumes every
visitor in the same area. `generateSingleMovement` ignores its `user` argument
(verified), which is why a tick needs no user rows at all; don't reintroduce a
user lookup there.

**Operational state is the cross-service control channel.**
`park_operational_state` holds `(control_type, scope_key) → payload` with an
expiry. The Application's agent system writes it via
`POST /api/control/actions`; the simulator reads it every tick, and it must be
re-read each tick or agent actions appear to do nothing. The simulator reads
these to shorten queues (`processingSpeed`), block areas (`areaLockdown`) and
shift sentiment.

**Agent actions are data, not code.** `src/simulation/agent-actions.js` holds 38
specs, each declaring its control writes, revenue and side effects. Add an action
by adding a spec, not a handler. The d20 effectiveness curve (0.25× on a 1, 2.0×
on a 20) is load-bearing and matches the original behaviour.

**Revenue is derived, never counted.** `purchases` + `revenue_adjustments`. Agent
actions that create revenue write adjustment rows attributed to the agent and
dice roll. Don't add an in-memory revenue counter.

**The scheduler owns all timers.** `src/scheduler.js` registers every periodic
job behind one interface with non-overlapping execution. Never start a timer in
a constructor — the original's cruise service did, and those timers could never
be stopped.

**Run exactly one replica.** Wall-clock timers, no leader election.

**Field operations answer what happens.** `src/simulation/field-ops.js`, run
every minute by the scheduler: every security event gets a team
(`TEAM_FOR_EVENT` in `src/domain/staff.js`, a fixed roster of 36) and a
member on shift; each response is planned when it starts and its dispatched,
on-scene and resolved times are written only when the clock reaches them, and
resolving one resolves its security event. Attractions open and close with the
park, break down (four times as often in an area with equipment past its
predicted failure), are held in bad weather if outdoors, and go into
maintenance; each change is a `ride_events` row, and a breakdown sends Ride
Maintenance. The Application dispatches a team to its own incidents with
`POST /api/control/dispatch`. The backfill writes complete history for past
days and leaves today to the live loop. Rides being down does not yet change
where visitors go.

**`/api/export/query` runs one read-only statement** as `themepark_reader`,
which can SELECT the exported tables and nothing else, in a READ ONLY
transaction, through the extended protocol (one statement only). All three
guards are tested; keep them all.

## Domain vocabulary

`src/domain/constants.js` is the single source of truth for areas,
attractions, restaurants, shops and merchandise, and it throws at load if a
venue references an unknown area. The predecessor carried five conflicting
vocabularies, which is why social posts named restaurants that existed nowhere
and IoT data could not be joined to movements. Anything naming a place reads it
from here.

IoT devices (`src/domain/iot-devices.js`, 64 devices / 14 types) carry a native
`zone` plus a canonical `area` resolved through `src/domain/iot-zones.js`. The
area is deliberately null for parking, perimeter and back-of-house. Adding a
device with an unmapped zone throws.

## Dataset completeness

`scripts/verify-dataset.js` is the gate, and its checks encode real bugs the
predecessor shipped. Treat a failure as a genuine data defect:

- every user has a visit, every visit has a movement
- every area is canonical; IoT joins to movements by area and day
- movements fall on their visit date; social posts land on a day the user visited
- arrival times are distributed (they were a single hardcoded value before)
- cruise passengers link to park users, so the two domains can be joined

If you add an entity, add it to `ROW_FLOORS` or `RUNTIME_ONLY` in that script,
and to the TRUNCATE lists in the test suites and `scripts/backfill.js`.

## Things deliberately left behind

Not ported from the predecessor, and not missing by accident: the ~20 analytics
methods on the old park simulator, the ~40 IoT prediction heuristics, the AI /
Pinecone / agent services, and the 94-route monolith. All are consumer concerns
for the Application repo, to be reimplemented as SQL over Iceberg.
