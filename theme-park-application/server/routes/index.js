'use strict';

/**
 * HTTP surface.
 *
 * Replaces the consumer-side portion of the original 94-route monolith: 24
 * read-only park routes, 10 IoT, 11 cruise, 19 AI/vector and 17 agent routes.
 *
 * Route ordering: literal paths are registered before parameterised ones.
 * The original registered `/api/visitors/:userId` before
 * `/api/visitors/search`, so Express matched the parameter and `/search` ran the
 * detail handler with userId === "search" — the search endpoint was unreachable
 * for the life of the project. The `/customers/search` route below is
 * deliberately declared above `/customers/:userId`, and there is a test for it.
 */

const express = require('express');

const config = require('../config');

const park = require('../analytics/park');
const social = require('../analytics/social');
const customers = require('../analytics/customers');
const iot = require('../analytics/iot');
const cruise = require('../analytics/cruise');
const park360 = require('../analytics/park360');
const ops = require('../analytics/ops');
const operations = require('../analytics/operations');
const playbooks = require('../services/playbooks');
const { handover } = require('../services/handover');
const { riskOf } = require('../harness/policy');
const { PERIODS } = require('../db/sql');

function asyncRoute(fn) {
  return (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
}

function buildRouter(ctx) {
  const { engine, generator, ai, vector, agents, notifier, deployment = null, platform = null, incidents = null } = ctx;
  const router = express.Router();

  // Changing settings or deploying is for this dashboard's own pages: refuse a
  // browser request another site started (CORS may let its preflight through).
  // The browser sets Sec-Fetch-Site itself, and it survives the Cloudera AI
  // proxy, which may rewrite Host. same-site is refused outside development:
  // other applications in the same workspace share the site.
  const allowedSites = new Set(['same-origin', 'none', ...(config.env === 'development' ? ['same-site'] : [])]);
  const sameOrigin = (req, res, next) => {
    const site = req.get('sec-fetch-site');
    if (site && !allowedSites.has(site)) {
      return res.status(403).json({ error: 'Settings can only be changed from this dashboard' });
    }
    return next();
  };

  // -------------------------------------------------------------------------
  // Health
  // -------------------------------------------------------------------------

  const health = asyncRoute(async (req, res) => {
    const [generatorProbe] = await Promise.all([generator.probe()]);
    const engineOk = engine.isReady();
    // Degraded rather than unhealthy when the generator is unreachable: the
    // historical dashboard still works without it, only the live panels stop.
    const status = engineOk ? (generatorProbe.reachable ? 'healthy' : 'degraded') : 'unhealthy';

    res.status(status === 'unhealthy' ? 503 : 200).json({
      status,
      service: 'theme-park-application',
      queryEngine: { engine: engine.engineName, ready: engineOk },
      generator: generatorProbe,
      llm: { configured: ai.isConfigured() },
      vectorSearch: { available: vector.isAvailable() },
      agents: agents.report(),
      timestamp: new Date().toISOString(),
    });
  });

  router.get('/health', health);
  router.get('/api/health', health);

  router.get('/api/stats', asyncRoute(async (req, res) => {
    res.json({
      queryEngine: engine.report(),
      generator: generator.report(),
      llm: ai.report(),
      vectorSearch: vector.report(),
      agents: agents.report(),
      notifications: notifier ? notifier.report() : null,
      memory: process.memoryUsage(),
      uptimeSeconds: Math.floor(process.uptime()),
    });
  }));

  router.get('/api/meta/periods', (req, res) => {
    res.json({ periods: Object.entries(PERIODS).map(([k, v]) => ({ key: k, ...v })) });
  });

  // /api/live/* and /api/control/* are proxied to the generator in
  // server/index.js (server/lib/generator-proxy.js), before this router.

  // -------------------------------------------------------------------------
  // Park analytics
  // -------------------------------------------------------------------------

  router.get('/api/analytics/revenue', asyncRoute(async (req, res) => {
    res.json(await park.revenue(engine, { period: req.query.period }));
  }));

  router.get('/api/analytics/revenue/series', asyncRoute(async (req, res) => {
    res.json(await park.revenueSeries(engine, { period: req.query.period }));
  }));

  router.get('/api/analytics/visitors', asyncRoute(async (req, res) => {
    res.json(await park.visitors(engine, { period: req.query.period }));
  }));

  router.get('/api/analytics/arrivals', asyncRoute(async (req, res) => {
    res.json(await park.arrivalsByHour(engine, { period: req.query.period }));
  }));

  router.get('/api/analytics/attractions', asyncRoute(async (req, res) => {
    res.json(await park.attractions(engine, { period: req.query.period, top: req.query.top }));
  }));

  router.get('/api/analytics/attractions/hourly', asyncRoute(async (req, res) => {
    res.json(await park.attractionsByHour(engine, {
      day: req.query.day || null, attraction: req.query.attraction || null,
    }));
  }));

  router.get('/api/analytics/areas', asyncRoute(async (req, res) => {
    res.json(await park.areas(engine, { period: req.query.period }));
  }));

  router.get('/api/analytics/trends', asyncRoute(async (req, res) => {
    res.json(await park.trends(engine, { period: req.query.period }));
  }));

  router.get('/api/analytics/weather-impact', asyncRoute(async (req, res) => {
    res.json(await park.weatherImpact(engine, { period: req.query.period }));
  }));

  // -------------------------------------------------------------------------
  // Social
  // -------------------------------------------------------------------------

  router.get('/api/social/sentiment', asyncRoute(async (req, res) => {
    res.json(await social.sentiment(engine, { period: req.query.period }));
  }));

  router.get('/api/social/sentiment/series', asyncRoute(async (req, res) => {
    res.json(await social.sentimentSeries(engine, { period: req.query.period }));
  }));

  router.get('/api/social/sentiment/areas', asyncRoute(async (req, res) => {
    res.json(await social.sentimentByArea(engine, { period: req.query.period }));
  }));

  router.get('/api/social/negative', asyncRoute(async (req, res) => {
    res.json(await social.negativePosts(engine, { period: req.query.period, top: req.query.top }));
  }));

  router.get('/api/social/balanced', asyncRoute(async (req, res) => {
    res.json(await social.balancedPosts(engine, {
      period: req.query.period, perSentiment: req.query.perSentiment,
    }));
  }));

  router.get('/api/social/engagement', asyncRoute(async (req, res) => {
    res.json(await social.engagement(engine, { period: req.query.period }));
  }));

  // -------------------------------------------------------------------------
  // Customers
  //
  // Literal paths first. /search and /segments must be declared above
  // /:userId or Express will match the parameter.
  // -------------------------------------------------------------------------

  router.get('/api/customers/search', asyncRoute(async (req, res) => {
    res.json(await customers.search(engine, { q: req.query.q, pageSize: req.query.pageSize }));
  }));

  router.get('/api/customers/segments', asyncRoute(async (req, res) => {
    res.json(await customers.segments(engine));
  }));

  router.get('/api/customers/value-tiers', asyncRoute(async (req, res) => {
    res.json(await customers.valueTiers(engine));
  }));

  router.get('/api/customers/top-spenders', asyncRoute(async (req, res) => {
    res.json(await customers.topSpenders(engine, { top: req.query.top, period: req.query.period }));
  }));

  router.get('/api/customers', asyncRoute(async (req, res) => {
    res.json(await customers.list(engine, {
      page: req.query.page, pageSize: req.query.pageSize, sortBy: req.query.sortBy,
    }));
  }));

  // Parameterised route last.
  router.get('/api/customers/:userId', asyncRoute(async (req, res) => {
    const detail = await customers.detail(engine, req.params.userId);
    if (!detail) return res.status(404).json({ error: 'Customer not found', userId: req.params.userId });
    return res.json(detail);
  }));

  // -------------------------------------------------------------------------
  // IoT
  // -------------------------------------------------------------------------

  router.get('/api/iot/devices', asyncRoute(async (req, res) => {
    res.json(await iot.devices(engine));
  }));

  router.get('/api/iot/devices/stale', asyncRoute(async (req, res) => {
    res.json(await iot.staleDevices(engine, { minutes: req.query.minutes }));
  }));

  router.get('/api/iot/readings/latest', asyncRoute(async (req, res) => {
    res.json(await iot.latestReadings(engine, {
      deviceType: req.query.deviceType || null, top: req.query.top, hours: req.query.hours,
    }));
  }));

  router.get('/api/iot/readings/series', asyncRoute(async (req, res) => {
    res.json(await iot.metricSeries(engine, {
      metric: req.query.metric, deviceId: req.query.deviceId || null, hours: req.query.hours,
    }));
  }));

  router.get('/api/iot/crowd-density', asyncRoute(async (req, res) => {
    res.json(await iot.crowdDensity(engine, { hours: req.query.hours }));
  }));

  router.get('/api/iot/anomalies', asyncRoute(async (req, res) => {
    res.json(await iot.anomalies(engine, {
      period: req.query.period, severity: req.query.severity || null, top: req.query.top,
    }));
  }));

  router.get('/api/iot/anomalies/summary', asyncRoute(async (req, res) => {
    res.json(await iot.anomalySummary(engine, { period: req.query.period }));
  }));

  router.get('/api/iot/maintenance', asyncRoute(async (req, res) => {
    res.json(await iot.maintenance(engine, { top: req.query.top }));
  }));

  router.get('/api/iot/security', asyncRoute(async (req, res) => {
    res.json(await iot.security(engine, { period: req.query.period, top: req.query.top }));
  }));

  router.get('/api/iot/energy', asyncRoute(async (req, res) => {
    res.json(await iot.energy(engine, { period: req.query.period }));
  }));

  // -------------------------------------------------------------------------
  // Operations overview — everything the ops console watches, in one call
  // -------------------------------------------------------------------------

  // Every open console polls this. Concurrent requests share one computation,
  // and a result is reused for a few seconds, so ten screens cost one set of
  // queries rather than ten. The per-query cache sits underneath this.
  const OPS_REUSE_MS = 5000;
  let opsInflight = null;
  let opsLast = null;

  router.get('/api/ops/overview', asyncRoute(async (req, res) => {
    if (opsLast && Date.now() - opsLast.at < OPS_REUSE_MS) return res.json(opsLast.body);
    if (!opsInflight) {
      opsInflight = ops.overview(engine, {
        generator, agents, ai, vector, agentsEnabled: config.agents.enabled,
      })
        .then((body) => { opsLast = { at: Date.now(), body }; return body; })
        .finally(() => { opsInflight = null; });
    }
    return res.json(await opsInflight);
  }));

  // Operations 360: the Command Center and one payload per domain page.
  let ccInflight = null;
  let ccLast = null;
  router.get('/api/ops/command-center', asyncRoute(async (req, res) => {
    if (ccLast && Date.now() - ccLast.at < OPS_REUSE_MS) return res.json(ccLast.body);
    if (!ccInflight) {
      ccInflight = operations.commandCenter(engine, { generator })
        .then((body) => { ccLast = { at: Date.now(), body }; return body; })
        .finally(() => { ccInflight = null; });
    }
    return res.json(await ccInflight);
  }));

  router.get('/api/ops/safety', asyncRoute(async (req, res) => {
    res.json(await operations.safety(engine, { period: req.query.period || 'week' }));
  }));

  router.get('/api/ops/security', asyncRoute(async (req, res) => {
    res.json(await operations.security(engine, { period: req.query.period || 'week' }));
  }));

  router.get('/api/ops/maintenance', asyncRoute(async (req, res) => {
    res.json(await operations.maintenance(engine, { period: req.query.period || 'month' }));
  }));

  router.get('/api/ops/guest-flow', asyncRoute(async (req, res) => {
    res.json(await operations.guestFlow(engine, { period: req.query.period || 'today' }));
  }));

  // -------------------------------------------------------------------------
  // Park 360 — one view per operating persona
  // -------------------------------------------------------------------------

  router.get('/api/park360/safety-health', asyncRoute(async (req, res) => {
    res.json(await park360.safetyHealth(engine, { period: req.query.period }));
  }));

  router.get('/api/park360/engineering', asyncRoute(async (req, res) => {
    res.json(await park360.engineering(engine, { period: req.query.period }));
  }));

  router.get('/api/park360/sourcing', asyncRoute(async (req, res) => {
    res.json(await park360.sourcing(engine, { period: req.query.period }));
  }));

  // -------------------------------------------------------------------------
  // Cruise
  // -------------------------------------------------------------------------

  router.get('/api/cruise/fleet', asyncRoute(async (req, res) => {
    res.json(await cruise.fleet(engine));
  }));

  router.get('/api/cruise/lines', asyncRoute(async (req, res) => {
    res.json(await cruise.byLine(engine, { period: req.query.period }));
  }));

  router.get('/api/cruise/operations/series', asyncRoute(async (req, res) => {
    res.json(await cruise.operationsSeries(engine, {
      period: req.query.period, shipId: req.query.shipId || null,
    }));
  }));

  router.get('/api/cruise/positions', asyncRoute(async (req, res) => {
    res.json(await cruise.positions(engine, { hours: req.query.hours }));
  }));

  router.get('/api/cruise/issues', asyncRoute(async (req, res) => {
    res.json(await cruise.issues(engine, {
      period: req.query.period, openOnly: req.query.openOnly === 'true', top: req.query.top,
    }));
  }));

  router.get('/api/cruise/issues/resolution-times', asyncRoute(async (req, res) => {
    res.json(await cruise.resolutionTimes(engine, { period: req.query.period }));
  }));

  router.get('/api/cruise/passengers/mix', asyncRoute(async (req, res) => {
    res.json(await cruise.passengerMix(engine, { period: req.query.period }));
  }));

  router.get('/api/cruise/tourism', asyncRoute(async (req, res) => {
    res.json(await cruise.tourism(engine, { period: req.query.period }));
  }));

  router.post('/api/cruise/issues/:issueId/resolve', asyncRoute(async (req, res) => {
    res.json(await generator.resolveCruiseIssue(req.params.issueId, req.body?.resolvedBy));
  }));

  // -------------------------------------------------------------------------
  // Incidents, playbooks and the shift handover
  // -------------------------------------------------------------------------

  /** Who is acting, as the page says: free text, trimmed. There is no login. */
  const actor = (req) => String(req.body?.by || 'operator').replace(/[^\w .'-]/g, '').trim().slice(0, 40) || 'operator';

  router.get('/api/playbooks', (req, res) => {
    res.json({ playbooks: playbooks.list(), teams: playbooks.TEAMS });
  });

  if (incidents) {
    router.get('/api/incidents', asyncRoute(async (req, res) => {
      // A page load should not wait for the timer to see the newest events.
      if (!incidents.lastSync || Date.now() - new Date(incidents.lastSync.at).getTime() > 30_000) {
        await incidents.sync().catch(() => {});
      }
      res.json({
        incidents: incidents.list({
          status: req.query.status || null, domain: req.query.domain || null, limit: req.query.limit,
        }),
        metrics: incidents.metrics({ hours: Number(req.query.hours) || 24 }),
      });
    }));

    router.get('/api/incidents/metrics', (req, res) => {
      res.json(incidents.metrics({ hours: Number(req.query.hours) || 24 }));
    });

    router.get('/api/incidents/:id', (req, res) => {
      res.json(incidents.view(incidents.get(req.params.id)));
    });

    router.post('/api/incidents/:id/acknowledge', sameOrigin, (req, res) => {
      res.json(incidents.view(incidents.acknowledge(req.params.id, { by: actor(req), note: req.body?.note })));
    });

    /**
     * Dispatch a team: recorded on the incident here, and sent to the
     * generator's field operations, which picks the person and works the job.
     * The incident still records the dispatch if the generator cannot be reached.
     */
    const sendTeam = async (inc, team, by) => {
      try {
        const sent = await generator.dispatchTeam({
          incidentId: inc.id, team, zone: inc.zone, area: inc.area, severity: inc.severity,
        }, by);
        return `${sent.staffName} (${sent.team}) assigned`;
      } catch (err) {
        return `field operations unreachable (${err.message}); dispatch recorded here only`;
      }
    };

    router.post('/api/incidents/:id/dispatch', sameOrigin, asyncRoute(async (req, res) => {
      const by = actor(req);
      const inc = incidents.dispatch(req.params.id, { by, team: req.body?.team, note: req.body?.note });
      const note = await sendTeam(inc, inc.team, by);
      res.json(incidents.view(incidents.note(inc.id, { by: 'field operations', note })));
    }));

    router.post('/api/incidents/:id/resolve', sameOrigin, (req, res) => {
      res.json(incidents.view(incidents.resolve(req.params.id, {
        by: actor(req), note: req.body?.note, resolution: req.body?.resolution,
      })));
    });

    router.post('/api/incidents/:id/note', sameOrigin, (req, res) => {
      res.json(incidents.view(incidents.note(req.params.id, { by: actor(req), note: req.body?.note })));
    });

    /**
     * Do one playbook step. A manual step is recorded; a dispatch step
     * dispatches its team; an action step runs on the generator's control
     * plane through the harness, which records it, and needs `confirm` when
     * its risk is high.
     */
    router.post('/api/incidents/:id/steps/:stepId', sameOrigin, asyncRoute(async (req, res) => {
      const inc = incidents.get(req.params.id);
      const step = inc.playbook.steps.find((s) => s.id === req.params.stepId);
      if (!step) return res.status(400).json({ error: `Unknown step "${req.params.stepId}"` });
      const by = actor(req);
      if (step.kind === 'dispatch') {
        let outcome = `${step.team} dispatched`;
        if (inc.status !== 'resolved') {
          incidents.dispatch(inc.id, { by, team: step.team });
          outcome = await sendTeam(inc, step.team, by);
        }
        return res.json(incidents.view(incidents.step(inc.id, { stepId: step.id, by, outcome })));
      }
      if (step.kind === 'action') {
        const risk = riskOf(step.action);
        if (risk === 'high' && !req.body?.confirm) {
          return res.status(409).json({ error: `${step.label} is a high-risk action: confirm it to run`, risk, needsConfirm: true });
        }
        const target = inc.area ? { area: inc.area } : inc.zone ? { area: inc.zone } : {};
        const result = await agents.operatorAction({ type: step.action, ...target, priority: inc.severity, reason: inc.title },
          { by, incidentId: inc.id });
        const outcome = result.executed ? `ran ${step.action}${result.outcome ? ` (${result.outcome})` : ''}` : `failed: ${result.error}`;
        const updated = incidents.step(inc.id, { stepId: step.id, by, outcome });
        return res.status(result.executed ? 200 : 502).json({ ...incidents.view(updated), actionResult: result });
      }
      return res.json(incidents.view(incidents.step(inc.id, { stepId: step.id, by, outcome: req.body?.outcome || null })));
    }));

    router.post('/api/ops/handover', sameOrigin, asyncRoute(async (req, res) => {
      const hours = Math.min(Math.max(Number(req.body?.hours) || 8, 1), 24);
      res.json(await handover({ engine, generator, incidents, ai, hours }));
    }));
  }

  // -------------------------------------------------------------------------
  // Deployment settings (Settings page)
  // -------------------------------------------------------------------------

  if (deployment) {
    router.get('/api/settings/deployment', (req, res) => {
      res.json(deployment.view());
    });

    router.put('/api/settings/deployment', sameOrigin, (req, res) => {
      res.json(deployment.save(req.body || {}));
    });

    /** Try the saved generator tokens and the analytics source. Never throws. */
    router.post('/api/settings/deployment/check', sameOrigin, asyncRoute(async (req, res) => {
      const attempt = async (fn) => {
        const started = Date.now();
        try {
          const detail = await fn();
          return { ok: true, detail, ms: Date.now() - started };
        } catch (err) {
          return { ok: false, error: err.status ? `${err.message} (${err.payload?.error || 'refused'})` : err.message };
        }
      };
      const unset = (key) => { throw new Error(`${key} is not set`); };
      res.json({
        generator: await attempt(async () => {
          if (!deployment.get('GENERATOR_TOKEN')) unset('GENERATOR_TOKEN');
          await generator.request('/api/live/state');
          return generator.baseUrl;
        }),
        ingest: await attempt(async () => {
          const token = deployment.get('GENERATOR_INGEST_TOKEN') || unset('GENERATOR_INGEST_TOKEN');
          const feed = await generator.request('/api/export/tables',
            { headers: { 'X-Generator-Token': token }, token: null });
          return `${(feed?.tables || []).length} tables in the change feed`;
        }),
        analytics: await attempt(async () => {
          if (!deployment.get('GENERATOR_INGEST_TOKEN')) unset('GENERATOR_INGEST_TOKEN');
          const rows = await engine.query('SELECT COUNT(*) AS n FROM iot_devices', { cache: false, label: 'settings.check' });
          return `${rows[0]?.n ?? 0} devices readable`;
        }),
      });
    }));
  }

  // The Cloudera services, as mock connectors (services/cloudera-platform.js).
  if (platform) {
    router.get('/api/platform/status', asyncRoute(async (req, res) => {
      res.json(await platform.status());
    }));
  }

  // -------------------------------------------------------------------------
  // AI
  // -------------------------------------------------------------------------

  router.get('/api/ai/status', (req, res) => {
    res.json(ai.report());
  });

  /**
   * LLM provider settings, entered on the Settings page. Keys go in and never
   * come back out: GET reports only whether one is saved and its last four
   * characters. An empty apiKey on PUT keeps the saved key.
   */
  router.get('/api/ai/settings', (req, res) => {
    res.json(ai.settings.view());
  });

  router.put('/api/ai/settings', sameOrigin, (req, res) => {
    res.json({ settings: ai.saveSettings(req.body || {}), status: ai.report() });
  });

  router.post('/api/ai/settings/test', sameOrigin, asyncRoute(async (req, res) => {
    res.json(await ai.testSettings(req.body || {}));
  }));

  /**
   * Grounded chat.
   *
   * Context is assembled from real queries chosen by keyword, so the model
   * summarises data rather than inventing it. The original had a keyword
   * fast-path that bypassed the model entirely and threw a ReferenceError every
   * time it matched.
   */
  router.post('/api/ai/chat', asyncRoute(async (req, res) => {
    const message = String(req.body?.message || '').trim();
    if (!message) return res.status(400).json({ error: 'message is required' });

    const period = req.body?.period || 'week';
    const lower = message.toLowerCase();
    const context = {};

    const wants = (...words) => words.some((w) => lower.includes(w));

    // Always include the headline numbers so any answer is anchored.
    context.revenue = await park.revenue(engine, { period });
    context.visitors = await park.visitors(engine, { period });

    if (wants('negative', 'complain', 'unhappy', 'angry', 'detractor')) {
      context.negativePosts = await social.negativePosts(engine, { period, top: 10 });
      context.sentimentByArea = await social.sentimentByArea(engine, { period });
    }
    if (wants('sentiment', 'social', 'post', 'review')) {
      context.sentiment = await social.sentiment(engine, { period });
    }
    if (wants('queue', 'wait', 'line', 'attraction', 'ride')) {
      context.attractions = await park.attractions(engine, { period, top: 10 });
    }
    if (wants('area', 'crowd', 'congest', 'busy')) {
      context.areas = await park.areas(engine, { period });
    }
    if (wants('weather', 'rain', 'temperature')) {
      context.weatherImpact = await park.weatherImpact(engine, { period });
    }
    if (wants('sensor', 'iot', 'anomal', 'maintenance', 'device')) {
      context.anomalies = await iot.anomalySummary(engine, { period });
      context.maintenance = await iot.maintenance(engine, { top: 10 });
    }
    if (wants('cruise', 'ship', 'passenger', 'tourism')) {
      context.cruise = await cruise.tourism(engine, { period });
      context.cruiseIssues = await cruise.issues(engine, { period, openOnly: true, top: 10 });
    }
    if (wants('customer', 'guest', 'spender', 'loyal', 'churn')) {
      context.segments = await customers.segments(engine);
      context.topSpenders = await customers.topSpenders(engine, { top: 10, period });
    }
    if (wants('trend', 'compare', 'growth', 'change')) {
      context.trends = await park.trends(engine, { period });
    }

    const result = await ai.chat(message, context, { history: req.body?.history || [] });
    return res.json(result);
  }));

  router.post('/api/ai/insight', asyncRoute(async (req, res) => {
    const topic = String(req.body?.topic || '').trim();
    if (!topic) return res.status(400).json({ error: 'topic is required' });
    const period = req.body?.period || 'week';

    const builders = {
      revenue: () => park.revenue(engine, { period }),
      attractions: () => park.attractions(engine, { period }),
      areas: () => park.areas(engine, { period }),
      sentiment: () => social.sentiment(engine, { period }),
      iot: () => iot.anomalySummary(engine, { period }),
      cruise: () => cruise.tourism(engine, { period }),
      customers: () => customers.valueTiers(engine),
      weather: () => park.weatherImpact(engine, { period }),
    };

    const builder = builders[topic];
    if (!builder) {
      return res.status(400).json({ error: `Unknown topic "${topic}"`, topics: Object.keys(builders) });
    }

    const data = await builder();
    return res.json(await ai.insight(topic, data, { instruction: req.body?.focus }));
  }));

  // -------------------------------------------------------------------------
  // Vector search
  // -------------------------------------------------------------------------

  router.get('/api/vector/status', asyncRoute(async (req, res) => {
    // 200 either way: "not configured" is a status, not a failure. Search and
    // reindex still answer 503 when unavailable.
    if (!vector.isAvailable()) return res.json(vector.report());
    return res.json({ ...vector.report(), index: await vector.indexStats() });
  }));

  router.post('/api/vector/search', asyncRoute(async (req, res) => {
    const query = String(req.body?.query || '').trim();
    if (!query) return res.status(400).json({ error: 'query is required' });
    return res.json({
      query,
      results: await vector.search(query, { topK: req.body?.topK, filter: req.body?.filter }),
    });
  }));

  router.post('/api/vector/reindex', asyncRoute(async (req, res) => {
    res.json(await vector.indexCustomers({ limit: req.body?.limit }));
  }));

  // -------------------------------------------------------------------------
  // Agent harness — orchestrator, specialists, approvals, audit trail
  // -------------------------------------------------------------------------

  const by = (req) => String(req.body?.by || req.get('x-operator') || 'operator').slice(0, 80);

  router.get('/api/harness', (req, res) => {
    res.json({ ...agents.status(), specialists: agents.list() });
  });

  router.get('/api/harness/agents', (req, res) => res.json(agents.list()));

  router.post('/api/harness/cycle', asyncRoute(async (req, res) => {
    const only = Array.isArray(req.body?.agents) ? req.body.agents.map(String) : null;
    res.json(await agents.cycle({ trigger: 'manual', by: by(req), only }));
  }));

  router.post('/api/harness/start', (req, res) => res.json({ started: agents.start(), ...agents.status() }));
  router.post('/api/harness/stop', (req, res) => res.json({ stopped: agents.stop(), ...agents.status() }));
  // Kill switch: agents keep thinking and recording, but nothing executes.
  router.post('/api/harness/pause', (req, res) => res.json(agents.setPaused(true, by(req))));
  router.post('/api/harness/resume', (req, res) => res.json(agents.setPaused(false, by(req))));

  router.get('/api/harness/cycles', (req, res) => res.json(agents.store.listCycles(req.query.limit)));
  router.get('/api/harness/runs', (req, res) => {
    res.json(agents.store.listRuns({ limit: req.query.limit, agentId: req.query.agentId || null }));
  });
  router.get('/api/harness/events', (req, res) => {
    res.json(agents.store.listEvents({
      limit: req.query.limit, type: req.query.type || null, agentId: req.query.agentId || null,
    }));
  });
  router.get('/api/harness/approvals', (req, res) => {
    res.json(agents.store.listApprovals({ status: req.query.status || null }));
  });

  // Parameterised harness routes after the literal ones.
  router.get('/api/harness/cycles/:id', (req, res) => {
    const c = agents.store.getCycle(req.params.id);
    if (!c) return res.status(404).json({ error: 'Unknown cycle' });
    return res.json({ ...c, runs: c.runIds.map((id) => agents.store.getRun(id)).filter(Boolean) });
  });
  router.get('/api/harness/runs/:id', (req, res) => {
    const r = agents.store.getRun(req.params.id);
    return r ? res.json(r) : res.status(404).json({ error: 'Unknown run' });
  });
  router.post('/api/harness/approvals/:id/approve', asyncRoute(async (req, res) => {
    res.json(await agents.decideApproval(req.params.id, { approve: true, by: by(req), note: req.body?.note || null }));
  }));
  router.post('/api/harness/approvals/:id/reject', asyncRoute(async (req, res) => {
    res.json(await agents.decideApproval(req.params.id, { approve: false, by: by(req), note: req.body?.note || null }));
  }));
  router.patch('/api/harness/agents/:id', (req, res) => {
    res.json(agents.configureAgent(req.params.id, { enabled: req.body?.enabled, mode: req.body?.mode }, by(req)));
  });
  router.post('/api/harness/agents/:id/run', asyncRoute(async (req, res) => {
    res.json(await agents.runSpecialist(req.params.id, { trigger: 'manual', reasons: [`requested by ${by(req)}`] }));
  }));

  // -------------------------------------------------------------------------
  // Agents — the previous API, served by the harness for existing callers
  // -------------------------------------------------------------------------

  router.get('/api/agents', (req, res) => {
    res.json({ ...agents.report(), agents: agents.list() });
  });

  router.get('/api/agents/history', (req, res) => {
    res.json(agents.getHistory({ limit: req.query.limit, agentId: req.query.agentId || null }));
  });

  router.post('/api/agents/start', (req, res) => res.json({ started: agents.start(), ...agents.report() }));
  router.post('/api/agents/stop', (req, res) => res.json({ stopped: agents.stop(), ...agents.report() }));
  router.post('/api/agents/run', asyncRoute(async (req, res) => {
    res.json(await agents.cycle({ trigger: 'manual', by: by(req) }));
  }));

  router.post('/api/agents/:agentId/run', asyncRoute(async (req, res) => {
    res.json(await agents.runSpecialist(req.params.agentId, { trigger: 'manual' }));
  }));
  router.post('/api/agents/:agentId/enable', (req, res) => {
    res.json(agents.configureAgent(req.params.agentId, { enabled: true }, by(req)));
  });
  router.post('/api/agents/:agentId/disable', (req, res) => {
    res.json(agents.configureAgent(req.params.agentId, { enabled: false }, by(req)));
  });

  return router;
}

module.exports = { buildRouter, asyncRoute };
