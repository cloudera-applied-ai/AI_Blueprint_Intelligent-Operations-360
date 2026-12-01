# Cloudera Blueprint: Intelligent Operations 360

[![Author-Michael Schuler](https://img.shields.io/badge/Author-Michael%20Schuler-555555)](https://github.com/thesneakernet01)
[![License](https://img.shields.io/badge/License-Apache%202.0-blue.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-22%2B-green.svg)](theme-park-application/package.json)
[![Cloudera Blueprint](https://img.shields.io/badge/Cloudera-Blueprint-f96702.svg)](METADATA.yaml)
[![Stars](https://img.shields.io/github/stars/cloudera-applied-ai/AI_Blueprint_Intelligent-Operations-360?logo=github&cacheSeconds=300)](https://github.com/cloudera-applied-ai/AI_Blueprint_Intelligent-Operations-360/stargazers)
[![Forks](https://img.shields.io/github/forks/cloudera-applied-ai/AI_Blueprint_Intelligent-Operations-360?logo=github&cacheSeconds=300)](https://github.com/cloudera-applied-ai/AI_Blueprint_Intelligent-Operations-360/network/members)

> A simulated theme park and one operations console over it: a command center for safety, security, maintenance and guest flow, an incident queue worked through playbooks with field teams, an agent harness, and an LLM shift handover—deployed as a **Cloudera AI** AMP with a Docker-hosted data generator.

## Table of Contents

- [Overview](#overview)
- [Demo](#demo)
- [Use Case](#use-case)
- [Key Features](#key-features)
- [Quickstart / Guide](#quickstart--guide)
- [Architecture / Software Components](#architecture--software-components)
- [Target Audience](#target-audience)
- [Repository Structure](#repository-structure)
- [Prerequisites](#prerequisites)
- [Hardware Requirements](#hardware-requirements)
- [Documentation](#documentation)
- [License](#license)

## Overview

**Intelligent Operations 360** is a Cloudera AI launchable blueprint that demonstrates unified park operations on a realistic simulated dataset. The **Operations 360** dashboard runs in Cloudera AI; a companion **data generator** (Docker) simulates guests, IoT, rides, cruise fleet activity, and field teams into Postgres. Analytics use read-only SQL against the generator; live state, WebSockets, and control actions flow over HTTPS through a token-separated API. The Settings page surfaces Cloudera DataFlow (NiFi), Streams Messaging (Kafka), Data Engineering (Spark), Iceberg, the Data Warehouse (Impala), and Cloudera AI as **mock connectors** fed by real row throughput—while reference pipeline assets in `theme-park-application/cdp/` show how you would wire the same feed on a full CDP stack.

## Demo

Record or host a walkthrough after you complete [Quickstart / Guide](#quickstart--guide): open the command center, trigger or acknowledge an incident, run a playbook step, and review the agent harness and LLM shift handover on **Settings**.

_Add a [Reprise](https://www.getreprise.com/) or video link in [`METADATA.yaml`](METADATA.yaml) when a public demo is published._

## Use Case

**Problem:** Operations leaders for large venues need one place to see safety, security, maintenance, and guest-flow signals, coordinate field teams, and hand shifts between operators—with a path to land the same patterns on Cloudera data services.

**Outcome:** Teams deploy a governed Cloudera AI application, connect it to streaming park data, practice incident response and agent-assisted playbooks, and optionally adopt the bundled NiFi / Kafka / Spark / Iceberg reference design for production-scale ingestion.

## Key Features

- **Command center** across safety, security, maintenance, guest flow, incidents, playbooks, and commercial views.
- **Agent harness** with specialists, policy gates, approvals, and audit for park control actions.
- **LLM shift handover** via Cloudera AI Inference or Mistral AI (configurable on Settings).
- **Dual-token generator API**: ingest scope for read-only SQL and analytics; app scope for live API, `/ws`, and control plane.
- **Mock Cloudera platform connectors** with throughput and freshness driven by data actually arriving from the generator.
- **Reference CDP pipeline** (NiFi flow, Spark job, Iceberg DDL) kept under `theme-park-application/cdp/`.

## Quickstart / Guide

### 1. Clone and prepare the generator (Docker)

Run the data generator on a host reachable from Cloudera AI (HTTPS reverse proxy recommended).

```bash
git clone https://github.com/cloudera-applied-ai/AI_Blueprint_Intelligent-Operations-360.git
cd AI_Blueprint_Intelligent-Operations-360
cp .env.example .env    # POSTGRES_PASSWORD, CONFIG_ENCRYPTION_KEY, both tokens (see below)
docker compose up -d --build
curl https://generator.example.com/health    # {"status":"healthy"}
```

- Point the reverse proxy at port **8707** (`GENERATOR_PORT`); it must pass WebSocket upgrades for `/ws`.
- On first start with an empty database, `AUTO_BACKFILL` loads `BACKFILL_DAYS` of history (about a minute for 365 days).
- If the simulation is paused:
  `curl -XPOST -H "Authorization: Bearer $GENERATOR_TOKEN" https://generator.example.com/api/control/simulation/start`

#### Generator tokens

Create two distinct secrets on the generator host:

```bash
openssl rand -hex 32    # GENERATOR_TOKEN (app scope)
openssl rand -hex 32    # GENERATOR_INGEST_TOKEN (ingest scope)
```

| Token | Held by | Opens |
| --- | --- | --- |
| `GENERATOR_TOKEN` | Cloudera AI application (server-side) | Live API, `/ws`, `/api/control/*`, `/api/stats` |
| `GENERATOR_INGEST_TOKEN` | Cloudera AI application (server-side) | `/api/export/*` only: read-only SQL and change feed |

Put both in the generator `.env`, restart `docker compose`, verify with `curl`, then enter the same values in the application's **Settings** page.

### 2. Launch the Cloudera AI AMP

Create a **Cloudera AI** project from this repository. It reads [`.project-metadata.yaml`](.project-metadata.yaml) and:

1. Runs **Install dependencies** (Node.js 22 in user space, npm packages).
2. Runs **Build frontend** (dashboard bundle).
3. Starts **Theme Park Operations** (`cml/start_app.py`).

Open the application URL → **Settings** → **Data generator**: enter the generator URL, app token, and ingest token → **Save settings** → **Check connection**.

Optional: configure **Cloudera AI Inference** or **Mistral AI** on Settings for LLM playbooks and shift handover; choose **Off** for rule-based playbooks only.

### 3. Develop locally (optional)

```bash
docker compose up -d
cd theme-park-application
QUERY_ENGINE=postgres PGHOST=localhost \
  GENERATOR_URL=http://localhost:8707 GENERATOR_TOKEN=<app token> npm run dev
```

Run `npm test` in `theme-park-application/` and `theme-park-data-generator/` (generator tests truncate their database—use a throwaway instance).

## Architecture / Software Components

```
                         read-only SQL (ingest token)
generator (Docker) <--------------------------------------- application (Cloudera AI)
   ^   live views, /ws, agent actions, dispatch (app token)        ^
   +---------------------------------------------------------------+
                                                                  browsers, same origin
```

![Architecture overview](assets/architecture.png)

| Layer | Role |
| --- | --- |
| **theme-park-data-generator** | Simulates the park into Postgres; serves live API, `/ws`, export/query, and control plane |
| **theme-park-application** | React dashboard, analytics API, incidents, playbooks, agent harness, LLM integration |
| **Cloudera AI (AMP)** | Installs, builds, and runs the application via `cml/` scripts |
| **Mock CDP connectors** | Settings UI reflects NiFi, Kafka, Spark, Iceberg, Impala, and CAI without live CDP credentials |
| **Reference pipeline** (`cdp/`) | NiFi flow, Spark streaming to Iceberg, DDL—intended for full CDP deployments |

**Data path:** Analytics run as read-only SQL against the generator (`POST /api/export/query`). Commands and live state use the app token on the generator's HTTPS API. Park actions pass the agent harness policy or an operator confirmation first.

## Target Audience

- **Solution architects** designing operations or venue analytics on Cloudera AI and CDP
- **Sales engineers** demonstrating agents, LLM handover, and data-in-motion storylines
- **Developers** extending dashboards, playbooks, or the generator simulation
- **Operations / IoT stakeholders** evaluating a unified command center UX

## Repository Structure

| Path | Description |
| --- | --- |
| `assets/` | Architecture diagram (`architecture.drawio`, `architecture.png`) |
| `cml/` | Cloudera AI AMP install, build, and start scripts |
| `theme-park-application/` | Operations 360 app, API, agent harness; `cdp/` reference pipeline |
| `theme-park-data-generator/` | Postgres simulation, export API, field ops, WebSocket broadcast |
| `docker-compose.yml` | Postgres and generator for on-prem / lab hosting |
| `.project-metadata.yaml` | CAI project task definitions |
| `METADATA.yaml` | Blueprint catalog metadata ([standard schema](https://github.com/kevinbtalbert/Cloudera-Blueprints-Standard)) |
| `NOTICE.txt` | Third-party license notices |

## Prerequisites

- **Cloudera AI** project with permission to run jobs and applications
- **Docker** host (or VM) for the generator, with HTTPS reverse proxy and WebSocket support
- **Two generator tokens** (app + ingest) as described above
- **Optional LLM:** Cloudera AI Inference endpoint (OpenAI-compatible `/v1`) or Mistral API key
- **Tools:** `git`, `docker`, `docker compose`, `openssl`; Node.js 22+ for local dev (`theme-park-application/package.json`)

## Hardware Requirements

| Deployment | Minimum |
| --- | --- |
| **Cloudera AI application** (AMP defaults) | 2 vCPU, 4 GiB RAM per job/app in `.project-metadata.yaml` |
| **Data generator + Postgres** (lab) | 4 vCPU, 8 GiB RAM, SSD for Postgres; scale with `BACKFILL_DAYS` and guest counts |
| **Local development** | Same generator sizing; developer machine with Node 22 for `npm run dev` |

## Documentation

- [theme-park-application/README.md](theme-park-application/README.md) — API, settings files, `VITE_*` build variables, page map
- [theme-park-application/cdp/CLAUDE.md](theme-park-application/cdp/CLAUDE.md) — reference pipeline contracts
- [Cloudera AI documentation](https://docs.cloudera.com/) — projects, applications, and jobs
- **Catalog fields:** [`METADATA.yaml`](METADATA.yaml) — see [Cloudera Blueprints Standard](https://github.com/kevinbtalbert/Cloudera-Blueprints-Standard)

### Application pages (at a glance)

| Page | Path | Focus |
| --- | --- | --- |
| Command Center | `/` | Domain health, zone map, incidents, attractions, field teams, handover |
| Incidents | `/incidents` | Filters, SLAs, response times |
| Safety / Security / Maintenance / Guest Flow | `/safety` … `/guest-flow` | Domain dashboards |
| Playbooks | `/playbooks` | Response steps and field teams |
| Agents | `/agents` | Harness specialists, cycles, approvals |
| Business views | `/business/*` | Commercial, guests, sourcing, port operations |
| Settings | `/settings` | Cloudera connectors, generator, LLM, service status |

## License

This project is licensed under the [Apache License 2.0](LICENSE).