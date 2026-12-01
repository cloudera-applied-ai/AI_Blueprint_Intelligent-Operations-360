'use strict';

/**
 * Agent action effects, as data.
 *
 * The original had 38 near-duplicate handler methods spanning ~730 lines
 * (park-simulator.js:1929-2657). Each rolled a d20, scaled a base effect, wrote
 * into one of eleven in-memory Maps, and logged. Because
 * `JSON.stringify(new Map())` is `{}`, every one of those Maps persisted as an
 * empty object, so none of it survived a restart.
 *
 * Here each action is a spec: which control states it writes, how the payload is
 * built from the d20 effectiveness, how long it lasts, and what revenue it
 * creates. Effects land in park_operational_state and revenue_adjustments, so
 * they are durable, attributable, and readable by the other service.
 *
 * The d20 mechanic is preserved exactly — see calculateEffectiveness.
 */

const { ENTRANCE_AREA } = require('../domain/constants');
const rng = require('../lib/random');

/** d20, 1-20. */
function rollD20() {
  return rng.int(1, 20);
}

/**
 * Effectiveness curve, unchanged from the original (park-simulator.js:1794).
 * 1 is a critical failure at 0.25x; 20 is a critical success at 2.0x.
 */
function calculateEffectiveness(baseEffect, diceRoll) {
  if (diceRoll === 1) return baseEffect * 0.25;
  if (diceRoll <= 5) return baseEffect * (0.5 + (diceRoll - 1) * 0.0625);
  if (diceRoll <= 15) return baseEffect * (0.75 + (diceRoll - 5) * 0.05);
  if (diceRoll <= 19) return baseEffect * (1.25 + (diceRoll - 15) * 0.125);
  return baseEffect * 2.0;
}

/** Human-readable outcome band for the roll. */
function effectivenessLabel(diceRoll) {
  if (diceRoll === 1) return 'FAILED';
  if (diceRoll <= 5) return 'poor';
  if (diceRoll <= 15) return 'average';
  if (diceRoll <= 19) return 'excellent';
  return 'CRITICAL SUCCESS';
}

/** Scope helpers. */
const targetScope = (a) => a.attraction || a.area || a.targetArea || ENTRANCE_AREA;
const areaScope = (a) => a.targetArea || a.area || '*';
const parkScope = () => '*';

/**
 * Action specs.
 *
 *   control  — operational state entries to write
 *   revenue  — base revenue; scaled by the d20, recorded in revenue_adjustments
 *   effects  — side effects the simulator must apply itself (gate acceleration,
 *              moving visitors between areas)
 *
 * Base values and multipliers are taken from the original handlers so behaviour
 * is preserved; the nine revenue figures are the ones that previously only ever
 * incremented an in-memory counter.
 */
const ACTION_SPECS = {
  // --- queue and staffing -------------------------------------------------
  allocateStaff: {
    control: [
      { type: 'staffAllocation', scope: targetScope, ttlBase: 30,
        payload: (a, eff) => ({ count: Math.max(1, Math.floor(eff(3))) }) },
      { type: 'processingSpeed', scope: targetScope, ttlBase: 30,
        payload: (a, eff) => ({ multiplier: eff(1.5) }) },
    ],
    effects: (a) => (targetScope(a) === ENTRANCE_AREA ? ['accelerateGates'] : []),
  },
  openFastPass: {
    control: [{ type: 'processingSpeed', scope: targetScope, ttlBase: 60,
      payload: (a, eff) => ({ waitReduction: Math.min(eff(0.5), 0.9), fastPass: true }) }],
  },
  adjustCapacity: {
    control: [{ type: 'capacity', scope: targetScope, ttlBase: 60,
      payload: (a, eff) => ({ capacityDelta: Math.floor(eff(50)) }) }],
  },
  updateSchedule: {
    control: [{ type: 'schedule', scope: targetScope, ttlBase: 120,
      payload: (a, eff) => ({ shiftCoverage: Math.floor(eff(40)) }) }],
  },
  deployEquipment: {
    control: [{ type: 'equipment', scope: targetScope, ttlBase: 90,
      payload: (a, eff) => ({ unitsDeployed: Math.floor(eff(75) / 10) }) }],
  },

  // --- crowd flow ---------------------------------------------------------
  redirectGuests: {
    control: [{ type: 'crowdRedirect', scope: areaScope, ttlBase: 30,
      payload: (a, eff) => ({
        redirectionRate: Math.min(eff(0.2), 0.8),
        alternativeAreas: a.alternativeAreas || [],
      }) }],
    effects: () => ['redistributeArea'],
  },
  redirectFlow: {
    control: [{ type: 'crowdRedirect', scope: areaScope, ttlBase: 30,
      payload: (a, eff) => ({ flowRate: eff(0.15), alternativeAreas: a.alternativeAreas || [] }) }],
    effects: () => ['redistributeArea'],
  },
  openAreas: {
    control: [{ type: 'areaCapacity', scope: areaScope, ttlBase: 180,
      payload: (a, eff) => ({ additionalCapacity: Math.floor(eff(100)) }) }],
  },
  lockdownArea: {
    control: [{ type: 'areaLockdown', scope: areaScope, ttlBase: 45,
      payload: (a, eff) => ({ locked: true, severity: effectivenessLabel }) }],
    effects: () => ['evacuateArea'],
  },
  evacuateSection: {
    control: [{ type: 'areaLockdown', scope: areaScope, ttlBase: 60,
      payload: () => ({ evacuating: true }) }],
    effects: () => ['evacuateArea'],
  },
  evacuateAreas: {
    control: [{ type: 'areaLockdown', scope: parkScope, ttlBase: 60,
      payload: () => ({ evacuating: true, parkWide: true }) }],
    effects: () => ['evacuateArea'],
  },

  // --- guest experience ---------------------------------------------------
  deployCharacters: {
    control: [{ type: 'promotion', scope: targetScope, ttlBase: 45,
      payload: (a, eff) => ({ kind: 'characters', satisfactionBoost: eff(15) }) }],
  },
  activatePromos: {
    control: [{ type: 'promotion', scope: targetScope, ttlBase: 60,
      payload: (a, eff) => ({ kind: 'promo', uplift: eff(25) }) }],
    revenue: 25,
  },
  enhanceExperience: {
    control: [{ type: 'promotion', scope: targetScope, ttlBase: 60,
      payload: (a, eff) => ({ kind: 'experience', satisfactionBoost: eff(20) }) }],
  },

  // --- retail and F&B -----------------------------------------------------
  restockStores:      { revenue: 200,  control: [{ type: 'inventory', scope: targetScope, ttlBase: 120, payload: (a, eff) => ({ stockIncreasePct: Math.floor(eff(200)) }) }] },
  orderFood:          { revenue: 150,  control: [{ type: 'inventory', scope: targetScope, ttlBase: 120, payload: (a, eff) => ({ availabilityPct: Math.floor(eff(150)) }) }] },
  optimizeMerchandise:{ revenue: 4000, control: [{ type: 'merchandising', scope: targetScope, ttlBase: 180, payload: (a, eff) => ({ mixScore: eff(1) }) }] },
  upsellOpportunities:{ revenue: 4500, control: [{ type: 'merchandising', scope: parkScope, ttlBase: 120, payload: (a, eff) => ({ upsellRate: eff(0.1) }) }] },
  targetedPromotions: { revenue: 6000, control: [{ type: 'promotion', scope: parkScope, ttlBase: 120, payload: (a, eff) => ({ kind: 'targeted', reach: Math.floor(eff(100)) }) }] },
  loyaltyPrograms:    { revenue: 3500, control: [{ type: 'promotion', scope: parkScope, ttlBase: 240, payload: (a, eff) => ({ kind: 'loyalty', enrollments: Math.floor(eff(50)) }) }] },

  // --- pricing ------------------------------------------------------------
  adjustTicketPrices: {
    revenue: 8000,
    control: [{ type: 'pricingAdjustment', scope: parkScope, ttlBase: 240,
      payload: (a, eff) => ({ multiplier: 1 + (eff(0.1) - 0.1), direction: a.direction || 'up' }) }],
  },
  dynamicParking: {
    revenue: 1500,
    control: [{ type: 'pricingAdjustment', scope: 'parking', ttlBase: 240,
      payload: (a, eff) => ({ parkingMultiplier: 1 + eff(0.2) }) }],
  },

  // --- energy -------------------------------------------------------------
  adjustOperations: { control: [{ type: 'energyOptimization', scope: targetScope, ttlBase: 120, payload: (a, eff) => ({ savingsKwh: Math.floor(eff(50)) }) }] },
  adjustLighting:   { control: [{ type: 'energyOptimization', scope: targetScope, ttlBase: 120, payload: (a, eff) => ({ savingsKwh: Math.floor(eff(1000)) }) }] },
  optimizeHVAC:     { control: [{ type: 'energyOptimization', scope: targetScope, ttlBase: 120, payload: (a, eff) => ({ savingsKwh: Math.floor(eff(1500)) }) }] },

  // --- maintenance --------------------------------------------------------
  scheduleMaintenance: { control: [{ type: 'maintenance', scope: targetScope, ttlBase: 240, payload: (a, eff) => ({ scheduled: true, readinessScore: eff(100) }) }] },
  deferMaintenance:    { control: [{ type: 'maintenance', scope: targetScope, ttlBase: 240, payload: () => ({ deferred: true }) }] },
  emergencyMaintenance: {
    control: [
      { type: 'maintenance', scope: targetScope, ttlBase: 60, payload: (a, eff) => ({ emergency: true, repairScore: eff(100) }) },
      { type: 'processingSpeed', scope: targetScope, ttlBase: 60, payload: (a, eff) => ({ multiplier: Math.max(0.1, eff(0.5)) }) },
    ],
  },
  manageEquipment: {
    control: [
      { type: 'staffAllocation', scope: targetScope, ttlBase: 45, payload: (a, eff) => ({ count: Math.max(1, Math.floor(eff(3))) }) },
      { type: 'processingSpeed', scope: targetScope, ttlBase: 45, payload: (a, eff) => ({ multiplier: eff(1.3) }) },
      { type: 'maintenance',     scope: targetScope, ttlBase: 45, payload: (a, eff) => ({ equipmentScore: eff(30) }) },
    ],
    effects: (a) => (targetScope(a) === ENTRANCE_AREA ? ['accelerateGates', 'redistributeArea'] : ['redistributeArea']),
  },

  // --- security and emergency --------------------------------------------
  deploySecurityTeam:   { control: [{ type: 'securityAlert', scope: areaScope, ttlBase: 60, payload: (a, eff) => ({ teamSize: Math.max(1, Math.floor(eff(100) / 20)), responseScore: eff(100) }) }] },
  activateEmergencyPlan:{ control: [{ type: 'emergencyProcedure', scope: areaScope, ttlBase: 90, payload: (a, eff) => ({ planActive: true, readiness: eff(100) }) }] },
  coordinateResponse:   { control: [{ type: 'emergencyProcedure', scope: parkScope, ttlBase: 60, payload: (a, eff) => ({ coordinationScore: eff(100) }) }] },
  escalateIssues:       { control: [{ type: 'serviceEscalation', scope: targetScope, ttlBase: 60, payload: (a, eff) => ({ escalationScore: eff(100) }) }] },

  // --- service recovery ---------------------------------------------------
  issueRefunds:       { control: [{ type: 'guestCompensation', scope: targetScope, ttlBase: 120, payload: (a, eff) => ({ kind: 'refund', amount: Math.floor(eff(2000)), guests: a.guests || null }) }] },
  provideCompensation:{ control: [{ type: 'guestCompensation', scope: targetScope, ttlBase: 120, payload: (a, eff) => ({ kind: 'compensation', amount: Math.floor(eff(1500)), guests: a.guests || null }) }] },

  // --- social -------------------------------------------------------------
  respondToMentions: { control: [{ type: 'socialMediaBoost', scope: parkScope, ttlBase: 120, payload: (a, eff) => ({ responses: Math.floor(eff(50)) }) }] },
  manageReputation:  { control: [{ type: 'socialMediaBoost', scope: parkScope, ttlBase: 180, payload: (a, eff) => ({ sentimentLift: eff(40) / 100 }) }] },
  engageInfluencers: {
    control: [
      { type: 'socialMediaBoost', scope: parkScope, ttlBase: 240, payload: (a, eff) => ({ reach: Math.floor(eff(10000)) }) },
      { type: 'staffAllocation',  scope: targetScope, ttlBase: 60, payload: (a, eff) => ({ count: Math.max(1, Math.floor(eff(2))) }) },
    ],
    effects: () => ['redistributeArea'],
  },
};

const ACTION_TYPES = Object.keys(ACTION_SPECS);

/** Control types the specs can emit — the vocabulary park_operational_state uses. */
const CONTROL_TYPES = [...new Set(
  Object.values(ACTION_SPECS).flatMap((s) => (s.control || []).map((c) => c.type)),
)].sort();

/**
 * Resolve an action into durable writes.
 *
 * Returns { diceRoll, label, controlEntries, revenueAmount, effects } without
 * touching the database — the simulator performs the writes so they batch with
 * the rest of the tick.
 */
function resolveAction(action, { source = 'operator', now = new Date(), diceRoll = null } = {}) {
  const spec = ACTION_SPECS[action.type];
  if (!spec) {
    const err = new Error(`Unknown agent action type "${action.type}"`);
    err.code = 'UNKNOWN_ACTION';
    err.knownTypes = ACTION_TYPES;
    throw err;
  }

  const roll = diceRoll ?? rollD20();
  const eff = (base) => calculateEffectiveness(base, roll);
  const label = effectivenessLabel(roll);

  const controlEntries = (spec.control || []).map((c) => {
    const ttlMinutes = Math.max(1, Math.floor(calculateEffectiveness(c.ttlBase ?? 60, roll)));
    return {
      controlType: c.type,
      scopeKey: typeof c.scope === 'function' ? c.scope(action) : c.scope,
      payload: { ...c.payload(action, eff), diceRoll: roll, outcome: label },
      source,
      expiresAt: new Date(now.getTime() + ttlMinutes * 60_000),
    };
  });

  // A critical failure (1) produces no revenue at all rather than a quarter of it;
  // the original still credited 0.25x, which let a failed action earn money.
  const revenueAmount = spec.revenue && roll > 1
    ? Math.round(calculateEffectiveness(spec.revenue, roll) * 100) / 100
    : 0;

  return {
    diceRoll: roll,
    label,
    controlEntries,
    revenueAmount,
    effects: spec.effects ? spec.effects(action) : [],
  };
}

module.exports = {
  ACTION_SPECS,
  ACTION_TYPES,
  CONTROL_TYPES,
  rollD20,
  calculateEffectiveness,
  effectivenessLabel,
  resolveAction,
};
