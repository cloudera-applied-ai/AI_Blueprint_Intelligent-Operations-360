'use strict';

/**
 * Autonomous agent system.
 *
 * Rewritten from agent-system.js (2,519 lines). All 14 agents are preserved —
 * the original README claimed 12, which was simply wrong. What changed:
 *
 *   * Detection is SQL. Each agent's trigger is a query against the warehouse
 *     instead of a loop over the live simulator's in-memory Maps, so an agent
 *     can reason about the last hour or the last month rather than only about
 *     whatever is resident in the current process.
 *
 *   * Action delivery is HTTP. The original called
 *     `parkSimulator.handleAgentAction()` in-process; that call cannot cross a
 *     service boundary, so actions POST to the generator's control plane and the
 *     generator persists the effect.
 *
 *   * Agents are data. Each is a spec with a detector and an action builder, not
 *     a bespoke method — the original had 15 analyze* methods plus ~730 lines of
 *     effect handlers.
 *
 *   * Email notifications work. The original called
 *     `nodemailer.createTransporter`, which is not a function (the API is
 *     createTransport), so email could never send.
 */

const config = require('../config');
const { sql } = require('../db/sql');
const d = require('../db/dialect');
const { num, round1, round2 } = require('../analytics/util');

/**
 * Agent specifications.
 *
 * detect(ctx) returns null when there is nothing to do, or
 * { summary, severity, metrics, actions: [...] } where each action is a payload
 * for the generator's control plane.
 */
const AGENTS = [
  {
    id: 'waitTimeAgent',
    name: 'Wait Time Management Agent',
    description: 'Adds staff and opens fast-pass where queues are longest.',
    detect: async ({ engine }) => {
      const cutoff = d.daysAgo(1);
      const type = d.jsonField('activity', 'type');
      const name = d.jsonField('activity', 'name');
      const rows = await engine.query(sql`
        SELECT area, ${name} AS attraction, AVG(wait_time) AS avg_wait, COUNT(*) AS samples
        FROM movements
        WHERE ts >= ${cutoff} AND ${type} = 'attraction'
        GROUP BY area, ${name}
        HAVING AVG(wait_time) > 45 AND COUNT(*) >= 5
        ORDER BY avg_wait DESC`, { label: 'agent.waitTime', cache: false });

      if (rows.length === 0) return null;
      const worst = rows[0];
      return {
        summary: `${rows.length} attraction(s) over a 45 minute queue; worst is ${worst.attraction} in ${worst.area} at ${round1(worst.avg_wait)} min`,
        severity: Number(worst.avg_wait) > 75 ? 'HIGH' : 'MEDIUM',
        metrics: { worstWait: round1(worst.avg_wait), affected: rows.length },
        actions: [
          { type: 'allocateStaff', area: worst.area, attraction: worst.attraction },
          { type: 'openFastPass', area: worst.area, attraction: worst.attraction },
        ],
      };
    },
  },

  {
    id: 'sentimentAgent',
    name: 'Guest Sentiment Agent',
    description: 'Responds to areas where guest sentiment turns negative.',
    detect: async ({ engine }) => {
      const cutoff = d.daysAgo(1);
      const rows = await engine.query(sql`
        SELECT current_area AS area, COUNT(*) AS posts,
               SUM(CASE WHEN sentiment = 'negative' THEN 1 ELSE 0 END) AS negative
        FROM social_posts
        WHERE ts >= ${cutoff} AND current_area IS NOT NULL
        GROUP BY current_area
        HAVING COUNT(*) >= 5
        ORDER BY 3 DESC`, { label: 'agent.sentiment', cache: false });

      const bad = rows
        .map((r) => ({ ...r, rate: num(r.negative) / num(r.posts) }))
        .filter((r) => r.rate > 0.4);
      if (bad.length === 0) return null;

      const worst = bad[0];
      return {
        summary: `${Math.round(worst.rate * 100)}% of posts from ${worst.area} are negative (${worst.negative}/${worst.posts})`,
        severity: worst.rate > 0.6 ? 'HIGH' : 'MEDIUM',
        metrics: { negativeRate: round2(worst.rate), area: worst.area },
        actions: [
          { type: 'enhanceExperience', area: worst.area },
          { type: 'deployCharacters', area: worst.area },
        ],
      };
    },
  },

  {
    id: 'inventoryAgent',
    name: 'Inventory Management Agent',
    description: 'Restocks retail and food where sales are running hot.',
    detect: async ({ engine }) => {
      const cutoff = d.daysAgo(1);
      const rows = await engine.query(sql`
        SELECT location, purchase_type, COUNT(*) AS sales, SUM(amount) AS revenue
        FROM purchases
        WHERE ts >= ${cutoff} AND location IS NOT NULL
        GROUP BY location, purchase_type
        ORDER BY sales DESC
        LIMIT 5`, { label: 'agent.inventory', cache: false });

      if (rows.length === 0 || num(rows[0].sales) < 20) return null;
      const top = rows[0];
      return {
        summary: `${top.location} has taken ${top.sales} ${top.purchase_type} sales in 24h ($${round2(top.revenue)})`,
        severity: 'LOW',
        metrics: { location: top.location, sales: num(top.sales) },
        actions: [
          top.purchase_type === 'food'
            ? { type: 'orderFood', area: top.location }
            : { type: 'restockStores', area: top.location },
        ],
      };
    },
  },

  {
    id: 'weatherAgent',
    name: 'Weather Response Agent',
    description: 'Reacts to adverse weather with indoor capacity and comfort measures.',
    detect: async ({ generator }) => {
      const weather = await generator.currentWeather().catch(() => null);
      if (!weather) return null;
      const condition = String(weather.condition || '').toLowerCase();
      const temp = num(weather.temperature, 70);

      const adverse = condition.includes('rain') || condition.includes('storm')
        || condition.includes('snow') || temp > 95 || temp < 35;
      if (!adverse) return null;

      return {
        summary: `Adverse weather: ${weather.condition} at ${temp}F`,
        severity: condition.includes('storm') ? 'HIGH' : 'MEDIUM',
        metrics: { condition: weather.condition, temperature: temp },
        actions: [
          { type: 'openAreas', area: 'Main Street Plaza' },
          { type: 'adjustOperations', area: 'Main Street Plaza' },
        ],
      };
    },
  },

  {
    id: 'crowdAgent',
    name: 'Crowd Management Agent',
    description: 'Redistributes guests away from congested areas.',
    detect: async ({ generator }) => {
      const live = await generator.liveState().catch(() => null);
      if (!live || !live.areaPopulation) return null;

      const entries = Object.entries(live.areaPopulation)
        .filter(([area]) => area !== 'Entrance Gates');
      const total = entries.reduce((s, [, n]) => s + n, 0);
      if (total < 50) return null;

      const [area, count] = entries.sort((a, b) => b[1] - a[1])[0] || [];
      if (!area) return null;
      const share = count / total;
      if (share < 0.35) return null;

      const alternatives = entries
        .filter(([a]) => a !== area)
        .sort((a, b) => a[1] - b[1])
        .slice(0, 3)
        .map(([a]) => a);

      return {
        summary: `${area} holds ${Math.round(share * 100)}% of in-park guests (${count} of ${total})`,
        severity: share > 0.5 ? 'HIGH' : 'MEDIUM',
        metrics: { area, share: round2(share), count },
        actions: [{ type: 'redirectGuests', targetArea: area, alternativeAreas: alternatives }],
      };
    },
  },

  {
    id: 'energyAgent',
    name: 'Energy Management Agent',
    description: 'Trims consumption where draw is above the recent norm.',
    detect: async ({ engine }) => {
      const cutoff = d.daysAgo(1);
      const baseline = d.daysAgo(7);
      const row = await engine.one(sql`
        SELECT
          (SELECT AVG(value) FROM iot_readings WHERE metric = 'power_draw' AND ts >= ${cutoff}) AS recent,
          (SELECT AVG(value) FROM iot_readings WHERE metric = 'power_draw' AND ts >= ${baseline}) AS baseline`,
      { label: 'agent.energy', cache: false });

      const recent = num(row?.recent);
      const base = num(row?.baseline);
      if (!recent || !base || recent < base * 1.15) return null;

      return {
        summary: `Power draw is ${Math.round(((recent / base) - 1) * 100)}% above the 7-day average (${round1(recent)} vs ${round1(base)} kW)`,
        severity: 'LOW',
        metrics: { recentKw: round1(recent), baselineKw: round1(base) },
        actions: [
          { type: 'optimizeHVAC', area: 'Main Street Plaza' },
          { type: 'adjustLighting', area: 'Main Street Plaza' },
        ],
      };
    },
  },

  {
    id: 'maintenanceAgent',
    name: 'Maintenance Scheduling Agent',
    description: 'Schedules work from predictive maintenance alerts.',
    detect: async ({ engine }) => {
      const rows = await engine.query(sql`
        SELECT id, device_id, area, alert_type, severity, predicted_fail, confidence
        FROM maintenance_alerts
        WHERE resolved_at IS NULL AND confidence >= 0.7
        ORDER BY predicted_fail
        LIMIT 5`, { label: 'agent.maintenance', cache: false });

      if (rows.length === 0) return null;
      const next = rows[0];
      const days = next.predicted_fail
        ? Math.round((new Date(next.predicted_fail) - Date.now()) / 86_400_000)
        : null;

      return {
        summary: `${rows.length} high-confidence maintenance alert(s); ${next.alert_type} on ${next.device_id} predicted in ${days} days`,
        severity: days !== null && days < 7 ? 'HIGH' : 'MEDIUM',
        metrics: { alerts: rows.length, daysToFailure: days },
        actions: [
          days !== null && days < 7
            ? { type: 'emergencyMaintenance', area: next.area, attraction: next.device_id }
            : { type: 'scheduleMaintenance', area: next.area, attraction: next.device_id },
        ],
      };
    },
  },

  {
    id: 'pricingAgent',
    name: 'Pricing Optimization Agent',
    description: 'Adjusts pricing when demand diverges from the recent norm.',
    detect: async ({ engine }) => {
      const today = d.daysAgo(1);
      const baseline = d.daysAgo(14);
      const row = await engine.one(sql`
        SELECT
          (SELECT COUNT(*) FROM movements WHERE ts >= ${today}) AS recent,
          (SELECT COUNT(*) FROM movements WHERE ts >= ${baseline}) AS baseline_total`,
      { label: 'agent.pricing', cache: false });

      const recent = num(row?.recent);
      const dailyBaseline = num(row?.baseline_total) / 14;
      if (!recent || !dailyBaseline) return null;

      const ratio = recent / dailyBaseline;
      if (ratio > 0.85 && ratio < 1.25) return null;

      return {
        summary: `Attendance is ${Math.round((ratio - 1) * 100)}% against the 14-day average`,
        severity: 'LOW',
        metrics: { ratio: round2(ratio) },
        actions: [
          { type: 'adjustTicketPrices', direction: ratio > 1 ? 'up' : 'down' },
          { type: 'dynamicParking' },
        ],
      };
    },
  },

  {
    id: 'securityAgent',
    name: 'Security Alert Agent',
    description: 'Deploys security to areas with open high-severity events.',
    detect: async ({ engine }) => {
      const cutoff = d.daysAgo(1);
      const rows = await engine.query(sql`
        SELECT area, zone, COUNT(*) AS events
        FROM security_events
        WHERE ts >= ${cutoff} AND resolved_at IS NULL
          AND severity IN ('HIGH', 'CRITICAL')
        GROUP BY area, zone
        ORDER BY events DESC`, { label: 'agent.security', cache: false });

      if (rows.length === 0) return null;
      const worst = rows[0];
      return {
        summary: `${worst.events} unresolved high-severity security event(s) in ${worst.zone}`,
        severity: 'HIGH',
        metrics: { zone: worst.zone, events: num(worst.events) },
        actions: [{ type: 'deploySecurityTeam', area: worst.area || worst.zone }],
      };
    },
  },

  {
    id: 'guestServicesAgent',
    name: 'Guest Services Agent',
    description: 'Escalates service issues raised by high-value guests.',
    detect: async ({ engine }) => {
      const cutoff = d.daysAgo(2);
      const tier = d.jsonField('u.loyalty_data', 'membershipTier');
      const rows = await engine.query(sql`
        SELECT s.user_id, s.current_area AS area, s.content, ${tier} AS loyalty_tier
        FROM social_posts s
        JOIN users u ON u.user_id = s.user_id
        WHERE s.ts >= ${cutoff} AND s.sentiment = 'negative'
          AND ${tier} IN ('VIP', 'Platinum', 'Gold')
        ORDER BY s.likes DESC
        LIMIT 10`, { label: 'agent.guestServices', cache: false });

      if (rows.length === 0) return null;
      return {
        summary: `${rows.length} negative post(s) from high-tier guests in 48h`,
        severity: rows.length > 5 ? 'HIGH' : 'MEDIUM',
        metrics: { affectedGuests: rows.length },
        actions: [{ type: 'escalateIssues', area: rows[0].area }],
      };
    },
  },

  {
    id: 'revenueAgent',
    name: 'Revenue Optimization Agent',
    description: 'Promotes and upsells when revenue per visitor softens.',
    detect: async ({ engine }) => {
      const today = d.daysAgo(1);
      const baseline = d.daysAgo(14);
      const row = await engine.one(sql`
        SELECT
          (SELECT COALESCE(SUM(amount),0) FROM purchases WHERE ts >= ${today}) AS recent_revenue,
          (SELECT COUNT(DISTINCT user_id) FROM purchases WHERE ts >= ${today}) AS recent_buyers,
          (SELECT COALESCE(SUM(amount),0) FROM purchases WHERE ts >= ${baseline}) AS base_revenue,
          (SELECT COUNT(DISTINCT user_id) FROM purchases WHERE ts >= ${baseline}) AS base_buyers`,
      { label: 'agent.revenue', cache: false });

      const recentPer = num(row?.recent_buyers) ? num(row.recent_revenue) / num(row.recent_buyers) : 0;
      const basePer = num(row?.base_buyers) ? num(row.base_revenue) / num(row.base_buyers) : 0;
      if (!recentPer || !basePer || recentPer >= basePer * 0.9) return null;

      return {
        summary: `Revenue per buyer is $${round2(recentPer)} against a $${round2(basePer)} baseline`,
        severity: 'MEDIUM',
        metrics: { recentPerBuyer: round2(recentPer), baselinePerBuyer: round2(basePer) },
        actions: [
          { type: 'targetedPromotions' },
          { type: 'upsellOpportunities' },
        ],
      };
    },
  },

  {
    id: 'emergencyAgent',
    name: 'Emergency Response Agent',
    description: 'Activates emergency procedures on critical signals.',
    detect: async ({ engine }) => {
      const cutoff = d.daysAgo(1);
      const row = await engine.one(sql`
        SELECT
          (SELECT COUNT(*) FROM iot_anomalies WHERE ts >= ${cutoff} AND severity = 'CRITICAL' AND resolved_at IS NULL) AS anomalies,
          (SELECT COUNT(*) FROM security_events WHERE ts >= ${cutoff} AND severity = 'CRITICAL' AND resolved_at IS NULL) AS events`,
      { label: 'agent.emergency', cache: false });

      const total = num(row?.anomalies) + num(row?.events);
      if (total === 0) return null;

      return {
        summary: `${total} unresolved critical signal(s): ${num(row?.anomalies)} sensor, ${num(row?.events)} security`,
        severity: 'CRITICAL',
        metrics: { criticalAnomalies: num(row?.anomalies), criticalEvents: num(row?.events) },
        actions: [
          { type: 'activateEmergencyPlan' },
          { type: 'coordinateResponse' },
        ],
      };
    },
  },

  {
    id: 'socialMediaAgent',
    name: 'Social Media Management Agent',
    description: 'Responds to mentions and manages reputation.',
    detect: async ({ engine }) => {
      const cutoff = d.daysAgo(1);
      const row = await engine.one(sql`
        SELECT COUNT(*) AS posts,
               SUM(CASE WHEN sentiment = 'negative' THEN 1 ELSE 0 END) AS negative,
               SUM(likes) AS likes
        FROM social_posts WHERE ts >= ${cutoff}`, { label: 'agent.social', cache: false });

      const posts = num(row?.posts);
      const negative = num(row?.negative);
      if (posts < 10 || negative / posts < 0.3) return null;

      return {
        summary: `${negative} of ${posts} posts in 24h are negative, reaching ${num(row?.likes)} likes`,
        severity: negative / posts > 0.5 ? 'HIGH' : 'MEDIUM',
        metrics: { posts, negative, negativeRate: round2(negative / posts) },
        actions: [
          { type: 'respondToMentions' },
          { type: 'manageReputation' },
        ],
      };
    },
  },

  {
    id: 'customerServiceAgent',
    name: 'Customer Service Recovery Agent',
    description: 'Compensates guests whose visit went badly.',
    detect: async ({ engine }) => {
      const cutoff = d.daysAgo(2);
      // Guests who both complained and queued badly on the same visit — the
      // population worth compensating.
      const rows = await engine.query(sql`
        SELECT s.user_id, s.current_area AS area, MAX(m.wait_time) AS worst_wait
        FROM social_posts s
        JOIN movements m ON m.user_id = s.user_id
          AND ${d.dayOf('m.ts')} = ${d.dayOf('s.ts')}
        WHERE s.ts >= ${cutoff} AND s.sentiment = 'negative'
        GROUP BY s.user_id, s.current_area
        HAVING MAX(m.wait_time) > 60
        ORDER BY 3 DESC
        LIMIT 10`, { label: 'agent.customerService', cache: false });

      if (rows.length === 0) return null;
      return {
        summary: `${rows.length} guest(s) complained after queueing over an hour`,
        severity: 'MEDIUM',
        metrics: { guests: rows.length, worstWait: num(rows[0].worst_wait) },
        actions: [{
          type: 'provideCompensation',
          area: rows[0].area,
          guests: rows.map((r) => r.user_id),
        }],
      };
    },
  },
];

class AgentSystem {
  constructor({ queryEngine, generator, notifier = null }) {
    this.engine = queryEngine;
    this.generator = generator;
    this.notifier = notifier;

    this.agents = new Map(AGENTS.map((a) => [a.id, {
      ...a,
      enabled: true,
      lastRun: null,
      lastTriggered: null,
      runs: 0,
      triggers: 0,
      errors: 0,
    }]));

    this.history = [];
    this.running = false;
    this.timer = null;
  }

  list() {
    // Strip the detector function; it is not serialisable.
    // eslint-disable-next-line no-unused-vars
    return [...this.agents.values()].map(({ detect, ...rest }) => rest);
  }

  get(id) {
    return this.agents.get(id);
  }

  setEnabled(id, enabled) {
    const agent = this.agents.get(id);
    if (!agent) return false;
    agent.enabled = Boolean(enabled);
    return true;
  }

  /** Run one agent. Returns its outcome without throwing. */
  async runAgent(id, { dryRun = config.agents.dryRun } = {}) {
    const agent = this.agents.get(id);
    if (!agent) throw Object.assign(new Error(`Unknown agent "${id}"`), { code: 'UNKNOWN_AGENT' });

    const startedAt = new Date();
    agent.lastRun = startedAt.toISOString();
    agent.runs += 1;

    try {
      // Cooldown: an agent that just fired should not fire again immediately,
      // or a persistent condition produces an action every cycle.
      if (agent.lastTriggered) {
        const since = Date.now() - new Date(agent.lastTriggered).getTime();
        if (since < config.agents.cooldownMs) {
          return { agentId: id, status: 'cooldown', cooldownRemainingMs: config.agents.cooldownMs - since };
        }
      }

      const finding = await agent.detect({ engine: this.engine, generator: this.generator });
      if (!finding) {
        return { agentId: id, status: 'no_action', startedAt: startedAt.toISOString() };
      }

      agent.triggers += 1;
      agent.lastTriggered = new Date().toISOString();

      const applied = [];
      for (const action of finding.actions || []) {
        if (dryRun) {
          applied.push({ action: action.type, dryRun: true });
          continue;
        }
        try {
          const result = await this.generator.applyAction(action, `agent:${id}`);
          applied.push({
            action: action.type,
            diceRoll: result.diceRoll,
            outcome: result.outcome,
            revenueAmount: result.revenueAmount,
            controls: result.controls?.map((c) => c.controlType),
          });
        } catch (err) {
          applied.push({ action: action.type, error: err.message });
        }
      }

      const record = {
        agentId: id,
        agentName: agent.name,
        status: 'triggered',
        severity: finding.severity,
        summary: finding.summary,
        metrics: finding.metrics,
        actions: applied,
        at: startedAt.toISOString(),
        dryRun,
      };

      this.recordHistory(record);

      if (this.notifier && (finding.severity === 'HIGH' || finding.severity === 'CRITICAL')) {
        await this.notifier.notify(record).catch((err) => {
          console.error(`Warning: Notification failed for ${id}:`, err.message);
        });
      }

      return record;
    } catch (err) {
      agent.errors += 1;
      const record = {
        agentId: id, agentName: agent.name, status: 'error',
        error: err.message, at: startedAt.toISOString(),
      };
      this.recordHistory(record);
      return record;
    }
  }

  /** Run every enabled agent. */
  async runAll({ dryRun = config.agents.dryRun } = {}) {
    const results = [];
    for (const agent of this.agents.values()) {
      if (!agent.enabled) {
        results.push({ agentId: agent.id, status: 'disabled' });
        continue;
      }
      results.push(await this.runAgent(agent.id, { dryRun }));
    }
    const triggered = results.filter((r) => r.status === 'triggered').length;
    if (triggered) console.log(`Agent sweep: ${triggered} of ${results.length} triggered`);
    return results;
  }

  recordHistory(record) {
    this.history.unshift(record);
    // Bounded: the original kept an unbounded array.
    if (this.history.length > 500) this.history.length = 500;
  }

  getHistory({ limit = 50, agentId = null } = {}) {
    const filtered = agentId ? this.history.filter((h) => h.agentId === agentId) : this.history;
    return filtered.slice(0, Math.min(Number(limit) || 50, 500));
  }

  start() {
    if (this.running) return false;
    this.running = true;
    this.timer = setInterval(() => {
      this.runAll().catch((err) => console.error('Warning: Agent sweep failed:', err.message));
    }, config.agents.intervalMs);
    console.log(`Agent system started (${this.agents.size} agents, every ${config.agents.intervalMs / 1000}s)`);
    return true;
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.running = false;
    return true;
  }

  report() {
    return {
      running: this.running,
      agentCount: this.agents.size,
      enabled: [...this.agents.values()].filter((a) => a.enabled).length,
      dryRun: config.agents.dryRun,
      intervalMs: config.agents.intervalMs,
      totalTriggers: [...this.agents.values()].reduce((s, a) => s + a.triggers, 0),
      historySize: this.history.length,
    };
  }
}

module.exports = { AgentSystem, AGENTS };
