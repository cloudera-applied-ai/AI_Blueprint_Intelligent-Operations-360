'use strict';

/**
 * The park's field staff and who answers what.
 *
 * A fixed roster rather than generated people: the names appear on incidents
 * in the Application, and a fixed list keeps them the same across a rebuild
 * without spending the seeded random stream on them.
 */

const { PARK_AREAS } = require('./constants');

const SHIFTS = {
  day: { from: 7, to: 15 },
  swing: { from: 15, to: 23 },
  night: { from: 23, to: 7 },
};

/** Team -> [names]. Shifts and home areas are assigned in order below. */
const ROSTER = {
  'First Aid': ['Maya Okafor', 'Daniel Reyes', 'Priya Natarajan', 'Tom Becker', 'Lena Novak'],
  'Guest Services': ['Sofia Marin', 'James Whitfield', 'Aisha Rahman', 'Ben Carter', 'Hana Sato', 'Luis Ortega'],
  'Security Patrol': ['Marcus Hale', 'Nina Petrova', 'Omar Haddad', 'Grace Kim', 'Victor Silva', 'Ella Brooks', 'Sam Turner'],
  'K9 Unit': ['Rita Alvarez', 'Jonas Weber'],
  Lifeguards: ['Kai Nakamura', 'Zoe Martin', 'Ethan Clarke'],
  'Ride Maintenance': ['Ivan Kowalski', 'Chloe Dubois', 'Arjun Mehta', 'Noah Fischer', 'Fatima Zahra'],
  Facilities: ['Paul Jensen', 'Rosa Lima', 'Kenji Ito'],
  Electrical: ['Anna Schmidt', 'Leo Moretti'],
  Operations: ['Clara Hughes', 'Mateo Garcia', 'Ruth Adeyemi'],
};

const SHIFT_ORDER = ['day', 'swing', 'night'];

const STAFF = Object.entries(ROSTER).flatMap(([team, names], t) => names.map((name, i) => ({
  staffId: `STF-${String(t + 1).padStart(2, '0')}${String(i + 1).padStart(2, '0')}`,
  name,
  team,
  role: i === 0 ? 'lead' : 'member',
  homeArea: PARK_AREAS[(t * 3 + i) % PARK_AREAS.length],
  // Day and swing are staffed most; one in four works nights.
  shift: i % 4 === 3 ? 'night' : SHIFT_ORDER[i % 2],
})));

/** Which team answers a security event first. */
const TEAM_FOR_EVENT = {
  medical_assist: 'First Aid',
  lost_child: 'Guest Services',
  altercation: 'Security Patrol',
  restricted_access: 'Security Patrol',
  unattended_bag: 'Security Patrol',
};

/**
 * Minutes from report to on-scene and on-scene to resolved, by severity.
 * Serious calls get the faster response and take longer to close out.
 */
const RESPONSE_MINUTES = {
  CRITICAL: { dispatch: [0.3, 1.5], travel: [1.5, 4], work: [15, 45] },
  HIGH: { dispatch: [0.5, 2.5], travel: [2, 6], work: [10, 35] },
  MEDIUM: { dispatch: [1, 5], travel: [3, 9], work: [6, 25] },
  LOW: { dispatch: [2, 10], travel: [4, 12], work: [4, 15] },
};

const OUTCOMES = {
  medical_assist: ['Treated on site', 'Treated and released', 'Transported to hospital', 'Refused treatment'],
  lost_child: ['Reunited with guardian', 'Reunited at Guest Services', 'Found by security, reunited'],
  altercation: ['Parties separated', 'Guests escorted out', 'Resolved with a warning', 'Referred to police'],
  restricted_access: ['Guest escorted out', 'Door secured', 'Staff member, authorised'],
  unattended_bag: ['Owner located', 'Bag cleared, lost property', 'Cleared by K9'],
  ride: ['Reset and tested', 'Sensor replaced', 'Restraint adjusted', 'Cleared after inspection'],
  incident: ['Handled on site', 'Resolved, no further action', 'Handed to the duty manager'],
};

function onShift(staff, at) {
  const h = at.getHours();
  const s = SHIFTS[staff.shift];
  return s.from < s.to ? h >= s.from && h < s.to : h >= s.from || h < s.to;
}

module.exports = { STAFF, SHIFTS, TEAM_FOR_EVENT, RESPONSE_MINUTES, OUTCOMES, onShift, TEAMS: Object.keys(ROSTER) };
