'use strict';

/**
 * The specialist agents the orchestrator manages.
 *
 * Each specialist owns a slice of the operation: its mission (the system prompt
 * when a model drives it), the status lights that wake it, the tools it may
 * use, the actions it may propose, and the rule-based detectors it falls back
 * on when no model is configured. The detectors are the 14 SQL agents from
 * services/agent-system.js, grouped by domain — they are the specialists'
 * playbook rather than independent agents.
 *
 * Adding a specialist is adding an entry here; the orchestrator, policy, audit
 * trail and UI pick it up without further changes.
 */

const cruise = require('../analytics/cruise');

/** Read tools every specialist gets. */
const COMMON_TOOLS = ['ops_status', 'live_park_state', 'active_controls', 'run_detector', 'notify_operators'];

/** A rule the original 14 agents lacked: nobody watched the fleet. */
const cruiseDetector = {
  id: 'cruiseIssueAgent',
  name: 'Cruise Issue Escalation',
  description: 'Closes out critical cruise issues that have been open too long.',
  detect: async ({ engine }) => {
    const open = await cruise.issues(engine, { openOnly: true, top: 100 });
    const stale = open.filter((i) => i.severity === 'CRITICAL' && Number(i.hoursOpen) >= 2);
    if (stale.length === 0) return null;
    const oldest = stale.reduce((a, b) => (Number(b.hoursOpen) > Number(a.hoursOpen) ? b : a));
    return {
      summary: `${stale.length} critical cruise issue(s) open over 2h; oldest is ${oldest.issueType} on ${oldest.shipName} (${oldest.hoursOpen}h)`,
      severity: stale.length > 3 ? 'HIGH' : 'MEDIUM',
      metrics: { staleCritical: stale.length, oldestHours: Number(oldest.hoursOpen) },
      actions: [{ type: 'resolveCruiseIssue', issueId: oldest.id, ship: oldest.shipName }],
    };
  },
};

const SPECIALISTS = [
  {
    id: 'park-ops',
    name: 'Park Operations',
    icon: 'gauge',
    mission: 'Keep queues, crowding and guest flow within service levels across every area, and adapt operations to the weather.',
    lights: ['park'],
    detectors: ['waitTimeAgent', 'crowdAgent', 'weatherAgent'],
    tools: ['area_conditions', 'attraction_waits', 'crowd_density', 'weather'],
    allowedActions: ['allocateStaff', 'openFastPass', 'adjustCapacity', 'updateSchedule', 'deployEquipment',
      'redirectGuests', 'redirectFlow', 'openAreas', 'adjustOperations'],
  },
  {
    id: 'guest-experience',
    name: 'Guest Experience',
    icon: 'heart',
    mission: 'Protect guest satisfaction: catch areas where sentiment turns negative, recover guests who had a bad visit, and manage the park\'s reputation online.',
    lights: ['social'],
    detectors: ['sentimentAgent', 'socialMediaAgent', 'guestServicesAgent', 'customerServiceAgent'],
    tools: ['sentiment_by_area', 'negative_posts', 'attraction_waits'],
    allowedActions: ['enhanceExperience', 'deployCharacters', 'respondToMentions', 'manageReputation',
      'engageInfluencers', 'escalateIssues', 'provideCompensation', 'issueRefunds'],
  },
  {
    id: 'safety-security',
    name: 'Safety & Security',
    icon: 'shield',
    mission: 'Keep guests and staff safe: respond to security incidents and critical sensor readings, and escalate emergencies. Lockdowns and evacuations always go to a human.',
    lights: ['security', 'iot'],
    detectors: ['securityAgent', 'emergencyAgent'],
    tools: ['security_events', 'iot_anomalies', 'crowd_density'],
    allowedActions: ['deploySecurityTeam', 'coordinateResponse', 'lockdownArea', 'evacuateSection',
      'evacuateAreas', 'activateEmergencyPlan'],
  },
  {
    id: 'engineering',
    name: 'Engineering',
    icon: 'wrench',
    mission: 'Keep rides and infrastructure running: act on predictive maintenance before failures, and trim energy use where draw runs above normal.',
    lights: ['maintenance', 'iot'],
    detectors: ['maintenanceAgent', 'energyAgent'],
    tools: ['maintenance_alerts', 'iot_anomalies', 'energy_usage'],
    allowedActions: ['scheduleMaintenance', 'deferMaintenance', 'emergencyMaintenance', 'manageEquipment',
      'adjustLighting', 'optimizeHVAC', 'adjustOperations'],
  },
  {
    id: 'commercial',
    name: 'Commercial',
    icon: 'dollar',
    mission: 'Grow revenue responsibly: keep retail and food stocked, run promotions when spend softens, and price to demand. Ticket price changes always go to a human.',
    lights: [],
    detectors: ['inventoryAgent', 'pricingAgent', 'revenueAgent'],
    tools: ['revenue_today', 'area_conditions'],
    allowedActions: ['restockStores', 'orderFood', 'optimizeMerchandise', 'upsellOpportunities',
      'targetedPromotions', 'loyaltyPrograms', 'activatePromos', 'dynamicParking', 'adjustTicketPrices'],
  },
  {
    id: 'cruise',
    name: 'Cruise Operations',
    icon: 'ship',
    mission: 'Watch the cruise fleet: make sure critical shipboard and port issues are handled promptly, and tell operators when the fleet needs attention.',
    lights: ['cruise'],
    detectors: ['cruiseIssueAgent'],
    tools: ['cruise_fleet', 'cruise_issues'],
    allowedActions: ['resolveCruiseIssue'],
  },
];

module.exports = { SPECIALISTS, COMMON_TOOLS, EXTRA_DETECTORS: [cruiseDetector] };
