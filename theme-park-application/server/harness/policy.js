'use strict';

/**
 * Guardrails between what an agent proposes and what reaches the park.
 *
 * Every action an agent wants to take — whether a rule fired or a model called
 * a tool — goes through decide(), which returns one of:
 *
 *   execute   run it now
 *   approve   park it in the approval queue for a human
 *   observe   record it, take no action (observe mode, dry run, kill switch)
 *   block     refuse it (not allowed for this agent, budget, cooldown)
 *
 * Risk is a property of the action type, not of who asks: a lockdown is high
 * risk whether a detector or a model proposed it, and always needs a person.
 */

const config = require('../config');

const RISK = {
  // Routine service levers: cheap, reversible, short-lived.
  low: [
    'allocateStaff', 'openFastPass', 'deployCharacters', 'enhanceExperience',
    'restockStores', 'orderFood', 'optimizeMerchandise', 'respondToMentions',
    'adjustLighting', 'optimizeHVAC', 'scheduleMaintenance', 'deferMaintenance',
    'updateSchedule', 'manageReputation', 'coordinateResponse',
  ],
  // Change what guests experience or pay, or move people around.
  medium: [
    'adjustCapacity', 'deployEquipment', 'redirectGuests', 'redirectFlow',
    'openAreas', 'activatePromos', 'upsellOpportunities', 'targetedPromotions',
    'loyaltyPrograms', 'dynamicParking', 'adjustOperations', 'manageEquipment',
    'deploySecurityTeam', 'escalateIssues', 'provideCompensation',
    'engageInfluencers', 'resolveCruiseIssue',
  ],
  // Safety-critical or money-moving: always a human decision.
  high: [
    'lockdownArea', 'evacuateSection', 'evacuateAreas', 'activateEmergencyPlan',
    'emergencyMaintenance', 'adjustTicketPrices', 'issueRefunds',
  ],
};

const RISK_OF = new Map(Object.entries(RISK).flatMap(([tier, types]) => types.map((t) => [t, tier])));

/** Unknown types are treated as high risk rather than let through. */
function riskOf(actionType) {
  return RISK_OF.get(actionType) || 'high';
}

const MODES = ['autonomous', 'supervised', 'observe'];

/**
 * What each mode does with each risk tier. `supervised` is the default: the
 * harness acts on routine levers and asks for anything that changes the guest
 * experience materially.
 */
const MATRIX = {
  autonomous: { low: 'execute', medium: 'execute', high: 'approve' },
  supervised: { low: 'execute', medium: 'approve', high: 'approve' },
  observe: { low: 'observe', medium: 'observe', high: 'observe' },
};

/** Scope an action touches, for the per-target cooldown. */
function targetOf(action) {
  return String(action.issueId || action.attraction || action.area || action.targetArea || action.location || '*');
}

class Policy {
  constructor({ now = () => Date.now() } = {}) {
    this.now = now;
    // agentId -> [timestamps of executed actions], for the hourly budget.
    this.executed = new Map();
    // `${type}|${target}` -> last executed at, for the cooldown.
    this.lastByTarget = new Map();
    this.paused = false;
  }

  effectiveMode(agent) {
    if (config.agents.dryRun) return 'observe';
    return MODES.includes(agent.mode) ? agent.mode : 'supervised';
  }

  /**
   * Decide what happens to one proposed action. Pure apart from reading the
   * counters; recordExecution() is what updates them.
   */
  decide(agent, action) {
    const risk = riskOf(action.type);
    const base = { risk, target: targetOf(action) };

    if (this.paused) return { ...base, decision: 'observe', reason: 'harness paused (kill switch)' };

    if (agent.allowedActions && !agent.allowedActions.includes(action.type)) {
      return { ...base, decision: 'block', reason: `${action.type} is outside ${agent.name}'s remit` };
    }

    const mode = this.effectiveMode(agent);
    const decision = MATRIX[mode][risk];
    if (decision === 'observe') {
      return { ...base, decision, reason: config.agents.dryRun ? 'AGENT_DRY_RUN is on' : 'agent is in observe mode' };
    }

    const key = `${action.type}|${base.target}`;
    const last = this.lastByTarget.get(key);
    if (last && this.now() - last < config.harness.targetCooldownMs) {
      const mins = Math.ceil((config.harness.targetCooldownMs - (this.now() - last)) / 60_000);
      return { ...base, decision: 'block', reason: `cooldown: ${action.type} on ${base.target} ran recently (${mins}m left)` };
    }

    if (decision === 'execute') {
      const hourAgo = this.now() - 3_600_000;
      const recent = (this.executed.get(agent.id) || []).filter((t) => t > hourAgo);
      if (recent.length >= config.harness.actionsPerAgentPerHour) {
        // Over budget is not a reason to drop a real need; a person decides.
        return { ...base, decision: 'approve', reason: `hourly action budget (${config.harness.actionsPerAgentPerHour}) reached` };
      }
      return { ...base, decision, reason: `${risk} risk, ${mode} mode` };
    }

    return { ...base, decision, reason: risk === 'high' ? 'high-risk action needs a person' : `${risk} risk needs approval in ${mode} mode` };
  }

  recordExecution(agentId, action) {
    const t = this.now();
    const hourAgo = t - 3_600_000;
    const list = (this.executed.get(agentId) || []).filter((x) => x > hourAgo);
    list.push(t);
    this.executed.set(agentId, list);
    this.lastByTarget.set(`${action.type}|${targetOf(action)}`, t);
  }
}

module.exports = { Policy, RISK, MODES, riskOf, targetOf };
