'use strict';

/**
 * Response playbooks: what to do about each kind of incident.
 *
 * A playbook is an ordered list of steps. A step is either a check an operator
 * ticks off (`manual`), a field team to send (`dispatch`), or a park action
 * (`action`), which runs on the generator's control plane through
 * AgentHarness.operatorAction() with the same policy risk tiers the agents
 * use: a high-risk action (lockdown, evacuation) needs the operator to confirm
 * it on the page, and is recorded in the harness audit trail either way.
 *
 * Steps that target a place take the incident's area. `when` limits a step to
 * the severities it suits, so a LOW altercation does not offer a lockdown.
 */

const ALL = ['CRITICAL', 'HIGH', 'MEDIUM', 'LOW'];
const SERIOUS = ['CRITICAL', 'HIGH'];

/** Field teams per domain, in the order they are offered. */
const TEAMS = {
  safety: ['First Aid', 'Guest Services', 'Lifeguards', 'Security Patrol'],
  security: ['Security Patrol', 'K9 Unit', 'Guest Services', 'First Aid'],
  maintenance: ['Ride Maintenance', 'Facilities', 'Electrical'],
  guestFlow: ['Operations', 'Guest Services', 'Security Patrol'],
};

const manual = (label) => ({ kind: 'manual', label });
const dispatch = (team, label = `Dispatch ${team}`) => ({ kind: 'dispatch', team, label });
const action = (type, label, when = ALL) => ({ kind: 'action', action: type, label, when });

const PLAYBOOKS = {
  lost_child: {
    title: 'Lost child',
    steps: [
      manual('Take the child\'s description and where they were last seen'),
      dispatch('Guest Services', 'Send Guest Services to the reporting point'),
      action('deploySecurityTeam', 'Brief security patrols in the area'),
      manual('Alert gate staff to watch the exits'),
      manual('Reunite with a guardian and check identity'),
    ],
  },
  medical_assist: {
    title: 'Medical assist',
    steps: [
      dispatch('First Aid'),
      manual('Clear an access route for the responders'),
      action('redirectGuests', 'Redirect guest flow around the scene', SERIOUS),
      action('coordinateResponse', 'Coordinate with emergency services', ['CRITICAL']),
      manual('Record the outcome and any onward transport'),
    ],
  },
  altercation: {
    title: 'Altercation',
    steps: [
      dispatch('Security Patrol'),
      action('deploySecurityTeam', 'Deploy a security team'),
      action('coordinateResponse', 'Coordinate the response park-wide', ['CRITICAL']),
      manual('Separate the parties and take statements'),
      manual('Decide on ejection or police referral'),
    ],
  },
  restricted_access: {
    title: 'Restricted-area access',
    steps: [
      dispatch('Security Patrol'),
      manual('Check the door or gate and the CCTV for the entry'),
      action('deploySecurityTeam', 'Deploy a security team to sweep the area'),
      action('lockdownArea', 'Lock down the area', ['CRITICAL']),
      manual('Escort the person out and record the breach'),
    ],
  },
  unattended_bag: {
    title: 'Unattended bag',
    steps: [
      manual('Cordon 30 metres around the item; do not touch it'),
      dispatch('Security Patrol'),
      dispatch('K9 Unit', 'Request the K9 unit'),
      action('evacuateSection', 'Evacuate the section', SERIOUS),
      manual('Clear the item or hand over to police'),
    ],
  },
  crowding: {
    title: 'Crowding',
    steps: [
      action('redirectGuests', 'Redirect guests to quieter areas'),
      action('openFastPass', 'Open extra queue capacity'),
      action('allocateStaff', 'Add staff to the area'),
      manual('Watch the camera counts until they fall back'),
    ],
  },
  loitering: {
    title: 'Loitering',
    steps: [
      dispatch('Security Patrol', 'Send a patrol to check on the person'),
      manual('Review the camera footage'),
    ],
  },
  perimeter: {
    title: 'Perimeter breach',
    steps: [
      dispatch('Security Patrol'),
      manual('Check the fence line on CCTV'),
      action('deploySecurityTeam', 'Deploy a security team to the perimeter'),
      manual('Repair or secure the breach point'),
    ],
  },
  environment: {
    title: 'Environmental limit',
    steps: [
      manual('Confirm the reading with a manual test'),
      action('deployEquipment', 'Deploy treatment or ventilation equipment'),
      manual('Close the attraction or space if the reading holds'),
      dispatch('Facilities'),
    ],
  },
  ride_condition: {
    title: 'Ride or structure alarm',
    steps: [
      dispatch('Ride Maintenance'),
      action('adjustCapacity', 'Reduce ride capacity while it is checked'),
      action('emergencyMaintenance', 'Emergency maintenance (closes the ride)', SERIOUS),
      manual('Inspect and sign off before reopening'),
    ],
  },
  ride_down: {
    title: 'Ride down',
    steps: [
      dispatch('Ride Maintenance'),
      manual('Tell the queue and offer return times'),
      action('redirectGuests', 'Redirect the queue to nearby attractions'),
      action('provideCompensation', 'Compensate guests who were on the ride', SERIOUS),
      manual('Test run and sign off before reopening'),
    ],
  },
  maintenance_due: {
    title: 'Predicted failure',
    steps: [
      action('scheduleMaintenance', 'Schedule the repair'),
      dispatch('Ride Maintenance'),
      action('emergencyMaintenance', 'Emergency maintenance now', SERIOUS),
      manual('Record the repair and close the alert'),
    ],
  },
  camera_blind: {
    title: 'Camera coverage',
    steps: [
      manual('Check the camera feed: blocked, moved or dark'),
      dispatch('Security Patrol', 'Cover the area with a patrol until the camera is back'),
      dispatch('Electrical', 'Send Electrical to the camera'),
    ],
  },
  device_fault: {
    title: 'Device fault',
    steps: [
      dispatch('Facilities'),
      manual('Check power and the network link'),
      action('manageEquipment', 'Swap or reset the equipment'),
    ],
  },
};

const ENVIRONMENT_METRICS = ['chlorine', 'ph', 'pm25', 'co2', 'sound_level', 'humidity', 'temperature'];
const RIDE_METRICS = ['vibration', 'strain', 'brake_pressure', 'fluid_pressure', 'cycle_count'];

/** Which playbook an incident gets, from its type and metric. */
function playbookKey(incident) {
  const t = incident.type || '';
  if (PLAYBOOKS[t]) return t;
  if (incident.source === 'maintenance') return 'maintenance_due';
  const metric = incident.metric || '';
  if (metric === 'camera_blind') return 'camera_blind';
  if (metric === 'people_count') return 'crowding';
  if (metric === 'dwell_seconds') return 'loitering';
  if (metric === 'breach_score') return 'perimeter';
  if (ENVIRONMENT_METRICS.includes(metric)) return 'environment';
  if (RIDE_METRICS.includes(metric)) return 'ride_condition';
  return 'device_fault';
}

/** The playbook for an incident, with steps filtered to its severity. */
function playbookFor(incident) {
  const key = playbookKey(incident);
  const book = PLAYBOOKS[key];
  return {
    key,
    title: book.title,
    steps: book.steps
      .filter((s) => !s.when || s.when.includes(incident.severity))
      .map((s, i) => ({ id: `${key}.${i}`, ...s, when: undefined })),
  };
}

function list() {
  return Object.entries(PLAYBOOKS).map(([key, b]) => ({
    key,
    title: b.title,
    steps: b.steps.map((s, i) => ({ id: `${key}.${i}`, ...s })),
  }));
}

module.exports = { PLAYBOOKS, TEAMS, playbookFor, playbookKey, list };
