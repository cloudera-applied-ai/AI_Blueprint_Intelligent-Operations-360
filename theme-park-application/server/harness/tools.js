'use strict';

/**
 * The tools agents can use.
 *
 * Two kinds:
 *   read  answers a question from the warehouse or the live generator. Safe to
 *         call any number of times.
 *   act   proposes a change to the park. Never executed here: the harness runs
 *         every act call through the policy (harness/policy.js), which may
 *         execute it, queue it for approval, record it, or refuse it — and the
 *         tool result tells the agent which.
 *
 * Each tool is described in the OpenAI function-calling schema so a model can
 * call it; rule-based specialists call the same functions directly.
 */

const park = require('../analytics/park');
const iot = require('../analytics/iot');
const social = require('../analytics/social');
const cruise = require('../analytics/cruise');

/** Keep a tool result inside a model's context budget. */
const MAX_RESULT_CHARS = 6000;

function clip(value) {
  const text = JSON.stringify(value ?? null);
  if (text.length <= MAX_RESULT_CHARS) return value;
  if (Array.isArray(value)) {
    // Keep whole rows rather than cutting JSON mid-object.
    const kept = [];
    let size = 2;
    for (const row of value) {
      size += JSON.stringify(row).length + 1;
      if (size > MAX_RESULT_CHARS) break;
      kept.push(row);
    }
    return { rows: kept, truncated: value.length - kept.length };
  }
  return { truncated: true, preview: text.slice(0, MAX_RESULT_CHARS) };
}

const str = (description, extra = {}) => ({ type: 'string', description, ...extra });
const obj = (properties = {}, required = []) => ({ type: 'object', properties, required, additionalProperties: false });

const TOOLS = {
  // -- situational awareness -----------------------------------------------
  ops_status: {
    kind: 'read',
    description: 'Current operations status: one light per subsystem (ok/warn/crit/off with a reason) and the open exceptions, most severe first.',
    parameters: obj(),
    run: async ({ situation }) => ({
      overall: situation?.status?.overall,
      lights: situation?.status?.lights,
      alerts: (situation?.alerts || []).slice(0, 15),
    }),
  },

  live_park_state: {
    kind: 'read',
    description: 'Live park state from the simulator: open/closed, active visitors, revenue today, visitors per area.',
    parameters: obj(),
    run: ({ generator }) => generator.liveState(),
  },

  active_controls: {
    kind: 'read',
    description: 'Operational controls currently in force (staffing, capacity, promotions, lockdowns...) with their expiry. Check this before acting so you do not repeat a measure already running.',
    parameters: obj(),
    run: ({ generator }) => generator.operationalState(),
  },

  // -- park operations -----------------------------------------------------
  area_conditions: {
    kind: 'read',
    description: 'Per-area visits, average wait and revenue today.',
    parameters: obj(),
    run: ({ engine }) => park.areas(engine, { period: 'today' }),
  },

  attraction_waits: {
    kind: 'read',
    description: 'Busiest attractions today with average and peak waits.',
    parameters: obj(),
    run: ({ engine }) => park.attractions(engine, { period: 'today', top: 15 }),
  },

  weather: {
    kind: 'read',
    description: 'Current weather and the hourly forecast.',
    parameters: obj(),
    run: ({ generator }) => generator.currentWeather(),
  },

  crowd_density: {
    kind: 'read',
    description: 'Camera head-counts and queue lengths per area over the last 4 hours, alongside tracked movements.',
    parameters: obj(),
    run: ({ engine }) => iot.crowdDensity(engine, { hours: 4 }),
  },

  // -- safety, security, engineering ---------------------------------------
  iot_anomalies: {
    kind: 'read',
    description: 'IoT sensor anomalies today, most severe first, with observed vs expected values.',
    parameters: obj({ severity: str('Optional filter', { enum: ['CRITICAL', 'HIGH', 'MEDIUM', 'LOW'] }) }),
    run: ({ engine }, { severity } = {}) => iot.anomalies(engine, { period: 'today', severity: severity || null, top: 25 }),
  },

  security_events: {
    kind: 'read',
    description: 'Security incidents reported today, with type, severity and area.',
    parameters: obj(),
    run: ({ engine }) => iot.security(engine, { period: 'today', top: 25 }),
  },

  maintenance_alerts: {
    kind: 'read',
    description: 'Predictive maintenance alerts with predicted failure time and confidence.',
    parameters: obj(),
    run: ({ engine }) => iot.maintenance(engine, { top: 25 }),
  },

  energy_usage: {
    kind: 'read',
    description: 'Energy draw by zone and device type today.',
    parameters: obj(),
    run: ({ engine }) => iot.energy(engine, { period: 'today' }),
  },

  // -- guests and revenue --------------------------------------------------
  sentiment_by_area: {
    kind: 'read',
    description: 'Social post sentiment per park area today.',
    parameters: obj(),
    run: ({ engine }) => social.sentimentByArea(engine, { period: 'today' }),
  },

  negative_posts: {
    kind: 'read',
    description: 'Most recent negative guest posts today, with the guest and area.',
    parameters: obj(),
    run: ({ engine }) => social.negativePosts(engine, { period: 'today', top: 10 }),
  },

  revenue_today: {
    kind: 'read',
    description: 'Revenue today by purchase type and its trend.',
    parameters: obj(),
    run: ({ engine }) => park.revenue(engine, { period: 'today' }),
  },

  // -- cruise --------------------------------------------------------------
  cruise_fleet: {
    kind: 'read',
    description: 'Live status and position of every ship in the fleet.',
    parameters: obj(),
    run: ({ generator }) => generator.cruiseFleet(),
  },

  cruise_issues: {
    kind: 'read',
    description: 'Open cruise issues, most severe first, with ship and age.',
    parameters: obj(),
    run: ({ engine }) => cruise.issues(engine, { openOnly: true, top: 25 }),
  },

  // -- the rule library ----------------------------------------------------
  run_detector: {
    kind: 'read',
    description: 'Run one of your rule-based detectors. Returns its finding (summary, severity, metrics, the actions the rule would take) or null when it sees nothing.',
    parameters: obj({ detector: str('Detector id, from your list of detectors') }, ['detector']),
    run: ({ runDetector }, { detector }) => runDetector(detector),
  },

  // -- actions (policy-gated) ----------------------------------------------
  apply_park_action: {
    kind: 'act',
    description: 'Propose an operational action in the park. Policy decides whether it executes now, waits for human approval, or is refused; the result says which. Always give a rationale grounded in data you looked at.',
    parameters: obj({
      type: str('Action type, from your allowed actions'),
      area: str('Park area the action targets, if any'),
      attraction: str('Attraction the action targets, if any'),
      rationale: str('Why, citing the figures that justify it'),
    }, ['type', 'rationale']),
    run: ({ act }, args) => act({ kind: 'park', ...args }),
  },

  resolve_cruise_issue: {
    kind: 'act',
    description: 'Propose marking a cruise issue resolved (dispatches the shore/onboard team). Policy-gated like park actions.',
    parameters: obj({
      issueId: str('Issue id from cruise_issues'),
      rationale: str('Why this issue should be closed out now'),
    }, ['issueId', 'rationale']),
    run: ({ act }, args) => act({ kind: 'cruise', type: 'resolveCruiseIssue', ...args }),
  },

  notify_operators: {
    kind: 'act',
    description: 'Send a message to the human operators (Slack/email when configured, always recorded in the audit trail). Use for anything that needs human awareness but no park action.',
    parameters: obj({
      severity: str('Severity', { enum: ['CRITICAL', 'HIGH', 'MEDIUM', 'LOW'] }),
      message: str('What the operators need to know'),
    }, ['severity', 'message']),
    run: ({ notify }, args) => notify(args),
  },
};

/** OpenAI tool schema for a subset of tool names. */
function schemaFor(names) {
  return names.filter((n) => TOOLS[n]).map((name) => ({
    type: 'function',
    function: { name, description: TOOLS[name].description, parameters: TOOLS[name].parameters },
  }));
}

/** Run a tool by name; errors come back as data so a model can recover. */
async function callTool(name, args, ctx, allowed) {
  if (!allowed.includes(name) || !TOOLS[name]) {
    return { error: `Tool "${name}" is not available to this agent` };
  }
  try {
    return clip(await TOOLS[name].run(ctx, args || {}));
  } catch (err) {
    return { error: err.message };
  }
}

module.exports = { TOOLS, schemaFor, callTool, clip };
