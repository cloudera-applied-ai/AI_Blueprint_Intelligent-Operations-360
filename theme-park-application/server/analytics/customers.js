'use strict';

/**
 * Customer analytics.
 *
 * Replaces searchVisitors, getVisitorById, calculateDemographics and the ~25
 * module-scope helpers in the original index.js that computed lifetime value,
 * NPS, churn risk and spend tiers by looping over in-memory user objects
 * (index.js:950-1200 and 2676-2800).
 *
 * Two bugs those replaced: `/api/visitors/search` was unreachable because
 * `/api/visitors/:userId` was registered first and Express matched the
 * parameter, and `/api/admin/customers/all` reached past the data layer with a
 * hand-written 23-line join against the raw DuckDB handle.
 */

const { sql, limit, periodDays } = require('../db/sql');
const d = require('../db/dialect');
const { round1, round2, num } = require('./util');

/** Lifetime value, visit counts and recency for every customer, paged. */
async function list(engine, { page = 1, pageSize = 50, sortBy = 'lifetime_value' } = {}) {
  const size = limit(pageSize, 50, 500);
  const offset = (Math.max(1, Number(page) || 1) - 1) * size;

  // Allowlist, because this reaches a request parameter.
  const sortable = {
    lifetime_value: 'lifetime_value',
    visits: 'visit_count',
    last_visit: 'last_visit',
    name: 'first_name',
  };
  const orderColumn = sortable[String(sortBy)] || sortable.lifetime_value;

  const firstName = d.jsonField('u.personal_info', 'firstName');
  const lastName = d.jsonField('u.personal_info', 'lastName');
  const email = d.jsonField('u.personal_info', 'email');
  const tier = d.jsonField('u.loyalty_data', 'membershipTier');
  const visitorType = d.jsonField('u.visitor_profile', 'type');

  // Visits and purchases are aggregated separately before joining.
  //
  // Joining both to users in one query is a fan-out: every purchase row is
  // repeated once per visit, so SUM(amount) comes out multiplied by the visit
  // count. A customer with 49 visits and $1,675 of spend reported $82,077 —
  // and it disagreed with /api/customers/top-spenders, which aggregates
  // purchases alone and was correct.
  const rows = await engine.query(sql`
    SELECT u.user_id AS user_id,
           ${firstName} AS first_name,
           ${lastName} AS last_name,
           ${email} AS email,
           ${tier} AS loyalty_tier,
           ${visitorType} AS visitor_type,
           u.is_active AS is_active,
           COALESCE(v.visit_count, 0) AS visit_count,
           v.last_visit AS last_visit,
           COALESCE(p.lifetime_value, 0) AS lifetime_value
    FROM users u
    LEFT JOIN (
      SELECT user_id, COUNT(*) AS visit_count, MAX(visit_date) AS last_visit
      FROM visits GROUP BY user_id
    ) v ON v.user_id = u.user_id
    LEFT JOIN (
      SELECT user_id, SUM(amount) AS lifetime_value, COUNT(*) AS purchase_count
      FROM purchases GROUP BY user_id
    ) p ON p.user_id = u.user_id
    ORDER BY ${require('../db/sql').raw(orderColumn)} DESC
    LIMIT ${size} OFFSET ${offset}`, { label: 'customers.list' });

  const total = await engine.one(sql`SELECT COUNT(*) AS c FROM users`, { label: 'customers.count' });

  return {
    page: Number(page) || 1,
    pageSize: size,
    total: num(total?.c),
    customers: rows.map(shapeCustomer),
  };
}

/**
 * Search customers.
 *
 * The replacement for the route that was shadowed and never ran. Matches on
 * name, email and user id.
 */
async function search(engine, { q = '', pageSize = 50 } = {}) {
  const term = String(q || '').trim();
  if (!term) return { query: '', customers: [] };

  const size = limit(pageSize, 50, 200);
  const pattern = `%${term}%`;

  const firstName = d.jsonField('u.personal_info', 'firstName');
  const lastName = d.jsonField('u.personal_info', 'lastName');
  const email = d.jsonField('u.personal_info', 'email');
  const tier = d.jsonField('u.loyalty_data', 'membershipTier');
  const visitorType = d.jsonField('u.visitor_profile', 'type');
  const docText = d.asText('u.personal_info');

  const rows = await engine.query(sql`
    SELECT u.user_id AS user_id,
           ${firstName} AS first_name,
           ${lastName} AS last_name,
           ${email} AS email,
           ${tier} AS loyalty_tier,
           ${visitorType} AS visitor_type,
           u.is_active AS is_active,
           COALESCE(v.visit_count, 0) AS visit_count,
           v.last_visit AS last_visit,
           COALESCE(p.lifetime_value, 0) AS lifetime_value
    FROM users u
    LEFT JOIN (
      SELECT user_id, COUNT(*) AS visit_count, MAX(visit_date) AS last_visit
      FROM visits GROUP BY user_id
    ) v ON v.user_id = u.user_id
    LEFT JOIN (
      SELECT user_id, SUM(amount) AS lifetime_value FROM purchases GROUP BY user_id
    ) p ON p.user_id = u.user_id
    WHERE lower(${docText}) LIKE lower(${pattern})
       OR lower(u.user_id) LIKE lower(${pattern})
    ORDER BY lifetime_value DESC
    LIMIT ${size}`, { label: 'customers.search' });

  return { query: term, customers: rows.map(shapeCustomer) };
}

/** One customer with their full history. */
async function detail(engine, userId) {
  const firstName = d.jsonField('u.personal_info', 'firstName');
  const lastName = d.jsonField('u.personal_info', 'lastName');

  const profile = await engine.one(sql`
    SELECT u.user_id AS user_id,
           u.personal_info AS personal_info,
           u.social_networks AS social_networks,
           u.visitor_profile AS visitor_profile,
           u.loyalty_data AS loyalty_data,
           u.is_active AS is_active,
           ${firstName} AS first_name,
           ${lastName} AS last_name
    FROM users u
    WHERE u.user_id = ${userId}`, { label: 'customers.detail.profile' });

  if (!profile) return null;

  const [totals, visits, purchases, posts, areas] = await Promise.all([
    // Separate aggregates, for the same fan-out reason as list().
    engine.one(sql`
      SELECT v.visit_count AS visit_count,
             v.first_visit AS first_visit,
             v.last_visit AS last_visit,
             v.avg_duration AS avg_duration,
             COALESCE(p.lifetime_value, 0) AS lifetime_value,
             COALESCE(p.purchase_count, 0) AS purchase_count
      FROM (
        SELECT COUNT(*) AS visit_count, MIN(visit_date) AS first_visit,
               MAX(visit_date) AS last_visit, AVG(duration) AS avg_duration
        FROM visits WHERE user_id = ${userId}
      ) v
      LEFT JOIN (
        SELECT SUM(amount) AS lifetime_value, COUNT(*) AS purchase_count
        FROM purchases WHERE user_id = ${userId}
      ) p ON TRUE`, { label: 'customers.detail.totals' }),

    engine.query(sql`
      SELECT visit_id, visit_date, entry_time, exit_time, duration, entry_gate, ticket_type
      FROM visits WHERE user_id = ${userId}
      ORDER BY visit_date DESC LIMIT 50`, { label: 'customers.detail.visits' }),

    engine.query(sql`
      SELECT id, ts, purchase_type, location, amount, payment_method, weather_related
      FROM purchases WHERE user_id = ${userId}
      ORDER BY ts DESC LIMIT 50`, { label: 'customers.detail.purchases' }),

    engine.query(sql`
      SELECT id, platform, content, sentiment, ts, likes, shares, current_area
      FROM social_posts WHERE user_id = ${userId}
      ORDER BY ts DESC LIMIT 50`, { label: 'customers.detail.posts' }),

    engine.query(sql`
      SELECT area, COUNT(*) AS visits, AVG(wait_time) AS avg_wait
      FROM movements WHERE user_id = ${userId}
      GROUP BY area ORDER BY visits DESC`, { label: 'customers.detail.areas' }),
  ]);

  const sentimentCounts = posts.reduce((acc, p) => {
    acc[p.sentiment] = (acc[p.sentiment] || 0) + 1;
    return acc;
  }, {});

  return {
    userId: profile.user_id,
    personalInfo: parseJson(profile.personal_info),
    socialNetworks: parseJson(profile.social_networks),
    visitorProfile: parseJson(profile.visitor_profile),
    loyaltyData: parseJson(profile.loyalty_data),
    isActive: profile.is_active === true || profile.is_active === 'true',
    metrics: {
      visitCount: num(totals?.visit_count),
      firstVisit: totals?.first_visit || null,
      lastVisit: totals?.last_visit || null,
      lifetimeValue: round2(totals?.lifetime_value),
      purchaseCount: num(totals?.purchase_count),
      avgVisitMinutes: round1(totals?.avg_duration),
      avgSpendPerVisit: num(totals?.visit_count)
        ? round2(num(totals?.lifetime_value) / num(totals?.visit_count))
        : 0,
      churnRisk: churnRisk(totals),
      npsCategory: npsCategory(sentimentCounts),
    },
    visits,
    purchases: purchases.map((p) => ({ ...p, amount: round2(p.amount) })),
    socialPosts: posts,
    favouriteAreas: areas.map((a) => ({
      area: a.area, visits: num(a.visits), avgWaitMinutes: round1(a.avg_wait),
    })),
  };
}

/** Segment counts by visitor type and loyalty tier. */
async function segments(engine) {
  const visitorType = d.jsonField('visitor_profile', 'type');
  const tier = d.jsonField('loyalty_data', 'membershipTier');

  const [byType, byTier] = await Promise.all([
    engine.query(sql`
      SELECT ${visitorType} AS segment, COUNT(*) AS customers
      FROM users GROUP BY ${visitorType} ORDER BY customers DESC`,
    { label: 'customers.segments.type' }),

    engine.query(sql`
      SELECT ${tier} AS segment, COUNT(*) AS customers
      FROM users GROUP BY ${tier} ORDER BY customers DESC`,
    { label: 'customers.segments.tier' }),
  ]);

  return {
    byVisitorType: byType.map((r) => ({ segment: r.segment, customers: num(r.customers) })),
    byLoyaltyTier: byTier.map((r) => ({ segment: r.segment, customers: num(r.customers) })),
  };
}

/** Spend distribution, for the value-tier chart. */
async function valueTiers(engine) {
  const rows = await engine.query(sql`
    SELECT CASE
             WHEN lifetime_value >= 500 THEN 'platinum'
             WHEN lifetime_value >= 200 THEN 'gold'
             WHEN lifetime_value >= 50  THEN 'silver'
             WHEN lifetime_value > 0    THEN 'bronze'
             ELSE 'no_spend'
           END AS tier,
           COUNT(*) AS customers,
           SUM(lifetime_value) AS revenue,
           AVG(lifetime_value) AS avg_value
    FROM (
      SELECT u.user_id, COALESCE(SUM(p.amount), 0) AS lifetime_value
      FROM users u
      LEFT JOIN purchases p ON p.user_id = u.user_id
      GROUP BY u.user_id
    ) t
    GROUP BY 1
    ORDER BY revenue DESC`, { label: 'customers.valueTiers' });

  return rows.map((r) => ({
    tier: r.tier,
    customers: num(r.customers),
    revenue: round2(r.revenue),
    avgValue: round2(r.avg_value),
  }));
}

/** Top spenders. */
async function topSpenders(engine, { top = 20, period = 'year' } = {}) {
  const cutoff = d.daysAgo(periodDays(period));
  const firstName = d.jsonField('u.personal_info', 'firstName');
  const lastName = d.jsonField('u.personal_info', 'lastName');
  const tier = d.jsonField('u.loyalty_data', 'membershipTier');

  const rows = await engine.query(sql`
    SELECT u.user_id AS user_id,
           ${firstName} AS first_name,
           ${lastName} AS last_name,
           ${tier} AS loyalty_tier,
           SUM(p.amount) AS spend,
           COUNT(p.id) AS transactions
    FROM purchases p
    JOIN users u ON u.user_id = p.user_id
    WHERE p.ts >= ${cutoff}
    GROUP BY u.user_id, ${firstName}, ${lastName}, ${tier}
    ORDER BY spend DESC
    LIMIT ${limit(top, 20, 200)}`, { label: 'customers.topSpenders' });

  return rows.map((r) => ({
    userId: r.user_id,
    name: `${r.first_name || ''} ${r.last_name || ''}`.trim(),
    loyaltyTier: r.loyalty_tier,
    spend: round2(r.spend),
    transactions: num(r.transactions),
  }));
}

// ---------------------------------------------------------------------------
// derived metrics
// ---------------------------------------------------------------------------

function shapeCustomer(r) {
  const visits = num(r.visit_count);
  const ltv = round2(r.lifetime_value);
  return {
    userId: r.user_id,
    firstName: r.first_name,
    lastName: r.last_name,
    email: r.email,
    loyaltyTier: r.loyalty_tier,
    visitorType: r.visitor_type,
    isActive: r.is_active === true || r.is_active === 'true',
    visitCount: visits,
    lastVisit: r.last_visit || null,
    lifetimeValue: ltv,
    avgSpendPerVisit: visits ? round2(ltv / visits) : 0,
  };
}

/**
 * Churn risk from recency and frequency.
 * Simple and explainable on purpose — the original's version was an undocumented
 * expression buried in a route handler.
 */
function churnRisk(totals) {
  const visits = num(totals?.visit_count);
  const last = totals?.last_visit ? new Date(totals.last_visit) : null;
  if (!last || visits === 0) return { score: 1, band: 'unknown' };

  const daysSince = Math.floor((Date.now() - last.getTime()) / 86_400_000);
  // Recency dominates; frequency softens it.
  const recencyRisk = Math.min(1, daysSince / 365);
  const frequencyRelief = Math.min(0.5, visits / 24);
  const score = Math.max(0, Math.min(1, recencyRisk - frequencyRelief));

  return {
    score: round2(score),
    band: score > 0.66 ? 'high' : score > 0.33 ? 'medium' : 'low',
    daysSinceLastVisit: daysSince,
  };
}

/** NPS-style category from the customer's own post sentiment. */
function npsCategory(sentimentCounts) {
  const pos = sentimentCounts.positive || 0;
  const neg = sentimentCounts.negative || 0;
  const total = pos + neg + (sentimentCounts.neutral || 0);
  if (total === 0) return 'unrated';
  if (neg > pos) return 'detractor';
  if (pos > neg * 2) return 'promoter';
  return 'passive';
}

/** Both engines may hand back JSON as a string or an object. */
function parseJson(v) {
  if (v == null) return null;
  if (typeof v === 'object') return v;
  try { return JSON.parse(v); } catch { return null; }
}

module.exports = { list, search, detail, segments, valueTiers, topSpenders };
