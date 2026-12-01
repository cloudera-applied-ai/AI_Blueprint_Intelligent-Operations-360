'use strict';

/**
 * Cruise fleet.
 *
 * The original cruise-service.js read `data/cruise_ship_info.csv` (a Kaggle
 * dataset) which is not in the repository, caught the failure, and continued
 * with an empty fleet — so every cruise endpoint silently returned nothing.
 *
 * Rather than keep a silent fallback on a file that is not there, the fleet is
 * defined here with plausible specifications. Drop a real CSV at
 * data/cruise_ship_info.csv and loadFleetFromCsv() will prefer it.
 */

const path = require('path');
const fs = require('fs');

const CRUISE_LINES = [
  'Carnival', 'Royal Caribbean', 'Norwegian', 'Princess',
  'Celebrity', 'Holland America', 'MSC', 'Disney',
];

const PORTS = [
  'Port Canaveral', 'Miami', 'Galveston', 'New Orleans',
  'Tampa', 'Mobile', 'Charleston', 'Jacksonville',
];

/**
 * Specs are in the ranges the Kaggle cruise-ship dataset uses:
 * tonnage in thousands of GT, passengers in hundreds, length in hundreds of feet,
 * cabins in hundreds, crew in hundreds.
 */
const FLEET = [
  { shipId: 'SHIP_001', shipName: 'Carnival Horizon',      cruiseLine: 'Carnival',        tonnage: 133.5, passengers: 39.3, length: 10.6, cabins: 19.6, crew: 13.6 },
  { shipId: 'SHIP_002', shipName: 'Carnival Vista',        cruiseLine: 'Carnival',        tonnage: 133.5, passengers: 39.3, length: 10.6, cabins: 19.6, crew: 13.5 },
  { shipId: 'SHIP_003', shipName: 'Harmony of the Seas',   cruiseLine: 'Royal Caribbean', tonnage: 226.9, passengers: 54.7, length: 11.5, cabins: 27.4, crew: 21.0 },
  { shipId: 'SHIP_004', shipName: 'Allure of the Seas',    cruiseLine: 'Royal Caribbean', tonnage: 225.2, passengers: 54.0, length: 11.4, cabins: 27.0, crew: 20.8 },
  { shipId: 'SHIP_005', shipName: 'Norwegian Escape',      cruiseLine: 'Norwegian',       tonnage: 165.1, passengers: 43.9, length: 10.2, cabins: 20.1, crew: 16.5 },
  { shipId: 'SHIP_006', shipName: 'Norwegian Bliss',       cruiseLine: 'Norwegian',       tonnage: 168.0, passengers: 42.9, length: 10.3, cabins: 20.4, crew: 17.1 },
  { shipId: 'SHIP_007', shipName: 'Regal Princess',        cruiseLine: 'Princess',        tonnage: 142.2, passengers: 36.6, length: 10.5, cabins: 17.8, crew: 13.0 },
  { shipId: 'SHIP_008', shipName: 'Royal Princess',        cruiseLine: 'Princess',        tonnage: 142.2, passengers: 36.6, length: 10.5, cabins: 17.8, crew: 13.0 },
  { shipId: 'SHIP_009', shipName: 'Celebrity Edge',        cruiseLine: 'Celebrity',       tonnage: 130.8, passengers: 29.2, length: 10.6, cabins: 14.7, crew: 12.3 },
  { shipId: 'SHIP_010', shipName: 'Celebrity Reflection',  cruiseLine: 'Celebrity',       tonnage: 125.4, passengers: 30.7, length: 10.6, cabins: 15.4, crew: 12.5 },
  { shipId: 'SHIP_011', shipName: 'Nieuw Statendam',       cruiseLine: 'Holland America', tonnage: 99.5,  passengers: 26.6, length: 9.9,  cabins: 13.3, crew: 10.3 },
  { shipId: 'SHIP_012', shipName: 'Koningsdam',            cruiseLine: 'Holland America', tonnage: 99.5,  passengers: 26.6, length: 9.9,  cabins: 13.3, crew: 10.3 },
  { shipId: 'SHIP_013', shipName: 'MSC Seaside',           cruiseLine: 'MSC',             tonnage: 153.5, passengers: 43.5, length: 10.7, cabins: 21.7, crew: 15.4 },
  { shipId: 'SHIP_014', shipName: 'MSC Meraviglia',        cruiseLine: 'MSC',             tonnage: 171.6, passengers: 45.8, length: 10.8, cabins: 22.4, crew: 16.0 },
  { shipId: 'SHIP_015', shipName: 'Disney Dream',          cruiseLine: 'Disney',          tonnage: 129.7, passengers: 25.0, length: 10.8, cabins: 12.5, crew: 14.6 },
  { shipId: 'SHIP_016', shipName: 'Disney Fantasy',        cruiseLine: 'Disney',          tonnage: 130.0, passengers: 25.0, length: 10.8, cabins: 12.5, crew: 14.6 },
];

const ISSUE_TYPES = [
  'medical', 'mechanical', 'weather_delay', 'guest_conduct',
  'supply_shortage', 'port_congestion', 'sanitation', 'technical',
];

const SHIP_STATUSES = ['at_sea', 'docked', 'departing', 'arriving', 'anchored'];
const CABIN_CLASSES = ['interior', 'oceanview', 'balcony', 'suite'];

/**
 * Load a real Kaggle CSV if present, otherwise use the built-in fleet.
 * Returns { fleet, source }.
 */
function loadFleet(dataDir) {
  const csvPath = path.join(dataDir, 'cruise_ship_info.csv');
  if (!fs.existsSync(csvPath)) {
    return { fleet: FLEET, source: 'built-in' };
  }

  // Kaggle columns: Ship_name,Cruise_line,Age,Tonnage,passengers,length,cabins,passenger_density,crew
  const text = fs.readFileSync(csvPath, 'utf8').trim();
  const [header, ...rows] = text.split(/\r?\n/);
  const cols = header.split(',').map((c) => c.trim().toLowerCase());
  const idx = (name) => cols.indexOf(name);

  const fleet = rows.map((line, i) => {
    const f = line.split(',');
    return {
      shipId: `SHIP_${String(i + 1).padStart(3, '0')}`,
      shipName: f[idx('ship_name')]?.trim(),
      cruiseLine: f[idx('cruise_line')]?.trim(),
      tonnage: parseFloat(f[idx('tonnage')]),
      passengers: parseFloat(f[idx('passengers')]),
      length: parseFloat(f[idx('length')]),
      cabins: parseFloat(f[idx('cabins')]),
      crew: parseFloat(f[idx('crew')]),
    };
  }).filter((s) => s.shipName && s.cruiseLine);

  // An unreadable or empty CSV is a configuration error, not a reason to
  // silently produce no cruise data — which is what the original did.
  if (fleet.length === 0) {
    throw new Error(`${csvPath} exists but yielded no usable rows — check its header row`);
  }

  return { fleet, source: csvPath };
}

module.exports = {
  FLEET, CRUISE_LINES, PORTS, ISSUE_TYPES, SHIP_STATUSES, CABIN_CLASSES, loadFleet,
};
