'use strict';

/**
 * Live cruise producer.
 *
 * Replaces cruise-service.js. Two things about the original are worth knowing,
 * because both are fixed here:
 *
 *   * It started three setInterval timers in its constructor, which fired on
 *     `require`. They were never registered with the server's cron list, so
 *     gracefulShutdown could not stop them — and importing the module twice
 *     double-ran the whole thing.
 *
 *   * It read data/cruise_ship_info.csv, caught the missing-file error, and
 *     continued with an empty fleet, so every cruise endpoint silently returned
 *     nothing. The fleet now comes from src/domain/cruise-fleet.js, which prefers
 *     a real CSV when one is present and otherwise uses a built-in fleet.
 *
 * No timers here: the server owns scheduling, so shutdown actually stops it.
 */

const rng = require('../lib/random');
const clock = require('../lib/clock');
const { loadFleet, PORTS, ISSUE_TYPES, SHIP_STATUSES } = require('../domain/cruise-fleet');

class CruiseSimulator {
  constructor({ dbManager, config }) {
    this.db = dbManager;
    this.config = config;
    this.fleet = [];
    // Last known position per ship, so movement is a walk rather than a teleport.
    this.positions = new Map();
    this.stats = { operations: 0, movements: 0, issues: 0 };
  }

  async initialize() {
    const { fleet, source } = loadFleet(this.config.paths.dataDir);
    this.fleet = fleet;
    const written = await this.db.upsertCruiseShips(fleet);
    console.log(`Cruise: ${written} ships registered (source: ${source})`);

    for (const ship of fleet) {
      this.positions.set(ship.shipId, {
        latitude: rng.float(18.0, 30.5),
        longitude: rng.float(-89.5, -64.0),
        heading: rng.float(0, 359.9),
        speedKnots: rng.float(0, 22),
        destination: rng.pick(PORTS),
        status: rng.pick(SHIP_STATUSES),
      });
    }
    return written;
  }

  /** Operations snapshot per ship. */
  async sampleOperations() {
    if (!this.db.isReady() || this.fleet.length === 0) return [];
    const now = clock.now();

    const operations = this.fleet.map((ship) => {
      const pos = this.positions.get(ship.shipId);
      const capacity = ship.passengers * 100;
      const occupancy = rng.float(0.72, 1.02);
      return {
        id: `OP_${now.getTime()}_${ship.shipId}`,
        shipId: ship.shipId,
        timestamp: now,
        status: pos.status,
        occupancyPct: Number((occupancy * 100).toFixed(2)),
        satisfaction: Number(rng.float(3.2, 4.9).toFixed(2)),
        revenue: Number((capacity * occupancy * rng.float(95, 240)).toFixed(2)),
        fuelEfficiency: Number(rng.float(0.62, 0.94).toFixed(3)),
        details: { port: pos.destination, crew: Math.round(ship.crew * 100) },
      };
    });

    this.stats.operations += await this.db.insertCruiseOperationBatch(operations);
    return operations;
  }

  /**
   * Advance each ship along its heading and record the position.
   * A docked ship stays put; one at sea makes way.
   */
  async sampleMovements(elapsedMinutes = 0.5) {
    if (!this.db.isReady() || this.fleet.length === 0) return [];
    const now = clock.now();

    const rows = this.fleet.map((ship) => {
      const pos = this.positions.get(ship.shipId);

      // Occasionally change state; a status change implies a speed change.
      if (rng.chance(0.05)) {
        pos.status = rng.pick(SHIP_STATUSES);
        pos.destination = rng.pick(PORTS);
      }
      pos.speedKnots = pos.status === 'docked' || pos.status === 'anchored'
        ? 0
        : Math.max(0, Math.min(22, pos.speedKnots + rng.gaussian(0, 1.5)));
      pos.heading = (pos.heading + rng.gaussian(0, 4) + 360) % 360;

      // Dead reckoning: knots -> degrees. 1 nautical mile ~ 1/60 degree latitude;
      // longitude is scaled by cos(latitude).
      const nm = pos.speedKnots * (elapsedMinutes / 60);
      const rad = (pos.heading * Math.PI) / 180;
      pos.latitude += (nm / 60) * Math.cos(rad);
      pos.longitude += (nm / 60) * Math.sin(rad) / Math.max(0.2, Math.cos((pos.latitude * Math.PI) / 180));

      // Keep the fleet inside the Gulf/Caribbean box.
      pos.latitude = Math.min(30.5, Math.max(18.0, pos.latitude));
      pos.longitude = Math.min(-64.0, Math.max(-89.5, pos.longitude));

      return {
        shipId: ship.shipId,
        timestamp: now,
        latitude: Number(pos.latitude.toFixed(5)),
        longitude: Number(pos.longitude.toFixed(5)),
        heading: Number(pos.heading.toFixed(1)),
        speedKnots: Number(pos.speedKnots.toFixed(1)),
        destination: pos.destination,
      };
    });

    this.stats.movements += await this.db.insertCruiseMovementBatch(rows);
    return rows;
  }

  /** Occasional incidents. */
  async sampleIssues() {
    if (!this.db.isReady() || this.fleet.length === 0) return [];
    const now = clock.now();
    const issues = [];

    for (const ship of this.fleet) {
      if (!rng.chance(0.02)) continue;
      const severity = rng.weighted([['LOW', 0.4], ['MEDIUM', 0.35], ['HIGH', 0.2], ['CRITICAL', 0.05]]);
      issues.push({
        id: `CI_${now.getTime()}_${ship.shipId}`,
        shipId: ship.shipId,
        timestamp: now,
        issueType: rng.pick(ISSUE_TYPES),
        severity,
        description: `${ship.shipName}: reported incident`,
        details: { port: this.positions.get(ship.shipId).destination },
        resolvedAt: null,
        resolvedBy: null,
      });
    }

    if (issues.length) this.stats.issues += await this.db.insertCruiseIssueBatch(issues);
    return issues;
  }

  async resolveIssue(issueId, resolvedBy = 'operator') {
    const res = await this.db.resolveCruiseIssue(issueId, resolvedBy);
    return res.rowCount > 0;
  }

  getFleet() {
    return this.fleet.map((s) => ({ ...s, position: this.positions.get(s.shipId) || null }));
  }
}

module.exports = { CruiseSimulator };
