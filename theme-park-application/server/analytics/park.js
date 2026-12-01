'use strict';

/**
 * Park analytics.
 *
 * These replace the in-memory methods on the original ParkSimulator:
 * getRevenueAnalytics, getVisitorAnalytics, getAttractionAnalytics,
 * getHourlyAttractionData, getAreaAnalytics, getPurchaseAnalytics,
 * getTotalRevenue, calculateTrends, getHistoricalData and
 * getAttractionVisitorCounts — all of which iterated JavaScript Maps over
 * whatever happened to be resident in the current process.
 *
 * Two consequences of that are worth remembering: they could only ever see the
 * live session (so "revenue this month" meant "since the last restart"), and
 * because the DuckDB handle was ':memory:' there was no stored data to query
 * even if they had wanted to.
 */

const { sql, limit, periodDays } = require('../db/sql');
const d = require('../db/dialect');
const { round1, round2, asDay, delta } = require('./util');

/**
 * Revenue for a period, split by purchase type, plus the agent-driven
 * adjustments the generator records separately.
 */
async function revenue(engine, { period = 'today' } = {}) {
  const cutoff = d.daysAgo(periodDays(period));

  const byType = await engine.query(sql`
    SELECT purchase_type AS type,
           COUNT(*) AS transactions,
           SUM(amount) AS revenue,
           AVG(amount) AS avg_transaction,
           SUM(CASE WHEN weather_related THEN 1 ELSE 0 END) AS weather_driven
    FROM purchases
    WHERE ts >= ${cutoff}
    GROUP BY purchase_type
    ORDER BY revenue DESC`, { label: 'park.revenue.byType' });

  const adjustments = await engine.one(sql`
    SELECT COALESCE(SUM(amount), 0) AS revenue, COUNT(*) AS count
    FROM revenue_adjustments
    WHERE ts >= ${cutoff}`, { label: 'park.revenue.adjustments' });

  const purchaseRevenue = byType.reduce((s, r) => s + Number(r.revenue || 0), 0);
  const adjustmentRevenue = Number(adjustments?.revenue || 0);

  return {
    period,
    purchaseRevenue: round2(purchaseRevenue),
    adjustmentRevenue: round2(adjustmentRevenue),
    totalRevenue: round2(purchaseRevenue + adjustmentRevenue),
    adjustmentCount: Number(adjustments?.count || 0),
    transactions: byType.reduce((s, r) => s + Number(r.transactions || 0), 0),
    byType: byType.map((r) => ({
      type: r.type,
      transactions: Number(r.transactions),
      revenue: round2(r.revenue),
      avgTransaction: round2(r.avg_transaction),
      weatherDriven: Number(r.weather_driven),
    })),
  };
}

/** Daily revenue series, for the dashboard's trend chart. */
async function revenueSeries(engine, { period = 'month' } = {}) {
  const cutoff = d.daysAgo(periodDays(period));
  const day = d.dayOf('ts');

  const rows = await engine.query(sql`
    SELECT ${day} AS day,
           SUM(amount) AS revenue,
           COUNT(*) AS transactions,
           COUNT(DISTINCT user_id) AS buyers
    FROM purchases
    WHERE ts >= ${cutoff}
    GROUP BY ${day}
    ORDER BY day`, { label: 'park.revenueSeries' });

  return rows.map((r) => ({
    day: asDay(r.day),
    revenue: round2(r.revenue),
    transactions: Number(r.transactions),
    buyers: Number(r.buyers),
  }));
}

/** Visitor counts and visit characteristics for a period. */
async function visitors(engine, { period = 'today' } = {}) {
  // Filter on visit_date, the day the visit happened — not created_at, which is
  // when the row was written. A backfill writes every row at the same instant,
  // so filtering on created_at makes "visits today" return the whole dataset.
  const cutoffDay = d.daysAgo(periodDays(period)).toISOString().slice(0, 10);

  const totals = await engine.one(sql`
    SELECT COUNT(*) AS visits,
           COUNT(DISTINCT user_id) AS unique_visitors,
           AVG(duration) AS avg_duration,
           SUM(CASE WHEN is_active THEN 1 ELSE 0 END) AS in_park
    FROM visits
    WHERE visit_date >= ${cutoffDay}`, { label: 'park.visitors.totals' });

  const byTicket = await engine.query(sql`
    SELECT ticket_type, COUNT(*) AS visits, AVG(duration) AS avg_duration
    FROM visits
    WHERE visit_date >= ${cutoffDay}
    GROUP BY ticket_type
    ORDER BY visits DESC`, { label: 'park.visitors.byTicket' });

  const byGate = await engine.query(sql`
    SELECT entry_gate, COUNT(*) AS visits
    FROM visits
    WHERE visit_date >= ${cutoffDay}
    GROUP BY entry_gate
    ORDER BY visits DESC`, { label: 'park.visitors.byGate' });

  return {
    period,
    visits: Number(totals?.visits || 0),
    uniqueVisitors: Number(totals?.unique_visitors || 0),
    avgDurationMinutes: round1(totals?.avg_duration),
    currentlyInPark: Number(totals?.in_park || 0),
    byTicketType: byTicket.map((r) => ({
      ticketType: r.ticket_type,
      visits: Number(r.visits),
      avgDurationMinutes: round1(r.avg_duration),
    })),
    byEntryGate: byGate.map((r) => ({ gate: r.entry_gate, visits: Number(r.visits) })),
  };
}

/**
 * Arrival distribution by hour.
 *
 * Worth a note: this chart was impossible before. `generateEntryTime` returned
 * an Invalid Date (it read `.value` off a weightedArrayElement result, which is
 * already the value), so every visit silently fell back to a hardcoded 09:00 and
 * the distribution was a single bar.
 */
async function arrivalsByHour(engine, { period = 'month' } = {}) {
  const cutoffDay = d.daysAgo(periodDays(period)).toISOString().slice(0, 10);
  // entry_time, not created_at: the arrival hour is a property of the visit, not
  // of when the row was inserted.
  const hour = d.hourFromTimeText('entry_time');

  const rows = await engine.query(sql`
    SELECT ${hour} AS hour, COUNT(*) AS visits
    FROM visits
    WHERE visit_date >= ${cutoffDay} AND entry_time IS NOT NULL
    GROUP BY ${hour}
    ORDER BY hour`, { label: 'park.arrivalsByHour' });

  return rows.map((r) => ({ hour: Number(r.hour), visits: Number(r.visits) }));
}

/** Attraction performance: throughput and queue times. */
async function attractions(engine, { period = 'today', top = 20 } = {}) {
  const cutoff = d.daysAgo(periodDays(period));
  const name = d.jsonField('activity', 'name');
  const type = d.jsonField('activity', 'type');

  const rows = await engine.query(sql`
    SELECT ${name} AS attraction,
           area,
           COUNT(*) AS visits,
           COUNT(DISTINCT user_id) AS unique_visitors,
           AVG(wait_time) AS avg_wait,
           MAX(wait_time) AS max_wait,
           AVG(duration) AS avg_duration
    FROM movements
    WHERE ts >= ${cutoff}
      AND ${type} = 'attraction'
      AND ${name} IS NOT NULL
    GROUP BY ${name}, area
    ORDER BY visits DESC
    LIMIT ${limit(top, 20, 100)}`, { label: 'park.attractions' });

  return rows.map((r) => ({
    attraction: r.attraction,
    area: r.area,
    visits: Number(r.visits),
    uniqueVisitors: Number(r.unique_visitors),
    avgWaitMinutes: round1(r.avg_wait),
    maxWaitMinutes: Number(r.max_wait || 0),
    avgDurationMinutes: round1(r.avg_duration),
  }));
}

/** Hourly throughput per attraction for a given day. */
async function attractionsByHour(engine, { day = null, attraction = null } = {}) {
  const dayStart = day ? new Date(`${day}T00:00:00Z`) : d.startOfToday();
  const dayEnd = new Date(dayStart.getTime() + 86_400_000);
  const hour = d.hourOf('ts');
  const name = d.jsonField('activity', 'name');
  const type = d.jsonField('activity', 'type');

  // Optional filter built from a literal, never concatenated raw.
  const nameFilter = attraction
    ? sql`AND ${name} = ${attraction}`
    : '';

  const rows = await engine.query(sql`
    SELECT ${hour} AS hour, ${name} AS attraction,
           COUNT(*) AS visits, AVG(wait_time) AS avg_wait
    FROM movements
    WHERE ts >= ${dayStart} AND ts < ${dayEnd}
      AND ${type} = 'attraction'
      ${require('../db/sql').raw(nameFilter)}
    GROUP BY ${hour}, ${name}
    ORDER BY hour, visits DESC`, { label: 'park.attractionsByHour' });

  return rows.map((r) => ({
    hour: Number(r.hour),
    attraction: r.attraction,
    visits: Number(r.visits),
    avgWaitMinutes: round1(r.avg_wait),
  }));
}

/** Per-area activity, dwell and spend. */
async function areas(engine, { period = 'today' } = {}) {
  const cutoff = d.daysAgo(periodDays(period));

  const movement = await engine.query(sql`
    SELECT area,
           COUNT(*) AS movements,
           COUNT(DISTINCT user_id) AS unique_visitors,
           AVG(duration) AS avg_dwell,
           AVG(wait_time) AS avg_wait
    FROM movements
    WHERE ts >= ${cutoff}
    GROUP BY area`, { label: 'park.areas.movement' });

  // Purchase.location is a venue name, so spend is attributed through the
  // movement that produced it rather than by matching strings against areas.
  const spend = await engine.query(sql`
    SELECT m.area AS area, SUM(p.amount) AS revenue, COUNT(*) AS transactions
    FROM purchases p
    JOIN movements m ON m.visit_id = p.visit_id AND m.ts = p.ts
    WHERE p.ts >= ${cutoff}
    GROUP BY m.area`, { label: 'park.areas.spend' });

  const spendByArea = new Map(spend.map((r) => [r.area, r]));

  return movement
    .map((r) => {
      const s = spendByArea.get(r.area);
      return {
        area: r.area,
        movements: Number(r.movements),
        uniqueVisitors: Number(r.unique_visitors),
        avgDwellMinutes: round1(r.avg_dwell),
        avgWaitMinutes: round1(r.avg_wait),
        revenue: round2(s?.revenue || 0),
        transactions: Number(s?.transactions || 0),
      };
    })
    .sort((a, b) => b.movements - a.movements);
}

/**
 * Period-over-period comparison.
 * Replaces calculateTrends(), which compared in-memory counters.
 */
async function trends(engine, { period = 'week' } = {}) {
  const days = periodDays(period);
  const now = new Date();
  const currentStart = d.daysAgo(days, now);
  const priorStart = d.daysAgo(days * 2, now);
  // visits is filtered by date, purchases and movements by timestamp.
  const currentDay = currentStart.toISOString().slice(0, 10);
  const priorDay = priorStart.toISOString().slice(0, 10);

  const row = await engine.one(sql`
    SELECT
      (SELECT COALESCE(SUM(amount),0) FROM purchases WHERE ts >= ${currentStart}) AS cur_revenue,
      (SELECT COALESCE(SUM(amount),0) FROM purchases WHERE ts >= ${priorStart} AND ts < ${currentStart}) AS prev_revenue,
      (SELECT COUNT(*) FROM visits WHERE visit_date >= ${currentDay}) AS cur_visits,
      (SELECT COUNT(*) FROM visits WHERE visit_date >= ${priorDay} AND visit_date < ${currentDay}) AS prev_visits,
      (SELECT COUNT(*) FROM movements WHERE ts >= ${currentStart}) AS cur_movements,
      (SELECT COUNT(*) FROM movements WHERE ts >= ${priorStart} AND ts < ${currentStart}) AS prev_movements`,
  { label: 'park.trends' });

  return {
    period,
    revenue: delta(row?.cur_revenue, row?.prev_revenue),
    visits: delta(row?.cur_visits, row?.prev_visits),
    movements: delta(row?.cur_movements, row?.prev_movements),
  };
}

/**
 * Weather against revenue and attendance.
 *
 * This correlation only became real once the generator tagged
 * weather-triggered merchandise and anchored visits to the day's actual weather.
 */
async function weatherImpact(engine, { period = 'quarter' } = {}) {
  const cutoffDay = d.daysAgo(periodDays(period)).toISOString().slice(0, 10);
  const purchaseDay = d.dayOf('p.ts');

  const rows = await engine.query(sql`
    SELECT w.condition AS condition,
           COUNT(DISTINCT w.weather_date) AS days,
           AVG(w.temperature) AS avg_temp,
           COALESCE(SUM(p.amount), 0) AS revenue,
           COUNT(p.id) AS transactions
    FROM weather_data w
    LEFT JOIN purchases p ON ${purchaseDay} = w.weather_date
    WHERE w.weather_date >= ${cutoffDay}
    GROUP BY w.condition
    ORDER BY revenue DESC`, { label: 'park.weatherImpact' });

  return rows.map((r) => ({
    condition: r.condition,
    days: Number(r.days),
    avgTemperature: round1(r.avg_temp),
    revenue: round2(r.revenue),
    transactions: Number(r.transactions),
    revenuePerDay: Number(r.days) ? round2(Number(r.revenue) / Number(r.days)) : 0,
  }));
}

module.exports = {
  revenue, revenueSeries, visitors, arrivalsByHour, attractions,
  attractionsByHour, areas, trends, weatherImpact,
};
