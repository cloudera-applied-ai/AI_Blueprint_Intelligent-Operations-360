'use strict';

/**
 * Vector search over customer activity.
 *
 * Ported from pinecone-service.js. Four behaviours changed:
 *
 *   * Dimension. The original defaulted to 768 while generating embeddings with
 *     text-embedding-ada-002, which emits 1536, so every upsert against a
 *     correctly-sized index was rejected. One source of truth now, checked in
 *     AiService.embed().
 *
 *   * No pseudo-embeddings. The original had a three-way fallback: real
 *     embeddings, then an "LLM-prompted pseudo-embedding", then a hash-based
 *     generateSimpleEmbeddings() that carries no semantic meaning at all.
 *     A hash-based vector makes similarity search return confident nonsense,
 *     which is worse than returning nothing. Vector search is now either
 *     configured or unavailable.
 *
 *   * The index is no longer wiped on boot. park-simulator.js:212 called
 *     clearIndex() whenever the user count was short, and because the database
 *     was in-memory the count was always zero — so every restart destroyed the
 *     index.
 *
 *   * Content comes from the warehouse, so it reflects stored history rather
 *     than whatever was in memory.
 */

const config = require('../config');

class VectorService {
  constructor({ aiService, queryEngine }) {
    this.ai = aiService;
    this.engine = queryEngine;
    this.client = null;
    this.index = null;
    this.available = false;
    this.stats = { upserts: 0, queries: 0, errors: 0 };
  }

  async initialize() {
    if (!config.pinecone.apiKey) {
      console.warn('Warning: Vector search not configured (PINECONE_API_KEY unset) — /api/vector/* returns 503');
      return false;
    }
    if (!this.ai.isConfigured()) {
      console.warn('Warning: Vector search needs the LLM for embeddings; disabled');
      return false;
    }

    try {
      // ESM-only package, so a dynamic import even in CommonJS.
      const { Pinecone } = await import('@pinecone-database/pinecone');
      this.client = new Pinecone({ apiKey: config.pinecone.apiKey });

      const existing = await this.client.listIndexes();
      const names = (existing.indexes || []).map((i) => i.name);
      if (!names.includes(config.pinecone.indexName)) {
        // Say so loudly rather than carrying on with index === null, which is
        // what the original did — every subsequent search silently returned [].
        console.error(
          `Error: Pinecone index "${config.pinecone.indexName}" does not exist. `
          + `Create it with dimension ${config.pinecone.dimension}, or set PINECONE_INDEX_NAME.`,
        );
        return false;
      }

      this.index = this.client.index(config.pinecone.indexName);
      const described = await this.client.describeIndex(config.pinecone.indexName);
      const actual = described?.dimension;
      if (actual && actual !== config.pinecone.dimension) {
        console.error(
          `Error: Index dimension is ${actual} but PINECONE_DIMENSION is `
          + `${config.pinecone.dimension}. Upserts would be rejected; disabling vector search.`,
        );
        return false;
      }

      this.available = true;
      console.log(`Vector search: ${config.pinecone.indexName} (dim ${config.pinecone.dimension})`);
      return true;
    } catch (err) {
      console.error('Error: Vector search init failed:', err.message);
      return false;
    }
  }

  isAvailable() {
    return this.available;
  }

  requireAvailable() {
    if (!this.available) {
      throw Object.assign(new Error('Vector search is not configured'), {
        code: 'VECTOR_UNAVAILABLE', status: 503,
      });
    }
  }

  /**
   * Index customer activity as searchable documents.
   *
   * One document per customer summarising who they are, where they go and what
   * they say — which is what makes "find customers who complained about queues
   * in Dragon Heights" a meaningful query.
   */
  async indexCustomers({ batchSize = 100, limit: cap = 2000 } = {}) {
    this.requireAvailable();
    const { sql } = require('../db/sql');
    const d = require('../db/dialect');

    const firstName = d.jsonField('u.personal_info', 'firstName');
    const lastName = d.jsonField('u.personal_info', 'lastName');
    const visitorType = d.jsonField('u.visitor_profile', 'type');
    const tier = d.jsonField('u.loyalty_data', 'membershipTier');

    const rows = await this.engine.query(sql`
      SELECT u.user_id AS user_id,
             ${firstName} AS first_name,
             ${lastName} AS last_name,
             ${visitorType} AS visitor_type,
             ${tier} AS loyalty_tier,
             COALESCE(v.visits, 0) AS visits,
             COALESCE(p.lifetime_value, 0) AS lifetime_value
      FROM users u
      LEFT JOIN (
        SELECT user_id, COUNT(*) AS visits FROM visits GROUP BY user_id
      ) v ON v.user_id = u.user_id
      LEFT JOIN (
        SELECT user_id, SUM(amount) AS lifetime_value FROM purchases GROUP BY user_id
      ) p ON p.user_id = u.user_id
      LIMIT ${Math.min(Number(cap) || 2000, 10000)}`, { label: 'vector.indexCustomers', cache: false });

    let indexed = 0;
    for (let i = 0; i < rows.length; i += batchSize) {
      const chunk = rows.slice(i, i + batchSize);

      // Favourite areas and recent posts, per chunk, so the document says
      // something specific rather than just repeating the profile.
      const ids = chunk.map((r) => r.user_id);
      const [areas, posts] = await Promise.all([
        this.engine.query(sql`
          SELECT user_id, area, COUNT(*) AS n FROM movements
          WHERE user_id IN ${ids} GROUP BY user_id, area`,
        { label: 'vector.areas', cache: false }),
        this.engine.query(sql`
          SELECT user_id, sentiment, content FROM social_posts
          WHERE user_id IN ${ids} ORDER BY ts DESC`,
        { label: 'vector.posts', cache: false }),
      ]);

      const areasBy = groupBy(areas, 'user_id');
      const postsBy = groupBy(posts, 'user_id');

      const documents = chunk.map((r) => {
        const topAreas = (areasBy[r.user_id] || [])
          .sort((a, b) => Number(b.n) - Number(a.n)).slice(0, 3).map((a) => a.area);
        const recentPosts = (postsBy[r.user_id] || []).slice(0, 3);
        const text = [
          `${r.first_name || ''} ${r.last_name || ''}`.trim(),
          `${r.visitor_type || 'visitor'}, ${r.loyalty_tier || 'no'} tier`,
          `${r.visits} visits, $${Number(r.lifetime_value).toFixed(2)} lifetime spend`,
          topAreas.length ? `frequents ${topAreas.join(', ')}` : null,
          ...recentPosts.map((p) => `said (${p.sentiment}): ${p.content}`),
        ].filter(Boolean).join('. ');

        return {
          id: r.user_id,
          text,
          metadata: {
            userId: r.user_id,
            visitorType: r.visitor_type || 'unknown',
            loyaltyTier: r.loyalty_tier || 'none',
            visits: Number(r.visits),
            lifetimeValue: Number(r.lifetime_value),
            areas: topAreas,
            // Pinecone metadata must be scalars or string arrays, so the
            // sentiment mix is flattened rather than nested.
            negativePosts: recentPosts.filter((p) => p.sentiment === 'negative').length,
          },
        };
      });

      const vectors = await this.ai.embed(documents.map((doc) => doc.text));
      await this.index.upsert(documents.map((doc, j) => ({
        id: doc.id,
        values: vectors[j],
        metadata: { ...doc.metadata, text: doc.text.slice(0, 1000) },
      })));

      indexed += documents.length;
      this.stats.upserts += documents.length;
      console.log(`Indexed ${indexed}/${rows.length} customers`);
    }

    return { indexed };
  }

  /** Semantic search. */
  async search(query, { topK = 10, filter = null } = {}) {
    this.requireAvailable();
    const [vector] = await this.ai.embed(query);

    this.stats.queries += 1;
    const result = await this.index.query({
      vector,
      topK: Math.min(Number(topK) || 10, 100),
      includeMetadata: true,
      ...(filter ? { filter } : {}),
    });

    return (result.matches || []).map((m) => ({
      userId: m.id,
      score: Number(m.score.toFixed(4)),
      visitorType: m.metadata?.visitorType,
      loyaltyTier: m.metadata?.loyaltyTier,
      visits: m.metadata?.visits,
      lifetimeValue: m.metadata?.lifetimeValue,
      areas: m.metadata?.areas,
      summary: m.metadata?.text,
    }));
  }

  async indexStats() {
    this.requireAvailable();
    const stats = await this.index.describeIndexStats();
    return {
      indexName: config.pinecone.indexName,
      dimension: config.pinecone.dimension,
      vectorCount: stats.totalRecordCount ?? stats.totalVectorCount ?? 0,
    };
  }

  report() {
    return {
      available: this.available,
      indexName: config.pinecone.indexName,
      dimension: config.pinecone.dimension,
      ...this.stats,
    };
  }
}

function groupBy(rows, key) {
  return rows.reduce((acc, r) => {
    (acc[r[key]] = acc[r[key]] || []).push(r);
    return acc;
  }, {});
}

module.exports = { VectorService };
