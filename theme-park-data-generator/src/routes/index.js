'use strict';

/**
 * HTTP surface.
 *
 * Deliberately small. The original index.js registered 94 routes in one
 * 3,555-line file, of which 24 read-only park routes, 10 IoT, 11 cruise, 19
 * AI/vector and 17 agent routes are all consumer concerns that belong to the
 * Application service reading from Impala. What stays here is what only the
 * generator can answer: health, simulation control, the agent control plane,
 * and a thin live read path for the dashboard's sub-5-second needs.
 *
 * Route ordering matters: literal paths are registered before parameterised
 * ones. The original registered `/api/visitors/:userId` at line 685 and
 * `/api/visitors/search` at line 828, so Express matched the parameter first and
 * `/search` was unreachable — it ran the detail handler with userId === "search".
 */

const express = require('express');
const { ACTION_TYPES } = require('../simulation/agent-actions');
const clock = require('../lib/clock');

function asyncRoute(fn) {
  // Without this an async handler that rejects produces an unhandled rejection
  // rather than a 500. The original's uncaughtException handler responded to
  // that by tearing down the whole server.
  return (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
}

function buildRouter({ db, simulator, iot, cruise, scheduler, hub, config, auth = null, fieldOps = null }) {
  const router = express.Router();

  // -------------------------------------------------------------------------
  // Health and introspection
  // -------------------------------------------------------------------------

  const health = asyncRoute(async (req, res) => {
    const dbOk = db.isReady();
    let dbLatencyMs = null;
    if (dbOk) {
      const t = Date.now();
      await db.one('SELECT 1 AS ok');
      dbLatencyMs = Date.now() - t;
    }
    const healthy = dbOk;
    // Open to anyone for the reverse proxy's probe; the detail is app scope.
    if (auth && !auth.check('app', req.headers).ok) {
      return res.status(healthy ? 200 : 503).json({ status: healthy ? 'healthy' : 'degraded' });
    }
    res.status(healthy ? 200 : 503).json({
      status: healthy ? 'healthy' : 'degraded',
      service: 'theme-park-data-generator',
      database: { connected: dbOk, latencyMs: dbLatencyMs },
      simulation: { running: simulator.running },
      websocket: { clients: hub ? hub.clientCount : 0 },
      timestamp: clock.now().toISOString(),
    });
  });

  router.get('/health', health);
  router.get('/api/health', health);

  router.get('/api/stats', asyncRoute(async (req, res) => {
    const counts = await db.tableCounts();
    res.json({
      rowCounts: counts,
      simulator: simulator.stats,
      iot: iot.stats,
      cruise: cruise.stats,
      scheduler: scheduler.status(),
      websocket: hub ? hub.stats : null,
      memory: process.memoryUsage(),
      uptimeSeconds: Math.floor(process.uptime()),
    });
  }));

  router.get('/api/stats/dataset', asyncRoute(async (req, res) => {
    res.json({
      lastGenerationRun: await db.getLastGenerationRun(),
      rowCounts: await db.tableCounts(),
    });
  }));

  // -------------------------------------------------------------------------
  // Live read path
  //
  // Only what cannot tolerate Impala latency. Everything historical or
  // analytical is served by the Application service.
  // -------------------------------------------------------------------------

  router.get('/api/live/state', asyncRoute(async (req, res) => {
    res.json(await simulator.getLiveState());
  }));

  router.get('/api/live/movements', asyncRoute(async (req, res) => {
    const minutes = Math.min(Number(req.query.minutes) || 10, 180);
    const limit = Math.min(Number(req.query.limit) || 100, 1000);
    res.json(await db.getRecentMovements(minutes, limit));
  }));

  router.get('/api/live/visitors', asyncRoute(async (req, res) => {
    const limit = Math.min(Number(req.query.limit) || 500, 5000);
    res.json({
      count: await db.getActiveVisitorCount(),
      areaPopulation: await db.getAreaPopulation(),
      positions: await db.getActiveVisitorPositions(limit),
    });
  }));

  router.get('/api/live/weather', asyncRoute(async (req, res) => {
    res.json(await db.getCurrentWeather());
  }));

  router.get('/api/live/operational-state', asyncRoute(async (req, res) => {
    res.json(await db.getOperationalState(req.query.controlType || null, clock.now()));
  }));

  // -------------------------------------------------------------------------
  // Simulation control
  // -------------------------------------------------------------------------

  router.post('/api/control/simulation/start', asyncRoute(async (req, res) => {
    await simulator.start();
    res.json({ running: true });
  }));

  router.post('/api/control/simulation/stop', asyncRoute(async (req, res) => {
    await simulator.stop();
    res.json({ running: false });
  }));

  router.post('/api/control/visitors/admit', asyncRoute(async (req, res) => {
    const count = Math.min(Number(req.body?.count) || 10, config.simulation.maxActiveVisitors);
    const admitted = await simulator.admitVisitors(count);
    if (hub) hub.broadcast('new_visitors', { count: admitted.length, userIds: admitted });
    res.json({ requested: count, admitted: admitted.length, userIds: admitted });
  }));

  router.post('/api/control/weather/advance', asyncRoute(async (req, res) => {
    const weather = await simulator.updateWeather();
    if (hub) hub.broadcast('weather_update', weather);
    res.json(weather);
  }));

  router.post('/api/control/simulation/reset', asyncRoute(async (req, res) => {
    // Clears live state only. It deliberately does NOT drop the historical
    // dataset — the original's reset deleted from movements, purchases,
    // social_posts and visits outright, which with no backfill path meant the
    // history could not be recovered.
    // DELETE, not TRUNCATE: TRUNCATE fires no row triggers, so the change
    // feed would never tombstone these rows and the warehouse would keep them.
    await db.run('DELETE FROM active_visitor_positions');
    await db.run('DELETE FROM park_operational_state');
    await db.run('UPDATE users SET is_active = false WHERE is_active = true');
    await db.run('UPDATE visits SET is_active = false WHERE is_active = true');
    await simulator.refreshOperationalState();
    if (hub) hub.broadcast('simulation_reset', { at: clock.now().toISOString() });
    res.json({ reset: true, historyPreserved: true });
  }));

  // -------------------------------------------------------------------------
  // Agent control plane
  //
  // This is what replaces the in-process parkSimulator.handleAgentAction() call
  // the original relied on. The Application service's agent system posts here.
  // -------------------------------------------------------------------------

  router.get('/api/control/actions', (req, res) => {
    res.json({ actionTypes: ACTION_TYPES });
  });

  router.post('/api/control/actions', asyncRoute(async (req, res) => {
    const action = req.body || {};
    if (!action.type) {
      return res.status(400).json({ error: 'action.type is required', actionTypes: ACTION_TYPES });
    }

    const source = String(req.get('x-agent-id') || req.body.source || 'operator');
    try {
      const result = await simulator.handleAgentAction(action, { source });
      return res.json({
        applied: true,
        actionType: action.type,
        diceRoll: result.diceRoll,
        outcome: result.label,
        controls: result.controlEntries.map((c) => ({
          controlType: c.controlType, scopeKey: c.scopeKey, expiresAt: c.expiresAt,
        })),
        revenueAmount: result.revenueAmount,
        effects: result.effects,
        ...(result.maintenanceResolved !== undefined ? { maintenanceResolved: result.maintenanceResolved } : {}),
      });
    } catch (err) {
      if (err.code === 'UNKNOWN_ACTION') {
        return res.status(400).json({ error: err.message, actionTypes: err.knownTypes });
      }
      throw err;
    }
  }));

  // -------------------------------------------------------------------------
  // Cruise control (the one cruise write the generator owns)
  // -------------------------------------------------------------------------

  router.post('/api/control/cruise/issues/:issueId/resolve', asyncRoute(async (req, res) => {
    const resolved = await cruise.resolveIssue(req.params.issueId, req.body?.resolvedBy || 'operator');
    res.status(resolved ? 200 : 404).json({ resolved });
  }));

  // Field operations: who is out on a job, and what the rides are doing.
  if (fieldOps) {
    router.get('/api/live/field', asyncRoute(async (req, res) => {
      res.json(await fieldOps.snapshot(clock.now()));
    }));

    router.get('/api/live/field/responses', asyncRoute(async (req, res) => {
      const { sourceType, sourceId } = req.query;
      if (!sourceType || !sourceId) return res.status(400).json({ error: 'sourceType and sourceId are required' });
      return res.json({ responses: await fieldOps.store.responsesFor(String(sourceType), String(sourceId)) });
    }));

    /** Send a field team to one of the Application's incidents. */
    router.post('/api/control/dispatch', asyncRoute(async (req, res) => {
      try {
        const b = req.body || {};
        res.status(201).json(await fieldOps.dispatch({
          incidentId: b.incidentId, team: b.team, zone: b.zone, area: b.area, severity: b.severity,
          by: req.get('x-agent-id') || b.by || 'operator',
        }, clock.now()));
      } catch (err) {
        if (err.status) return res.status(err.status).json({ error: err.message });
        throw err;
      }
    }));
  }

  router.get('/api/live/cruise/fleet', (req, res) => {
    res.json(cruise.getFleet());
  });

  return router;
}

module.exports = { buildRouter, asyncRoute };
