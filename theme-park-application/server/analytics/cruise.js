'use strict';

/**
 * Cruise analytics.
 *
 * The original cruise-service.js read a Kaggle CSV that was not in the
 * repository, swallowed the error, and continued with an empty fleet — so every
 * cruise endpoint returned nothing and these analytics had no data at all.
 *
 * The `tourism` function below is the one the frontend's
 * `/api/analytics/tourism-combined` wanted: cruise arrivals correlated with park
 * attendance and spend. It needs the `user_id` link on cruise_passengers, which
 * the original had no way to express.
 */

const { sql, limit, periodDays } = require('../db/sql');
const d = require('../db/dialect');
const { round1, round2, num } = require('./util');

/** Fleet with its most recent operational snapshot. */
async function fleet(engine) {
  const rows = await engine.query(sql`
    SELECT s.ship_id, s.ship_name, s.cruise_line, s.tonnage, s.passengers,
           s.length_m, s.cabins, s.crew,
           o.status, o.occupancy_pct, o.satisfaction, o.revenue,
           o.fuel_efficiency, o.ts AS as_of
    FROM cruise_ships s
    LEFT JOIN (
      SELECT ship_id, status, occupancy_pct, satisfaction, revenue, fuel_efficiency, ts,
             ROW_NUMBER() OVER (PARTITION BY ship_id ORDER BY ts DESC) AS rn
      FROM cruise_operations
    ) o ON o.ship_id = s.ship_id AND o.rn = 1
    ORDER BY s.cruise_line, s.ship_name`, { label: 'cruise.fleet' });

  return rows.map((r) => ({
    shipId: r.ship_id,
    shipName: r.ship_name,
    cruiseLine: r.cruise_line,
    specs: {
      tonnage: num(r.tonnage),
      passengerCapacity: Math.round(num(r.passengers) * 100),
      lengthM: num(r.length_m),
      cabins: Math.round(num(r.cabins) * 100),
      crew: Math.round(num(r.crew) * 100),
    },
    latest: r.as_of ? {
      status: r.status,
      occupancyPercent: round1(r.occupancy_pct),
      satisfaction: round2(r.satisfaction),
      revenue: round2(r.revenue),
      fuelEfficiency: round2(r.fuel_efficiency),
      asOf: r.as_of,
    } : null,
  }));
}

/** Operations rolled up by cruise line. */
async function byLine(engine, { period = 'month' } = {}) {
  const cutoff = d.daysAgo(periodDays(period));

  const rows = await engine.query(sql`
    SELECT s.cruise_line AS cruise_line,
           COUNT(DISTINCT s.ship_id) AS ships,
           AVG(o.occupancy_pct) AS avg_occupancy,
           AVG(o.satisfaction) AS avg_satisfaction,
           SUM(o.revenue) AS revenue,
           AVG(o.fuel_efficiency) AS avg_fuel
    FROM cruise_ships s
    JOIN cruise_operations o ON o.ship_id = s.ship_id
    WHERE o.ts >= ${cutoff}
    GROUP BY s.cruise_line
    ORDER BY revenue DESC`, { label: 'cruise.byLine' });

  return rows.map((r) => ({
    cruiseLine: r.cruise_line,
    ships: num(r.ships),
    avgOccupancyPercent: round1(r.avg_occupancy),
    avgSatisfaction: round2(r.avg_satisfaction),
    revenue: round2(r.revenue),
    avgFuelEfficiency: round2(r.avg_fuel),
  }));
}

/** Daily operational series. */
async function operationsSeries(engine, { period = 'month', shipId = null } = {}) {
  const cutoff = d.daysAgo(periodDays(period));
  const day = d.dayOf('ts');
  const shipFilter = shipId ? sql`AND ship_id = ${shipId}` : '';

  const rows = await engine.query(sql`
    SELECT ${day} AS day,
           AVG(occupancy_pct) AS avg_occupancy,
           AVG(satisfaction) AS avg_satisfaction,
           SUM(revenue) AS revenue
    FROM cruise_operations
    WHERE ts >= ${cutoff}
      ${require('../db/sql').raw(shipFilter)}
    GROUP BY ${day}
    ORDER BY day`, { label: 'cruise.operationsSeries' });

  return rows.map((r) => ({
    day: String(r.day).slice(0, 10),
    avgOccupancyPercent: round1(r.avg_occupancy),
    avgSatisfaction: round2(r.avg_satisfaction),
    revenue: round2(r.revenue),
  }));
}

/**
 * Current ship positions.
 *
 * Windowed to the `hours` before the newest position, for the same reason as
 * iot.latestReadings: positions arrive every 30 seconds, and ranking the whole
 * history (350k rows and growing) to keep sixteen of them was the second
 * slowest query in the application.
 */
async function positions(engine, { hours = 6 } = {}) {
  const newest = await engine.one(sql`SELECT MAX(ts) AS latest FROM cruise_movements`,
    { label: 'cruise.positions.newest', cache: false });
  if (!newest?.latest) return [];
  const windowMs = Math.min(Math.max(Number(hours) || 6, 1), 168) * 3_600_000;
  const cutoff = new Date(new Date(newest.latest).getTime() - windowMs);

  const rows = await engine.query(sql`
    SELECT m.ship_id, s.ship_name, s.cruise_line,
           m.latitude, m.longitude, m.heading, m.speed_knots, m.destination, m.ts
    FROM (
      SELECT ship_id, latitude, longitude, heading, speed_knots, destination, ts,
             ROW_NUMBER() OVER (PARTITION BY ship_id ORDER BY ts DESC) AS rn
      FROM cruise_movements
      WHERE ts >= ${cutoff}
    ) m
    JOIN cruise_ships s ON s.ship_id = m.ship_id
    WHERE m.rn = 1
    ORDER BY s.ship_name`, { label: 'cruise.positions', cache: false });

  return rows.map((r) => ({
    shipId: r.ship_id,
    shipName: r.ship_name,
    cruiseLine: r.cruise_line,
    latitude: num(r.latitude),
    longitude: num(r.longitude),
    heading: num(r.heading),
    speedKnots: num(r.speed_knots),
    destination: r.destination,
    asOf: r.ts,
  }));
}

/** Issues, open first. */
async function issues(engine, { period = 'month', openOnly = false, top = 100 } = {}) {
  const cutoff = d.daysAgo(periodDays(period));
  const openFilter = openOnly ? sql`AND i.resolved_at IS NULL` : '';

  const rows = await engine.query(sql`
    SELECT i.id, i.ship_id, s.ship_name, s.cruise_line, i.ts, i.issue_type,
           i.severity, i.description, i.resolved_at, i.resolved_by
    FROM cruise_issues i
    JOIN cruise_ships s ON s.ship_id = i.ship_id
    WHERE i.ts >= ${cutoff}
      ${require('../db/sql').raw(openFilter)}
    ORDER BY CASE WHEN i.resolved_at IS NULL THEN 0 ELSE 1 END,
             CASE i.severity WHEN 'CRITICAL' THEN 1 WHEN 'HIGH' THEN 2
                             WHEN 'MEDIUM' THEN 3 ELSE 4 END,
             i.ts DESC
    LIMIT ${limit(top, 100, 500)}`, { label: 'cruise.issues' });

  return rows.map((r) => ({
    id: r.id,
    shipId: r.ship_id,
    shipName: r.ship_name,
    cruiseLine: r.cruise_line,
    timestamp: r.ts,
    issueType: r.issue_type,
    severity: r.severity,
    description: r.description,
    resolved: r.resolved_at != null,
    resolvedAt: r.resolved_at,
    resolvedBy: r.resolved_by,
    // Hours open: a useful SLA signal, and the reason resolved_at is a timestamp
    // rather than a boolean.
    hoursOpen: r.resolved_at
      ? round1((new Date(r.resolved_at) - new Date(r.ts)) / 3_600_000)
      : round1((Date.now() - new Date(r.ts)) / 3_600_000),
  }));
}

/** Mean time to resolve, by issue type. */
async function resolutionTimes(engine, { period = 'quarter' } = {}) {
  const cutoff = d.daysAgo(periodDays(period));

  // Resolution time is computed in JS from two timestamps rather than in SQL,
  // because timestamp subtraction differs between the engines.
  const rows = await engine.query(sql`
    SELECT issue_type, severity, ts, resolved_at
    FROM cruise_issues
    WHERE ts >= ${cutoff} AND resolved_at IS NOT NULL`,
  { label: 'cruise.resolutionTimes' });

  const grouped = new Map();
  for (const r of rows) {
    const hours = (new Date(r.resolved_at) - new Date(r.ts)) / 3_600_000;
    if (!grouped.has(r.issue_type)) grouped.set(r.issue_type, []);
    grouped.get(r.issue_type).push(hours);
  }

  return [...grouped.entries()]
    .map(([issueType, hours]) => ({
      issueType,
      resolved: hours.length,
      avgHours: round1(hours.reduce((a, b) => a + b, 0) / hours.length),
      maxHours: round1(Math.max(...hours)),
    }))
    .sort((a, b) => b.avgHours - a.avgHours);
}

/**
 * Cruise arrivals against park attendance and spend.
 *
 * This is `/api/analytics/tourism-combined`. It depends on cruise_passengers
 * carrying a user_id for guests who also visited the park — without that link
 * the two domains can only be displayed side by side, never correlated.
 */
async function tourism(engine, { period = 'month' } = {}) {
  const cutoff = d.daysAgo(periodDays(period));
  const embarkDay = d.dayOf('p.embarked_at');
  const purchaseDay = d.dayOf('pu.ts');

  const arrivals = await engine.query(sql`
    SELECT ${embarkDay} AS day,
           COUNT(*) AS passengers,
           SUM(CASE WHEN p.visited_park THEN 1 ELSE 0 END) AS visited_park,
           COUNT(DISTINCT p.ship_id) AS ships
    FROM cruise_passengers p
    WHERE p.embarked_at >= ${cutoff}
    GROUP BY ${embarkDay}
    ORDER BY day`, { label: 'cruise.tourism.arrivals' });

  const parkSpend = await engine.query(sql`
    SELECT ${purchaseDay} AS day,
           SUM(pu.amount) AS cruise_guest_revenue,
           COUNT(DISTINCT pu.user_id) AS cruise_guests_spending
    FROM purchases pu
    WHERE pu.ts >= ${cutoff}
      AND pu.user_id IN (SELECT user_id FROM cruise_passengers WHERE user_id IS NOT NULL)
    GROUP BY ${purchaseDay}
    ORDER BY day`, { label: 'cruise.tourism.spend' });

  const spendByDay = new Map(parkSpend.map((r) => [String(r.day).slice(0, 10), r]));

  const series = arrivals.map((a) => {
    const day = String(a.day).slice(0, 10);
    const s = spendByDay.get(day);
    const passengers = num(a.passengers);
    const visited = num(a.visited_park);
    return {
      day,
      cruisePassengers: passengers,
      visitedPark: visited,
      conversionPercent: passengers ? round1((visited / passengers) * 100) : 0,
      ships: num(a.ships),
      cruiseGuestRevenue: round2(s?.cruise_guest_revenue || 0),
      cruiseGuestsSpending: num(s?.cruise_guests_spending),
    };
  });

  const totalPassengers = series.reduce((s, r) => s + r.cruisePassengers, 0);
  const totalVisited = series.reduce((s, r) => s + r.visitedPark, 0);
  const totalRevenue = series.reduce((s, r) => s + r.cruiseGuestRevenue, 0);

  return {
    period,
    summary: {
      cruisePassengers: totalPassengers,
      visitedPark: totalVisited,
      conversionPercent: totalPassengers ? round1((totalVisited / totalPassengers) * 100) : 0,
      cruiseGuestRevenue: round2(totalRevenue),
      revenuePerCruiseGuest: totalVisited ? round2(totalRevenue / totalVisited) : 0,
    },
    series,
  };
}

/** Passenger mix by cabin class. */
async function passengerMix(engine, { period = 'month' } = {}) {
  const cutoff = d.daysAgo(periodDays(period));

  const rows = await engine.query(sql`
    SELECT cabin_class, COUNT(*) AS passengers, AVG(party_size) AS avg_party,
           SUM(CASE WHEN visited_park THEN 1 ELSE 0 END) AS visited_park
    FROM cruise_passengers
    WHERE embarked_at >= ${cutoff}
    GROUP BY cabin_class
    ORDER BY passengers DESC`, { label: 'cruise.passengerMix' });

  return rows.map((r) => ({
    cabinClass: r.cabin_class,
    passengers: num(r.passengers),
    avgPartySize: round1(r.avg_party),
    visitedPark: num(r.visited_park),
    parkConversionPercent: num(r.passengers)
      ? round1((num(r.visited_park) / num(r.passengers)) * 100)
      : 0,
  }));
}

module.exports = {
  fleet, byLine, operationsSeries, positions, issues, resolutionTimes,
  tourism, passengerMix,
};
