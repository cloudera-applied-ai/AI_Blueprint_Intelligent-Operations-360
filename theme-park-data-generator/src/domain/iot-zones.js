'use strict';

/**
 * IoT zone -> canonical park area mapping.
 *
 * The original IoT simulator used a fifth, independent vocabulary: 13 camera
 * zones and 22 device locations including 'Thunder Mountain', 'Space Rocket',
 * 'Main Entrance', 'Parking Lot A' and 'Main Power Station'. Only two of those
 * ('Adventure Land', 'Fantasy Kingdom') appeared in the park's own area list, so
 * IoT crowd-density data could never be joined to visitor movement data.
 *
 * Rather than force every sensor into a guest-facing area — parking lots and
 * perimeter cameras genuinely aren't in one — each zone keeps its native label
 * and maps to a canonical area where that is meaningful, or to null where it
 * isn't. Analytics that join IoT to movements filter on a non-null area.
 */

const { PARK_AREAS } = require('./constants');

const ZONE_TO_AREA = {
  // Gates
  'Main Entrance':        'Entrance Gates',
  'South Entrance':       'Entrance Gates',
  'South Gate':           'Entrance Gates',

  // Guest areas that already matched
  'Adventure Land':       'Adventure Land',
  'Fantasy Kingdom':      'Fantasy Kingdom',

  // Ride zones named after attractions that are not in the attraction list;
  // mapped to the area whose character they match.
  'Thunder Mountain':     'Dragon Heights',
  'Space Rocket':         'Tomorrow World',
  'Splash Zone':          'Pirate Cove',
  'Kids Zone':            'Princess Gardens',

  // Central / commercial
  'Main Street':          'Main Street Plaza',
  'Central Plaza':        'Main Street Plaza',
  'North Plaza':          'Main Street Plaza',
  'Food Court North':     'Main Street Plaza',
  'Food Court South':     'Main Street Plaza',
  'Gift Shop Plaza':      'Main Street Plaza',
  'Concert Area':         'Main Street Plaza',
  'Indoor Theater':       'Main Street Plaza',
  'Main Restroom Block':  'Main Street Plaza',
  'Food Court Restroom':  'Main Street Plaza',

  // Outside guest-facing areas — deliberately null.
  'Parking Lot A':        null,
  'Parking Lot B':        null,
  'Parking Lot C':        null,
  'Parking Restroom':     null,
  'Perimeter North':      null,
  'Perimeter South':      null,
  'Main Power Station':   null,
};

/** Canonical area for a zone, or null when the zone is outside guest areas. */
function areaForZone(zone) {
  if (zone in ZONE_TO_AREA) return ZONE_TO_AREA[zone];
  // An unmapped zone is a bug, not a null: fail loudly so new devices get mapped.
  throw new Error(`Unmapped IoT zone "${zone}" — add it to src/domain/iot-zones.js`);
}

function isMapped(zone) {
  return zone in ZONE_TO_AREA;
}

// Every non-null target must be a real park area.
(function validate() {
  const areas = new Set(PARK_AREAS);
  const bad = Object.entries(ZONE_TO_AREA)
    .filter(([, area]) => area !== null && !areas.has(area))
    .map(([zone, area]) => `${zone} -> "${area}"`);
  if (bad.length) {
    throw new Error(`iot-zones.js maps to unknown park areas:\n  ${bad.join('\n  ')}`);
  }
})();

module.exports = { ZONE_TO_AREA, areaForZone, isMapped };
