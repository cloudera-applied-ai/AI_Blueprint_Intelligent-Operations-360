'use strict';

/**
 * Social analytics.
 *
 * Replaces getSentimentAnalytics, getNegativeSocialMediaPosts,
 * getBalancedSocialMediaPosts and calculateEngagement, which filtered a
 * 200-entry in-memory ring buffer — so "negative posts this month" could only
 * ever return whatever was still in the buffer.
 *
 * Note on the generator side: posts are now anchored to real visits and tagged
 * with the area the visitor actually occupied, and sentiment responds to queue
 * length, lockdowns and weather. Before, sentiment was a flat random roll, so
 * none of these breakdowns correlated with anything happening in the park.
 */

const { sql, limit, periodDays } = require('../db/sql');
const d = require('../db/dialect');
const { round1, round2, asDay } = require('./util');

/** Sentiment counts and share for a period. */
async function sentiment(engine, { period = 'today' } = {}) {
  const cutoff = d.daysAgo(periodDays(period));

  const rows = await engine.query(sql`
    SELECT sentiment,
           COUNT(*) AS posts,
           SUM(likes) AS likes,
           SUM(shares) AS shares,
           AVG(likes) AS avg_likes
    FROM social_posts
    WHERE ts >= ${cutoff}
    GROUP BY sentiment
    ORDER BY posts DESC`, { label: 'social.sentiment' });

  const total = rows.reduce((s, r) => s + Number(r.posts), 0);

  return {
    period,
    totalPosts: total,
    breakdown: rows.map((r) => ({
      sentiment: r.sentiment,
      posts: Number(r.posts),
      sharePercent: total ? round1((Number(r.posts) / total) * 100) : 0,
      likes: Number(r.likes || 0),
      shares: Number(r.shares || 0),
      avgLikes: round1(r.avg_likes),
    })),
    // A single number the dashboard can trend: +1 positive, -1 negative.
    netSentiment: total
      ? round2(rows.reduce((s, r) => {
        const w = r.sentiment === 'positive' ? 1 : r.sentiment === 'negative' ? -1 : 0;
        return s + w * Number(r.posts);
      }, 0) / total)
      : 0,
  };
}

/** Daily sentiment series. */
async function sentimentSeries(engine, { period = 'month' } = {}) {
  const cutoff = d.daysAgo(periodDays(period));
  const day = d.dayOf('ts');

  const rows = await engine.query(sql`
    SELECT ${day} AS day, sentiment, COUNT(*) AS posts
    FROM social_posts
    WHERE ts >= ${cutoff}
    GROUP BY ${day}, sentiment
    ORDER BY day`, { label: 'social.sentimentSeries' });

  // Pivot to one row per day so the chart can stack.
  const byDay = new Map();
  for (const r of rows) {
    const key = asDay(r.day);
    if (!byDay.has(key)) byDay.set(key, { day: key, positive: 0, neutral: 0, negative: 0 });
    byDay.get(key)[r.sentiment] = Number(r.posts);
  }
  return [...byDay.values()];
}

/** Sentiment per area — which parts of the park people complain about. */
async function sentimentByArea(engine, { period = 'week' } = {}) {
  const cutoff = d.daysAgo(periodDays(period));

  const rows = await engine.query(sql`
    SELECT current_area AS area,
           COUNT(*) AS posts,
           SUM(CASE WHEN sentiment = 'negative' THEN 1 ELSE 0 END) AS negative,
           SUM(CASE WHEN sentiment = 'positive' THEN 1 ELSE 0 END) AS positive,
           AVG(likes) AS avg_likes
    FROM social_posts
    WHERE ts >= ${cutoff} AND current_area IS NOT NULL
    GROUP BY current_area
    ORDER BY negative DESC`, { label: 'social.sentimentByArea' });

  return rows.map((r) => {
    const posts = Number(r.posts);
    return {
      area: r.area,
      posts,
      negative: Number(r.negative),
      positive: Number(r.positive),
      negativeRate: posts ? round1((Number(r.negative) / posts) * 100) : 0,
      avgLikes: round1(r.avg_likes),
    };
  });
}

/**
 * Negative posts with the customer behind them.
 *
 * This is what the original's `/api/ai/chat` keyword fast-path tried to answer,
 * and it threw a ReferenceError every time: the handler computed
 * `balancedPosts` but the response templates referenced an undeclared
 * `negativePosts`, so the route always returned a 500.
 */
async function negativePosts(engine, { period = 'week', top = 20 } = {}) {
  const cutoff = d.daysAgo(periodDays(period));
  const firstName = d.jsonField('u.personal_info', 'firstName');
  const lastName = d.jsonField('u.personal_info', 'lastName');
  const email = d.jsonField('u.personal_info', 'email');
  const tier = d.jsonField('u.loyalty_data', 'membershipTier');
  const visitorType = d.jsonField('u.visitor_profile', 'type');

  const rows = await engine.query(sql`
    SELECT s.id AS id,
           s.user_id AS user_id,
           s.platform AS platform,
           s.content AS content,
           s.ts AS ts,
           s.likes AS likes,
           s.shares AS shares,
           s.current_area AS area,
           s.weather AS weather,
           ${firstName} AS first_name,
           ${lastName} AS last_name,
           ${email} AS email,
           ${tier} AS loyalty_tier,
           ${visitorType} AS visitor_type
    FROM social_posts s
    JOIN users u ON u.user_id = s.user_id
    WHERE s.ts >= ${cutoff} AND s.sentiment = 'negative'
    ORDER BY s.likes DESC, s.ts DESC
    LIMIT ${limit(top, 20, 200)}`, { label: 'social.negativePosts' });

  return rows.map((r) => ({
    id: r.id,
    userId: r.user_id,
    customer: {
      firstName: r.first_name,
      lastName: r.last_name,
      email: r.email,
      loyaltyTier: r.loyalty_tier,
      visitorType: r.visitor_type,
    },
    platform: r.platform,
    content: r.content,
    timestamp: r.ts,
    likes: Number(r.likes || 0),
    shares: Number(r.shares || 0),
    area: r.area,
    weather: r.weather,
  }));
}

/** A sentiment-balanced sample, for giving an LLM a fair view. */
async function balancedPosts(engine, { period = 'week', perSentiment = 7 } = {}) {
  const cutoff = d.daysAgo(periodDays(period));
  const n = limit(perSentiment, 7, 50);
  const out = [];

  // Three small queries rather than one window function: clearer, and the
  // per-sentiment limit is exactly what the caller asked for.
  for (const s of ['positive', 'neutral', 'negative']) {
    const rows = await engine.query(sql`
      SELECT id, user_id, platform, content, sentiment, ts, likes, shares, current_area AS area
      FROM social_posts
      WHERE ts >= ${cutoff} AND sentiment = ${s}
      ORDER BY likes DESC, ts DESC
      LIMIT ${n}`, { label: `social.balanced.${s}` });

    out.push(...rows.map((r) => ({
      id: r.id,
      userId: r.user_id,
      platform: r.platform,
      content: r.content,
      sentiment: r.sentiment,
      timestamp: r.ts,
      likes: Number(r.likes || 0),
      shares: Number(r.shares || 0),
      area: r.area,
    })));
  }

  return out;
}

/** Engagement by platform. */
async function engagement(engine, { period = 'month' } = {}) {
  const cutoff = d.daysAgo(periodDays(period));

  const rows = await engine.query(sql`
    SELECT platform,
           COUNT(*) AS posts,
           SUM(likes) AS likes,
           SUM(shares) AS shares,
           AVG(likes) AS avg_likes,
           MAX(likes) AS top_likes
    FROM social_posts
    WHERE ts >= ${cutoff}
    GROUP BY platform
    ORDER BY likes DESC`, { label: 'social.engagement' });

  return rows.map((r) => ({
    platform: r.platform,
    posts: Number(r.posts),
    likes: Number(r.likes || 0),
    shares: Number(r.shares || 0),
    avgLikes: round1(r.avg_likes),
    topLikes: Number(r.top_likes || 0),
    engagementRate: Number(r.posts)
      ? round2((Number(r.likes) + Number(r.shares)) / Number(r.posts))
      : 0,
  }));
}

module.exports = {
  sentiment, sentimentSeries, sentimentByArea, negativePosts, balancedPosts, engagement,
};
