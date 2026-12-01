'use strict';

/**
 * Canonical domain vocabulary.
 *
 * The original had THREE conflicting sets of these constants:
 *
 *   1. data-manager.js constructor  — this.areas (6 areas), this.attractions (12 names)
 *   2. data-manager.js methods      — getParkAreas() (10 areas), getAttractions() (14)
 *   3. data-generator/index.js      — PARK_AREAS (9 areas, no Entrance Gates)
 *
 * Set 2 is what the simulator and movement generation actually used. Set 1 was
 * only reachable from generateSocialPosts(), which meant social posts referenced
 * attractions like "Thunder Mountain Railway" in areas like "Future World" that
 * existed nowhere else in the dataset. Set 3 belonged to the standalone batch
 * generator, now retired.
 *
 * This module is the single source of truth. Everything that names an area, an
 * attraction, a restaurant or a shop reads it from here, so a social post can
 * only ever mention a place that exists.
 */

const PARK_NAME = 'Magical Adventure';

// 'Entrance Gates' is the arrival area. Several call sites deliberately exclude
// it when picking a destination, since nobody travels *to* the gates mid-visit.
const ENTRANCE_AREA = 'Entrance Gates';

const PARK_AREAS = [
  ENTRANCE_AREA,
  'Main Street Plaza',
  'Fantasy Kingdom',
  'Adventure Land',
  'Tomorrow World',
  'Wild West Town',
  'Enchanted Forest',
  'Dragon Heights',
  'Princess Gardens',
  'Pirate Cove',
];

/** Areas a visitor can travel to during a visit (everything but the gates). */
const DESTINATION_AREAS = PARK_AREAS.filter((a) => a !== ENTRANCE_AREA);

const ATTRACTIONS = [
  { name: 'Dragon Coaster',             area: 'Dragon Heights',    type: 'thrill',       duration: 3,  outdoor: true },
  { name: 'Enchanted Castle Tour',      area: 'Fantasy Kingdom',   type: 'family',       duration: 20, outdoor: false },
  { name: 'Ancient Crater Explorer',    area: 'Tomorrow World',    type: 'thrill',       duration: 4,  outdoor: false },
  { name: 'Pirates of the Cove',        area: 'Pirate Cove',       type: 'water',        duration: 12, outdoor: true },
  { name: 'Princess Tea Party',         area: 'Princess Gardens',  type: 'character',    duration: 30, outdoor: false },
  { name: 'Wild West Shootout',         area: 'Wild West Town',    type: 'interactive',  duration: 8,  outdoor: true },
  { name: 'Fairy Tale Carousel',        area: 'Fantasy Kingdom',   type: 'family',       duration: 3,  outdoor: true },
  { name: 'Tomorrow Transport',         area: 'Tomorrow World',    type: 'transport',    duration: 15, outdoor: false },
  { name: 'Mystic Forest Walk',         area: 'Enchanted Forest',  type: 'walkthrough',  duration: 25, outdoor: true },
  { name: 'Dragon Flight Simulator',    area: 'Dragon Heights',    type: 'simulator',    duration: 6,  outdoor: false },
  { name: 'Pirate Ship Battle',         area: 'Pirate Cove',       type: 'thrill',       duration: 5,  outdoor: true },
  { name: 'Magical Adventure Parade',   area: 'Main Street Plaza', type: 'parade',       duration: 45, outdoor: true },
  { name: 'Thunder Theater',            area: 'Main Street Plaza', type: 'show',         duration: 25, outdoor: false },
  { name: 'Adventure Arcade',           area: 'Tomorrow World',    type: 'arcade',       duration: 20, outdoor: false },
  // Adventure Land had no venues at all in the original, so any visitor routed
  // there generated a movement with no possible activity.
  { name: 'Jungle River Cruise',        area: 'Adventure Land',    type: 'water',        duration: 14, outdoor: true },
  { name: 'Safari Expedition Trek',     area: 'Adventure Land',    type: 'family',       duration: 22, outdoor: true },
  { name: 'Treetop Zip Line',           area: 'Adventure Land',    type: 'thrill',       duration: 7,  outdoor: true },
  { name: 'Lost Temple Puzzle',         area: 'Enchanted Forest',  type: 'interactive',  duration: 18, outdoor: false },
  { name: 'Gold Rush Mine Train',       area: 'Wild West Town',    type: 'thrill',       duration: 5,  outdoor: true },
];

const RESTAURANTS = [
  { name: 'Royal Feast Hall',    area: 'Fantasy Kingdom',   type: 'sit-down',      avgPrice: 45 },
  { name: 'Space Burger',        area: 'Tomorrow World',    type: 'quick-service', avgPrice: 15 },
  { name: 'Pirate Grub',         area: 'Pirate Cove',       type: 'quick-service', avgPrice: 18 },
  { name: 'Enchanted Treats',    area: 'Main Street Plaza', type: 'snack',         avgPrice: 8 },
  { name: 'Dragon BBQ',          area: 'Dragon Heights',    type: 'quick-service', avgPrice: 22 },
  { name: 'Princess Pastries',   area: 'Princess Gardens',  type: 'snack',         avgPrice: 12 },
  { name: 'Jungle Canteen',      area: 'Adventure Land',    type: 'quick-service', avgPrice: 16 },
  { name: 'Saloon Steakhouse',   area: 'Wild West Town',    type: 'sit-down',      avgPrice: 38 },
  { name: 'Woodland Picnic Co.', area: 'Enchanted Forest',  type: 'snack',         avgPrice: 10 },
];

const SHOPS = [
  { name: 'Main Street Emporium', area: 'Main Street Plaza', type: 'general' },
  { name: 'Dragon Treasures',     area: 'Dragon Heights',    type: 'themed' },
  { name: 'Tomorrow Tech',        area: 'Tomorrow World',    type: 'themed' },
  { name: 'Pirate Booty',         area: 'Pirate Cove',       type: 'themed' },
  { name: 'Princess Boutique',    area: 'Princess Gardens',  type: 'apparel' },
  { name: 'Photo Memories',       area: 'Main Street Plaza', type: 'photos' },
  { name: 'Explorer Outfitters',  area: 'Adventure Land',    type: 'themed' },
  { name: 'Frontier Trading Post',area: 'Wild West Town',    type: 'general' },
  { name: 'Fairy Lights Gifts',   area: 'Enchanted Forest',  type: 'themed' },
  { name: 'Castle Keepsakes',     area: 'Fantasy Kingdom',   type: 'themed' },
];

const MERCHANDISE = [
  { item: 'T-Shirt',         price: 25, category: 'apparel' },
  { item: 'Hat',             price: 20, category: 'apparel' },
  { item: 'Plush Toy',       price: 30, category: 'toys' },
  { item: 'Pin',             price: 10, category: 'collectibles' },
  { item: 'Mug',             price: 15, category: 'drinkware' },
  { item: 'Keychain',        price: 8,  category: 'accessories' },
  { item: 'Photo Package',   price: 60, category: 'photos' },
  { item: 'Autograph Book',  price: 18, category: 'stationery' },
  { item: 'Light-Up Toy',    price: 25, category: 'toys' },
  { item: 'Poster',          price: 12, category: 'decor' },
  { item: 'Poncho',          price: 15, category: 'weather', weatherTrigger: 'rain' },
  { item: 'Umbrella',        price: 22, category: 'weather', weatherTrigger: 'rain' },
  { item: 'Sunscreen',       price: 18, category: 'weather', weatherTrigger: 'hot' },
  { item: 'Water Bottle',    price: 12, category: 'weather', weatherTrigger: 'hot' },
  { item: 'Hand Warmers',    price: 8,  category: 'weather', weatherTrigger: 'cold' },
  { item: 'Winter Scarf',    price: 28, category: 'weather', weatherTrigger: 'cold' },
];

const SOCIAL_NETWORKS = ['Facebook', 'Instagram', 'Twitter', 'TikTok', 'Snapchat', 'Pinterest', 'Reddit'];
const VISITOR_TYPES = ['first_timer', 'occasional', 'regular', 'annual_pass', 'vip'];
const GROUP_TYPES = ['solo', 'couple', 'family_young_kids', 'family_teens', 'friends', 'school_group'];
const SENTIMENTS = ['positive', 'negative', 'neutral'];

const IOT_DEVICE_TYPES = ['camera', 'weather_station', 'ride_sensor', 'smart_trash', 'energy_meter'];
const SEVERITIES = ['LOW', 'MEDIUM', 'HIGH', 'CRITICAL'];

// ---------------------------------------------------------------------------
// Derived lookups. Built once at module load.
// ---------------------------------------------------------------------------

const ATTRACTION_NAMES = ATTRACTIONS.map((a) => a.name);
const RESTAURANT_NAMES = RESTAURANTS.map((r) => r.name);
const SHOP_NAMES = SHOPS.map((s) => s.name);

const ATTRACTIONS_BY_AREA = ATTRACTIONS.reduce((acc, a) => {
  (acc[a.area] = acc[a.area] || []).push(a);
  return acc;
}, {});

const RESTAURANTS_BY_AREA = RESTAURANTS.reduce((acc, r) => {
  (acc[r.area] = acc[r.area] || []).push(r);
  return acc;
}, {});

const SHOPS_BY_AREA = SHOPS.reduce((acc, s) => {
  (acc[s.area] = acc[s.area] || []).push(s);
  return acc;
}, {});

// Fail loudly at load if a venue references an area that doesn't exist. This is
// exactly the class of inconsistency the original shipped with.
(function validate() {
  const areaSet = new Set(PARK_AREAS);
  const offenders = [];
  for (const [label, list] of [['attraction', ATTRACTIONS], ['restaurant', RESTAURANTS], ['shop', SHOPS]]) {
    for (const venue of list) {
      if (!areaSet.has(venue.area)) offenders.push(`${label} "${venue.name}" -> unknown area "${venue.area}"`);
    }
  }
  if (offenders.length) {
    throw new Error(`Domain constants are inconsistent:\n  ${offenders.join('\n  ')}`);
  }
})();

module.exports = {
  PARK_NAME,
  ENTRANCE_AREA,
  PARK_AREAS,
  DESTINATION_AREAS,
  ATTRACTIONS,
  RESTAURANTS,
  SHOPS,
  MERCHANDISE,
  SOCIAL_NETWORKS,
  VISITOR_TYPES,
  GROUP_TYPES,
  SENTIMENTS,
  IOT_DEVICE_TYPES,
  SEVERITIES,
  ATTRACTION_NAMES,
  RESTAURANT_NAMES,
  SHOP_NAMES,
  ATTRACTIONS_BY_AREA,
  RESTAURANTS_BY_AREA,
  SHOPS_BY_AREA,
};
