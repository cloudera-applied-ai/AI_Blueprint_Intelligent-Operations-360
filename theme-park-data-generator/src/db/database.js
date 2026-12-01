'use strict';

/**
 * Postgres data access layer.
 *
 * Replaces the DuckDB DatabaseManager from the original
 * 02_DataGenerator/src/server/database.js, which set a file path and then opened
 * ':memory:' anyway — so nothing it wrote ever survived a restart.
 *
 * Two conventions worth knowing before editing:
 *
 *   1. Columns are snake_case in Postgres; the JS domain objects are camelCase.
 *      Every SELECT aliases explicitly (`user_id AS "userId"`). This layer is the
 *      only place the mapping lives — callers above it never see snake_case.
 *
 *   2. All parameters are bound ($1, $2, ...). The original interpolated
 *      `minutes`, `hours`, `maxAge`, `days` and even table names directly into
 *      SQL strings. Interval arithmetic here uses `INTERVAL '1 minute' * $n`,
 *      which binds cleanly.
 */

const { getPool, closePool } = require('./pool');

/** Columns that hold JSON. Objects are stringified on write; pg parses JSONB on read. */
function j(value) {
  if (value === undefined || value === null) return null;
  return JSON.stringify(value);
}

/**
 * Build a multi-row INSERT with correctly numbered placeholders.
 *
 * The original built these with `values.map(() => '(?, ?, ?)')`, which cannot
 * work against Postgres — placeholders are positional and must be numbered.
 *
 * Returns { text, values } for `($1,$2,$3),($4,$5,$6),...`
 */
function buildBulkInsert(table, columns, rows, { onConflict = '' } = {}) {
  const values = [];
  const tuples = rows.map((row) => {
    const placeholders = columns.map((col) => {
      values.push(row[col]);
      return `$${values.length}`;
    });
    return `(${placeholders.join(', ')})`;
  });

  const text =
    `INSERT INTO ${table} (${columns.join(', ')}) VALUES ${tuples.join(', ')} ${onConflict}`.trim();

  return { text, values };
}

/** Insert rows in chunks so a single statement never exceeds Postgres' parameter limit. */
const MAX_PARAMS_PER_STATEMENT = 30000; // the hard cap is 65535; stay well under

function chunkForParams(rows, columnCount) {
  const perChunk = Math.max(1, Math.floor(MAX_PARAMS_PER_STATEMENT / columnCount));
  const chunks = [];
  for (let i = 0; i < rows.length; i += perChunk) {
    chunks.push(rows.slice(i, i + perChunk));
  }
  return chunks;
}

class DatabaseManager {
  constructor() {
    this.pool = null;
    this.ready = false;
  }

  // -------------------------------------------------------------------------
  // Lifecycle
  // -------------------------------------------------------------------------

  async initialize() {
    this.pool = getPool();
    // Fail fast and loudly rather than the original's silent sync/callback
    // fallback dance, which could leave the manager half-initialised.
    const { rows } = await this.pool.query('SELECT current_database() AS db, version() AS version');
    this.ready = true;
    console.log(`Postgres connected: ${rows[0].db}`);
    return true;
  }

  /**
   * Replaces the original's `!!dbManager.db` feature detection. Callers in the
   * simulator used the raw DuckDB handle's existence as a readiness check; the
   * handle no longer exists.
   */
  isReady() {
    return this.ready && this.pool !== null;
  }

  async close() {
    this.ready = false;
    await closePool();
    this.pool = null;
  }

  // -------------------------------------------------------------------------
  // Primitives
  // -------------------------------------------------------------------------

  async query(text, params = []) {
    if (!this.isReady()) throw new Error('DatabaseManager not initialized');
    return this.pool.query(text, params);
  }

  /** First row or null. */
  async one(text, params = []) {
    const res = await this.query(text, params);
    return res.rows.length ? res.rows[0] : null;
  }

  /** All rows. */
  async many(text, params = []) {
    const res = await this.query(text, params);
    return res.rows;
  }

  /** Rows affected. Replaces DuckDB's `this.changes`. */
  async run(text, params = []) {
    const res = await this.query(text, params);
    return { rowCount: res.rowCount };
  }

  /**
   * Run fn inside a transaction on a dedicated client.
   * The original had no transaction support at all, which is why a partially
   * written visit could leave orphaned movements.
   */
  async tx(fn) {
    if (!this.isReady()) throw new Error('DatabaseManager not initialized');
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      try {
        await client.query('ROLLBACK');
      } catch (rollbackErr) {
        console.error('Warning: Rollback failed:', rollbackErr.message);
      }
      throw err;
    } finally {
      client.release();
    }
  }

  /** Bulk insert helper shared by every insert*Batch method. */
  async bulkInsert(table, columns, rows, opts = {}) {
    if (!rows || rows.length === 0) return 0;
    let inserted = 0;
    for (const chunk of chunkForParams(rows, columns.length)) {
      const { text, values } = buildBulkInsert(table, columns, chunk, opts);
      const res = await this.query(text, values);
      inserted += res.rowCount;
    }
    return inserted;
  }

  // -------------------------------------------------------------------------
  // Users
  // -------------------------------------------------------------------------

  static USER_COLUMNS = [
    'user_id', 'personal_info', 'social_networks', 'visitor_profile',
    'loyalty_data', 'social_posts', 'is_active',
  ];

  static userRow(user) {
    return {
      user_id: user.userId,
      personal_info: j(user.personalInfo),
      social_networks: j(user.socialNetworks),
      visitor_profile: j(user.visitorProfile),
      loyalty_data: j(user.loyaltyData),
      social_posts: j(user.socialPosts),
      is_active: Boolean(user.isActive),
    };
  }

  static USER_SELECT = `
    SELECT user_id         AS "userId",
           personal_info   AS "personalInfo",
           social_networks AS "socialNetworks",
           visitor_profile AS "visitorProfile",
           loyalty_data    AS "loyaltyData",
           social_posts    AS "socialPosts",
           is_active       AS "isActive",
           created_at      AS "createdAt",
           updated_at      AS "updatedAt"
    FROM users`;

  async insertUser(user) {
    const row = DatabaseManager.userRow(user);
    return this.bulkInsert('users', DatabaseManager.USER_COLUMNS, [row], {
      onConflict: `ON CONFLICT (user_id) DO UPDATE SET
         personal_info   = EXCLUDED.personal_info,
         social_networks = EXCLUDED.social_networks,
         visitor_profile = EXCLUDED.visitor_profile,
         loyalty_data    = EXCLUDED.loyalty_data,
         social_posts    = EXCLUDED.social_posts,
         is_active       = EXCLUDED.is_active,
         updated_at      = now()`,
    });
  }

  /** Batch user insert — the backfill path writes 2000 of these. */
  async insertUserBatch(users) {
    const rows = users.map(DatabaseManager.userRow);
    return this.bulkInsert('users', DatabaseManager.USER_COLUMNS, rows, {
      onConflict: `ON CONFLICT (user_id) DO UPDATE SET
         personal_info   = EXCLUDED.personal_info,
         social_networks = EXCLUDED.social_networks,
         visitor_profile = EXCLUDED.visitor_profile,
         loyalty_data    = EXCLUDED.loyalty_data,
         social_posts    = EXCLUDED.social_posts,
         is_active       = EXCLUDED.is_active,
         updated_at      = now()`,
    });
  }

  async getUser(userId) {
    return this.one(`${DatabaseManager.USER_SELECT} WHERE user_id = $1`, [userId]);
  }

  async getActiveUsers() {
    return this.many(`${DatabaseManager.USER_SELECT} WHERE is_active = true`);
  }

  async getUserCount() {
    const row = await this.one('SELECT COUNT(*) AS count FROM users');
    return row ? row.count : 0;
  }

  async setUserActive(userId, isActive) {
    return this.run(
      'UPDATE users SET is_active = $2, updated_at = now() WHERE user_id = $1',
      [userId, isActive],
    );
  }

  /** Paged search. Used by the backfill verifier and the control API. */
  async searchUsers(searchTerm, page = 1, limit = 50) {
    const offset = (page - 1) * limit;
    const term = searchTerm ? `%${searchTerm.toLowerCase()}%` : null;

    // CAST(x AS VARCHAR) in the original is a DuckDB-ism; ::text is the Postgres form.
    const where = term
      ? `WHERE lower(personal_info::text) LIKE $1 OR lower(user_id) LIKE $1`
      : '';
    const params = term ? [term] : [];

    const rows = await this.many(
      `${DatabaseManager.USER_SELECT} ${where}
       ORDER BY user_id
       LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, limit, offset],
    );

    const countRow = await this.one(
      `SELECT COUNT(*) AS count FROM users ${where}`,
      params,
    );

    return { users: rows, total: countRow ? countRow.count : 0, page, limit };
  }

  /**
   * Random inactive users, for admitting new visitors.
   *
   * The original used `USING SAMPLE ? ROWS`, which is DuckDB-only and the single
   * hard SQL incompatibility in the port. TABLESAMPLE is not equivalent here —
   * it samples pages, ignores WHERE selectivity, and cannot guarantee a row count.
   */
  async getRandomInactiveUsers(count) {
    return this.many(
      `SELECT user_id AS "userId"
       FROM users
       WHERE is_active = false
       ORDER BY random()
       LIMIT $1`,
      [count],
    );
  }

  // -------------------------------------------------------------------------
  // Visits
  // -------------------------------------------------------------------------

  async insertVisit(userId, visit) {
    return this.run(
      `INSERT INTO visits
         (visit_id, user_id, visit_date, entry_time, exit_time, duration,
          entry_gate, ticket_type, weather, is_active)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
       ON CONFLICT (visit_id) DO UPDATE SET
         exit_time  = EXCLUDED.exit_time,
         duration   = EXCLUDED.duration,
         is_active  = EXCLUDED.is_active,
         updated_at = now()`,
      [
        visit.visitId, userId, visit.date, visit.entryTime, visit.exitTime ?? null,
        visit.duration ?? null, visit.entryGate ?? null, visit.ticketType ?? null,
        j(visit.weather), visit.isActive !== false,
      ],
    );
  }

  async insertVisitBatch(visits) {
    const rows = visits.map((v) => ({
      visit_id: v.visitId,
      user_id: v.userId,
      visit_date: v.date,
      entry_time: v.entryTime ?? null,
      exit_time: v.exitTime ?? null,
      duration: v.duration ?? null,
      entry_gate: v.entryGate ?? null,
      ticket_type: v.ticketType ?? null,
      weather: j(v.weather),
      is_active: v.isActive !== false,
    }));
    return this.bulkInsert(
      'visits',
      ['visit_id', 'user_id', 'visit_date', 'entry_time', 'exit_time',
        'duration', 'entry_gate', 'ticket_type', 'weather', 'is_active'],
      rows,
      { onConflict: 'ON CONFLICT (visit_id) DO NOTHING' },
    );
  }

  async updateVisit(userId, visit) {
    return this.run(
      `UPDATE visits
          SET exit_time = $3, duration = $4, is_active = false, updated_at = now()
        WHERE visit_id = $1 AND user_id = $2`,
      [visit.visitId, userId, visit.exitTime ?? null, visit.duration ?? null],
    );
  }

  async getActiveVisits(limit = 100) {
    return this.many(
      `SELECT visit_id   AS "visitId",
              user_id    AS "userId",
              visit_date AS "date",
              entry_time AS "entryTime",
              entry_gate AS "entryGate",
              ticket_type AS "ticketType",
              weather
       FROM visits
       WHERE is_active = true
       ORDER BY created_at DESC
       LIMIT $1`,
      [limit],
    );
  }

  // -------------------------------------------------------------------------
  // Event streams: movements, purchases, social posts
  //
  // These are the write-through path. The original buffered them in three
  // CircularBuffers with a global cap of 200, flushed at most once every 60s via
  // a serial await-per-row loop, and marked each record with a mutable
  // `storedInDb` flag. At 800-1500 visitors ticking every 5s a buffer could wrap
  // before the flush ran, silently dropping records that were never persisted.
  // -------------------------------------------------------------------------

  async insertMovementBatch(movements) {
    const rows = movements.map((m) => ({
      id: m.id,
      visit_id: m.visitId,
      user_id: m.userId,
      ts: m.timestamp,
      area: m.area,
      activity: j(m.activity),
      duration: m.duration ?? 0,
      wait_time: m.waitTime ?? 0,
    }));
    return this.bulkInsert(
      'movements',
      ['id', 'visit_id', 'user_id', 'ts', 'area', 'activity', 'duration', 'wait_time'],
      rows,
      { onConflict: 'ON CONFLICT (id) DO NOTHING' },
    );
  }

  async insertPurchaseBatch(purchases) {
    const rows = purchases.map((p) => ({
      id: p.id,
      visit_id: p.visitId,
      user_id: p.userId,
      ts: p.timestamp,
      purchase_type: p.type,
      location: p.location ?? null,
      items: j(p.items),
      amount: p.amount,
      payment_method: p.paymentMethod ?? null,
      weather_related: Boolean(p.weatherRelated),
    }));
    return this.bulkInsert(
      'purchases',
      ['id', 'visit_id', 'user_id', 'ts', 'purchase_type', 'location', 'items',
        'amount', 'payment_method', 'weather_related'],
      rows,
      { onConflict: 'ON CONFLICT (id) DO NOTHING' },
    );
  }

  async insertSocialPostBatch(posts) {
    const rows = posts.map((p) => ({
      id: p.id,
      user_id: p.userId,
      platform: p.platform,
      username: p.username ?? null,
      content: p.content,
      sentiment: p.sentiment ?? null,
      ts: p.timestamp,
      likes: p.likes ?? 0,
      shares: p.shares ?? 0,
      current_area: p.currentArea ?? null,
      weather: p.weather ?? null,
    }));
    return this.bulkInsert(
      'social_posts',
      ['id', 'user_id', 'platform', 'username', 'content', 'sentiment', 'ts',
        'likes', 'shares', 'current_area', 'weather'],
      rows,
      { onConflict: 'ON CONFLICT (id) DO NOTHING' },
    );
  }

  async getRecentMovements(minutes = 10, limit = 100) {
    return this.many(
      `SELECT id, visit_id AS "visitId", user_id AS "userId", ts AS "timestamp",
              area, activity, duration, wait_time AS "waitTime"
       FROM movements
       WHERE ts > now() - (INTERVAL '1 minute' * $1)
       ORDER BY ts DESC
       LIMIT $2`,
      [minutes, limit],
    );
  }

  async getRecentPurchases(minutes = 60, limit = 100) {
    return this.many(
      `SELECT p.id, p.user_id AS "userId", p.ts AS "timestamp", p.purchase_type AS "type",
              p.location, p.items, p.amount, p.payment_method AS "paymentMethod",
              u.personal_info AS "personalInfo"
       FROM purchases p
       JOIN users u ON u.user_id = p.user_id
       WHERE p.ts > now() - (INTERVAL '1 minute' * $1)
       ORDER BY p.ts DESC
       LIMIT $2`,
      [minutes, limit],
    );
  }

  async getRecentSocialPosts(hours = 24, limit = 100) {
    return this.many(
      `SELECT s.id, s.user_id AS "userId", s.platform, s.username, s.content,
              s.sentiment, s.ts AS "timestamp", s.likes, s.shares,
              s.current_area AS "currentArea", s.weather,
              u.personal_info AS "personalInfo"
       FROM social_posts s
       JOIN users u ON u.user_id = s.user_id
       WHERE s.ts > now() - (INTERVAL '1 hour' * $1)
       ORDER BY s.ts DESC
       LIMIT $2`,
      [hours, limit],
    );
  }

  /**
   * Authoritative revenue for today. The simulator previously kept a
   * `revenueToday` counter in memory and snapshotted it every 5 minutes, so a
   * crash either lost or double-counted revenue. Deriving it removes that class
   * of bug entirely.
   *
   * DATE(ts) in the original is not Postgres; ts::date is.
   */
  async getTodayRevenue(asOf = null) {
    // Guest purchases plus agent-driven adjustments. Both are rows, so the total
    // is derived rather than counted and reconciles exactly.
    const row = await this.one(
      `WITH d AS (SELECT COALESCE($1::timestamptz, now())::date AS day)
       SELECT
         (SELECT COALESCE(SUM(amount), 0) FROM purchases, d WHERE ts::date = d.day)           AS purchase_revenue,
         (SELECT COUNT(*)                 FROM purchases, d WHERE ts::date = d.day)           AS transactions,
         (SELECT COALESCE(SUM(amount), 0) FROM revenue_adjustments, d WHERE ts::date = d.day) AS adjustment_revenue`,
      [asOf],
    );
    const purchases = row ? row.purchase_revenue : 0;
    const adjustments = row ? row.adjustment_revenue : 0;
    return {
      revenue: purchases + adjustments,
      purchaseRevenue: purchases,
      adjustmentRevenue: adjustments,
      transactions: row ? row.transactions : 0,
    };
  }

  async insertRevenueAdjustmentBatch(adjustments) {
    const rows = adjustments.map((a) => ({
      id: a.id,
      ts: a.timestamp,
      source: a.source,
      action_type: a.actionType,
      scope_key: a.scopeKey ?? null,
      amount: a.amount,
      dice_roll: a.diceRoll ?? null,
      details: j(a.details),
    }));
    return this.bulkInsert(
      'revenue_adjustments',
      ['id', 'ts', 'source', 'action_type', 'scope_key', 'amount', 'dice_roll', 'details'],
      rows,
      { onConflict: 'ON CONFLICT (id) DO NOTHING' },
    );
  }

  async getSentimentAnalytics(period = 'today') {
    const intervals = { today: '1 day', week: '7 days', month: '30 days' };
    const interval = intervals[period] || intervals.today;
    return this.many(
      `SELECT sentiment, COUNT(*) AS count
       FROM social_posts
       WHERE ts > now() - $1::interval
       GROUP BY sentiment
       ORDER BY count DESC`,
      [interval],
    );
  }

  // -------------------------------------------------------------------------
  // Weather
  // -------------------------------------------------------------------------

  async upsertWeather(weather) {
    return this.run(
      `INSERT INTO weather_data
         (weather_date, condition, temperature, humidity, wind_speed,
          visibility, uv_index, hourly_forecast)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
       ON CONFLICT (weather_date) DO UPDATE SET
         condition       = EXCLUDED.condition,
         temperature     = EXCLUDED.temperature,
         humidity        = EXCLUDED.humidity,
         wind_speed      = EXCLUDED.wind_speed,
         visibility      = EXCLUDED.visibility,
         uv_index        = EXCLUDED.uv_index,
         hourly_forecast = EXCLUDED.hourly_forecast`,
      [
        weather.date, weather.condition, weather.temperature, weather.humidity ?? null,
        weather.windSpeed ?? null, weather.visibility ?? null, weather.uvIndex ?? null,
        j(weather.hourlyForecast),
      ],
    );
  }

  async insertWeatherBatch(records) {
    const rows = records.map((w) => ({
      weather_date: w.date,
      condition: w.condition,
      temperature: w.temperature,
      humidity: w.humidity ?? null,
      wind_speed: w.windSpeed ?? null,
      visibility: w.visibility ?? null,
      uv_index: w.uvIndex ?? null,
      hourly_forecast: j(w.hourlyForecast),
    }));
    return this.bulkInsert(
      'weather_data',
      ['weather_date', 'condition', 'temperature', 'humidity', 'wind_speed',
        'visibility', 'uv_index', 'hourly_forecast'],
      rows,
      { onConflict: 'ON CONFLICT (weather_date) DO NOTHING' },
    );
  }

  async getCurrentWeather() {
    return this.one(
      `SELECT weather_date AS "date", condition, temperature, humidity,
              wind_speed AS "windSpeed", visibility, uv_index AS "uvIndex",
              hourly_forecast AS "hourlyForecast"
       FROM weather_data
       WHERE weather_date <= CURRENT_DATE
       ORDER BY weather_date DESC
       LIMIT 1`,
    );
  }

  // -------------------------------------------------------------------------
  // Active visitor positions
  //
  // New. The original mutated user.currentVisit in place inside tick() and only
  // touched the database on entry and exit, so every intermediate position
  // existed solely in RAM — a restart teleported every guest.
  // -------------------------------------------------------------------------

  async upsertActiveVisitorPositions(positions) {
    const rows = positions.map((p) => ({
      user_id: p.userId,
      visit_id: p.visitId,
      current_area: p.currentArea,
      current_activity: j(p.currentActivity),
      entered_area_at: p.enteredAreaAt,
      next_movement_at: p.nextMovementAt ?? null,
      visit_started_at: p.visitStartedAt,
      planned_exit_at: p.plannedExitAt ?? null,
    }));
    return this.bulkInsert(
      'active_visitor_positions',
      ['user_id', 'visit_id', 'current_area', 'current_activity', 'entered_area_at',
        'next_movement_at', 'visit_started_at', 'planned_exit_at'],
      rows,
      {
        onConflict: `ON CONFLICT (user_id) DO UPDATE SET
           visit_id         = EXCLUDED.visit_id,
           current_area     = EXCLUDED.current_area,
           current_activity = EXCLUDED.current_activity,
           entered_area_at  = EXCLUDED.entered_area_at,
           next_movement_at = EXCLUDED.next_movement_at,
           planned_exit_at  = EXCLUDED.planned_exit_at,
           updated_at       = now()`,
      },
    );
  }

  async getActiveVisitorPositions(limit = 5000) {
    return this.many(
      `SELECT user_id AS "userId", visit_id AS "visitId", current_area AS "currentArea",
              current_activity AS "currentActivity", entered_area_at AS "enteredAreaAt",
              next_movement_at AS "nextMovementAt", visit_started_at AS "visitStartedAt",
              planned_exit_at AS "plannedExitAt"
       FROM active_visitor_positions
       LIMIT $1`,
      [limit],
    );
  }

  /**
   * Visitors whose next move is due, as of `asOf` (defaults to the DB clock).
   * The simulator always passes its own clock so a pinned reference time works.
   */
  async getDueVisitorPositions(limit = 2000, asOf = null) {
    return this.many(
      `SELECT user_id AS "userId", visit_id AS "visitId", current_area AS "currentArea",
              current_activity AS "currentActivity", entered_area_at AS "enteredAreaAt",
              next_movement_at AS "nextMovementAt", visit_started_at AS "visitStartedAt",
              planned_exit_at AS "plannedExitAt"
       FROM active_visitor_positions
       WHERE next_movement_at IS NULL OR next_movement_at <= COALESCE($2::timestamptz, now())
       ORDER BY next_movement_at NULLS FIRST
       LIMIT $1`,
      [limit, asOf],
    );
  }

  async getActiveVisitorCount() {
    const row = await this.one('SELECT COUNT(*) AS count FROM active_visitor_positions');
    return row ? row.count : 0;
  }

  async getAreaPopulation() {
    return this.many(
      `SELECT current_area AS "area", COUNT(*) AS count
       FROM active_visitor_positions
       GROUP BY current_area`,
    );
  }

  async removeActiveVisitors(userIds) {
    if (!userIds || userIds.length === 0) return 0;
    const res = await this.run(
      'DELETE FROM active_visitor_positions WHERE user_id = ANY($1::text[])',
      [userIds],
    );
    return res.rowCount;
  }

  // -------------------------------------------------------------------------
  // Operational state — the agent control channel
  //
  // Replaces the 11 nested Maps on parkState. JSON.stringify(new Map()) is '{}',
  // so in the original every one of waitTimes, staffAllocations, processingSpeed,
  // activePromotions, energyOptimizations, maintenanceSchedule, securityAlerts,
  // pricingAdjustments, emergencyProcedures and socialMediaBoosts persisted as an
  // empty object, and the 10-branch rehydration block faithfully rebuilt empty Maps.
  // -------------------------------------------------------------------------

  async setOperationalState(controlType, scopeKey, payload, { source = 'simulator', expiresAt = null } = {}) {
    return this.run(
      `INSERT INTO park_operational_state
         (control_type, scope_key, payload, source, expires_at)
       VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (control_type, scope_key) DO UPDATE SET
         payload    = EXCLUDED.payload,
         source     = EXCLUDED.source,
         expires_at = EXCLUDED.expires_at,
         updated_at = now()`,
      [controlType, scopeKey, j(payload), source, expiresAt],
    );
  }

  async setOperationalStateBatch(entries) {
    const rows = entries.map((e) => ({
      control_type: e.controlType,
      scope_key: e.scopeKey,
      payload: j(e.payload),
      source: e.source || 'simulator',
      expires_at: e.expiresAt ?? null,
    }));
    return this.bulkInsert(
      'park_operational_state',
      ['control_type', 'scope_key', 'payload', 'source', 'expires_at'],
      rows,
      {
        onConflict: `ON CONFLICT (control_type, scope_key) DO UPDATE SET
           payload    = EXCLUDED.payload,
           source     = EXCLUDED.source,
           expires_at = EXCLUDED.expires_at,
           updated_at = now()`,
      },
    );
  }

  /**
   * Live (non-expired) operational state as of `asOf`, optionally filtered by
   * control type.
   */
  async getOperationalState(controlType = null, asOf = null) {
    const params = [asOf];
    let where = '';
    if (controlType) {
      params.push(controlType);
      where = `AND control_type = $${params.length}`;
    }
    return this.many(
      `SELECT control_type AS "controlType", scope_key AS "scopeKey", payload,
              source, expires_at AS "expiresAt", updated_at AS "updatedAt"
       FROM park_operational_state
       WHERE (expires_at IS NULL OR expires_at > COALESCE($1::timestamptz, now())) ${where}
       ORDER BY control_type, scope_key`,
      params,
    );
  }

  async deleteExpiredOperationalState(asOf = null) {
    const res = await this.run(
      `DELETE FROM park_operational_state
        WHERE expires_at IS NOT NULL
          AND expires_at <= COALESCE($1::timestamptz, now())`,
      [asOf],
    );
    return res.rowCount;
  }

  // -------------------------------------------------------------------------
  // Park state (scalar snapshot)
  // -------------------------------------------------------------------------

  async saveParkState({ isOpen, totalVisitors, revenueToday, status }) {
    return this.run(
      `INSERT INTO park_state (id, is_open, total_visitors, revenue_today, status, last_update)
       VALUES (1, $1, $2, $3, $4, now())
       ON CONFLICT (id) DO UPDATE SET
         is_open        = EXCLUDED.is_open,
         total_visitors = EXCLUDED.total_visitors,
         revenue_today  = EXCLUDED.revenue_today,
         status         = EXCLUDED.status,
         last_update    = now()`,
      [isOpen !== false, totalVisitors ?? 0, revenueToday ?? 0, j(status || {})],
    );
  }

  async loadParkState() {
    return this.one(
      `SELECT is_open AS "isOpen", total_visitors AS "totalVisitors",
              revenue_today AS "revenueToday", status, last_update AS "lastUpdate"
       FROM park_state WHERE id = 1`,
    );
  }

  // -------------------------------------------------------------------------
  // IoT — all new; the original had no IoT tables at all
  // -------------------------------------------------------------------------

  async upsertIotDevices(devices) {
    const rows = devices.map((d) => ({
      device_id: d.deviceId,
      device_type: d.deviceType,
      zone: d.zone,
      area: d.area ?? null,
      location: d.location ?? null,
      status: d.status || 'online',
      metadata: j(d.metadata),
      last_seen_at: d.lastSeenAt ?? null,
    }));
    return this.bulkInsert(
      'iot_devices',
      ['device_id', 'device_type', 'zone', 'area', 'location', 'status', 'metadata', 'last_seen_at'],
      rows,
      {
        onConflict: `ON CONFLICT (device_id) DO UPDATE SET
           status       = EXCLUDED.status,
           metadata     = EXCLUDED.metadata,
           last_seen_at = EXCLUDED.last_seen_at`,
      },
    );
  }

  async insertIotReadingBatch(readings) {
    const rows = readings.map((r) => ({
      device_id: r.deviceId,
      device_type: r.deviceType,
      zone: r.zone,
      area: r.area ?? null,
      ts: r.timestamp,
      metric: r.metric,
      value: r.value ?? null,
      unit: r.unit ?? null,
      payload: j(r.payload),
    }));
    return this.bulkInsert(
      'iot_readings',
      ['device_id', 'device_type', 'zone', 'area', 'ts', 'metric', 'value', 'unit', 'payload'],
      rows,
    );
  }

  async insertIotAnomalyBatch(anomalies) {
    const rows = anomalies.map((a) => ({
      id: a.id,
      device_id: a.deviceId ?? null,
      area: a.area ?? null,
      ts: a.timestamp,
      anomaly_type: a.anomalyType,
      severity: a.severity,
      metric: a.metric ?? null,
      observed: a.observed ?? null,
      expected: a.expected ?? null,
      sigma: a.sigma ?? null,
      details: j(a.details),
    }));
    return this.bulkInsert(
      'iot_anomalies',
      ['id', 'device_id', 'area', 'ts', 'anomaly_type', 'severity', 'metric',
        'observed', 'expected', 'sigma', 'details'],
      rows,
      { onConflict: 'ON CONFLICT (id) DO NOTHING' },
    );
  }

  async insertCameraAnalyticsBatch(records) {
    const rows = records.map((c) => ({
      id: c.id,
      device_id: c.deviceId,
      zone: c.zone,
      area: c.area ?? null,
      ts: c.timestamp,
      people_count: c.peopleCount ?? null,
      dwell_seconds: c.dwellSeconds ?? null,
      queue_length: c.queueLength ?? null,
      sentiment: c.sentiment ?? null,
      demographics: j(c.demographics),
    }));
    return this.bulkInsert(
      'camera_analytics',
      ['id', 'device_id', 'zone', 'area', 'ts', 'people_count', 'dwell_seconds',
        'queue_length', 'sentiment', 'demographics'],
      rows,
      { onConflict: 'ON CONFLICT (id) DO NOTHING' },
    );
  }

  async insertSecurityEventBatch(events) {
    const rows = events.map((e) => ({
      id: e.id,
      zone: e.zone,
      area: e.area ?? null,
      ts: e.timestamp,
      event_type: e.eventType,
      severity: e.severity,
      description: e.description ?? null,
      details: j(e.details),
    }));
    return this.bulkInsert(
      'security_events',
      ['id', 'zone', 'area', 'ts', 'event_type', 'severity', 'description', 'details'],
      rows,
      { onConflict: 'ON CONFLICT (id) DO NOTHING' },
    );
  }

  /**
   * The maintenance crew: equipment that reached its predicted failure is
   * repaired a day later. Before this nothing ever set resolved_at, so the open
   * queue only grew and "overdue" stayed amber for good. resolved_at is the
   * repair time (predicted failure + 1 day), not the time this ran, so history
   * reads as if the crew had always been working. Takes an explicit asOf.
   */
  async repairFailedEquipment(asOf) {
    const res = await this.run(
      `UPDATE maintenance_alerts
          SET resolved_at = predicted_fail + interval '1 day',
              details = COALESCE(details, '{}'::jsonb) || '{"resolvedBy":"maintenance-crew"}'::jsonb
        WHERE resolved_at IS NULL
          AND predicted_fail IS NOT NULL
          AND predicted_fail + interval '1 day' <= $1::timestamptz`,
      [asOf],
    );
    return res.rowCount;
  }

  /**
   * Resolve open alerts an agent or operator scheduled work for. The target is
   * whatever the action scoped to: an attraction, an area, or a device id.
   */
  async resolveMaintenanceAlerts(target, { at, by }) {
    if (!target || target === '*') return 0;
    const res = await this.run(
      `UPDATE maintenance_alerts
          SET resolved_at = $2::timestamptz,
              details = COALESCE(details, '{}'::jsonb) || jsonb_build_object('resolvedBy', $3::text)
        WHERE resolved_at IS NULL
          AND (attraction = $1 OR area = $1 OR device_id = $1)`,
      [target, at, by],
    );
    return res.rowCount;
  }

  async insertMaintenanceAlertBatch(alerts) {
    const rows = alerts.map((a) => ({
      id: a.id,
      device_id: a.deviceId ?? null,
      attraction: a.attraction ?? null,
      area: a.area ?? null,
      ts: a.timestamp,
      alert_type: a.alertType,
      severity: a.severity,
      predicted_fail: a.predictedFailure ?? null,
      confidence: a.confidence ?? null,
      details: j(a.details),
    }));
    return this.bulkInsert(
      'maintenance_alerts',
      ['id', 'device_id', 'attraction', 'area', 'ts', 'alert_type', 'severity',
        'predicted_fail', 'confidence', 'details'],
      rows,
      { onConflict: 'ON CONFLICT (id) DO NOTHING' },
    );
  }

  // -------------------------------------------------------------------------
  // Cruise — also all new
  // -------------------------------------------------------------------------

  async upsertCruiseShips(ships) {
    const rows = ships.map((s) => ({
      ship_id: s.shipId,
      ship_name: s.shipName,
      cruise_line: s.cruiseLine,
      tonnage: s.tonnage ?? null,
      passengers: s.passengers ?? null,
      length_m: s.length ?? null,
      cabins: s.cabins ?? null,
      crew: s.crew ?? null,
      attributes: j(s.attributes),
    }));
    return this.bulkInsert(
      'cruise_ships',
      ['ship_id', 'ship_name', 'cruise_line', 'tonnage', 'passengers',
        'length_m', 'cabins', 'crew', 'attributes'],
      rows,
      {
        onConflict: `ON CONFLICT (ship_id) DO UPDATE SET
           ship_name  = EXCLUDED.ship_name,
           attributes = EXCLUDED.attributes`,
      },
    );
  }

  async insertCruiseOperationBatch(ops) {
    const rows = ops.map((o) => ({
      id: o.id,
      ship_id: o.shipId,
      ts: o.timestamp,
      status: o.status,
      occupancy_pct: o.occupancyPct ?? null,
      satisfaction: o.satisfaction ?? null,
      revenue: o.revenue ?? null,
      fuel_efficiency: o.fuelEfficiency ?? null,
      details: j(o.details),
    }));
    return this.bulkInsert(
      'cruise_operations',
      ['id', 'ship_id', 'ts', 'status', 'occupancy_pct', 'satisfaction',
        'revenue', 'fuel_efficiency', 'details'],
      rows,
      { onConflict: 'ON CONFLICT (id) DO NOTHING' },
    );
  }

  async insertCruiseMovementBatch(moves) {
    const rows = moves.map((m) => ({
      ship_id: m.shipId,
      ts: m.timestamp,
      latitude: m.latitude ?? null,
      longitude: m.longitude ?? null,
      heading: m.heading ?? null,
      speed_knots: m.speedKnots ?? null,
      destination: m.destination ?? null,
    }));
    return this.bulkInsert(
      'cruise_movements',
      ['ship_id', 'ts', 'latitude', 'longitude', 'heading', 'speed_knots', 'destination'],
      rows,
    );
  }

  async insertCruiseIssueBatch(issues) {
    const rows = issues.map((i) => ({
      id: i.id,
      ship_id: i.shipId,
      ts: i.timestamp,
      issue_type: i.issueType,
      severity: i.severity,
      description: i.description ?? null,
      details: j(i.details),
      resolved_at: i.resolvedAt ?? null,
      resolved_by: i.resolvedBy ?? null,
    }));
    return this.bulkInsert(
      'cruise_issues',
      ['id', 'ship_id', 'ts', 'issue_type', 'severity', 'description',
        'details', 'resolved_at', 'resolved_by'],
      rows,
      { onConflict: 'ON CONFLICT (id) DO NOTHING' },
    );
  }

  async resolveCruiseIssue(issueId, resolvedBy = 'operator') {
    return this.run(
      `UPDATE cruise_issues
          SET resolved_at = now(), resolved_by = $2
        WHERE id = $1 AND resolved_at IS NULL`,
      [issueId, resolvedBy],
    );
  }

  async insertCruisePassengerBatch(passengers) {
    const rows = passengers.map((p) => ({
      id: p.id,
      ship_id: p.shipId,
      user_id: p.userId ?? null,
      embarked_at: p.embarkedAt ?? null,
      disembarked_at: p.disembarkedAt ?? null,
      cabin_class: p.cabinClass ?? null,
      party_size: p.partySize ?? null,
      visited_park: Boolean(p.visitedPark),
      details: j(p.details),
    }));
    return this.bulkInsert(
      'cruise_passengers',
      ['id', 'ship_id', 'user_id', 'embarked_at', 'disembarked_at',
        'cabin_class', 'party_size', 'visited_park', 'details'],
      rows,
      { onConflict: 'ON CONFLICT (id) DO NOTHING' },
    );
  }

  // -------------------------------------------------------------------------
  // Analytics cache, settings, housekeeping
  // -------------------------------------------------------------------------

  async cacheAnalytics(metric, period, data) {
    return this.run(
      `INSERT INTO analytics_cache (metric, period, data, updated_at)
       VALUES ($1,$2,$3, now())
       ON CONFLICT (metric, period) DO UPDATE SET
         data = EXCLUDED.data, updated_at = now()`,
      [metric, period, j(data)],
    );
  }

  /** maxAge in seconds. Bound, not interpolated as in the original. */
  async getCachedAnalytics(metric, period, maxAgeSeconds = 300) {
    return this.one(
      `SELECT data, updated_at AS "updatedAt"
       FROM analytics_cache
       WHERE metric = $1 AND period = $2
         AND updated_at > now() - (INTERVAL '1 second' * $3)`,
      [metric, period, maxAgeSeconds],
    );
  }

  async saveUserSettings(userId, settings) {
    return this.run(
      `INSERT INTO user_settings (user_id, settings, last_updated)
       VALUES ($1,$2, now())
       ON CONFLICT (user_id) DO UPDATE SET
         settings = EXCLUDED.settings, last_updated = now()`,
      [userId, j(settings)],
    );
  }

  async loadUserSettings(userId) {
    const row = await this.one(
      'SELECT settings, version, last_updated AS "lastUpdated" FROM user_settings WHERE user_id = $1',
      [userId],
    );
    return row ? row.settings : null;
  }

  async deleteUserSettings(userId) {
    return this.run('DELETE FROM user_settings WHERE user_id = $1', [userId]);
  }

  /**
   * Retention purge. In the original this never ran at all: the cron body
   * referenced an undeclared `db` variable, so it threw a ReferenceError that the
   * surrounding catch swallowed every night.
   */
  async cleanupOldData(days = 30) {
    const tables = [
      { name: 'movements', column: 'ts' },
      { name: 'purchases', column: 'ts' },
      { name: 'social_posts', column: 'ts' },
      { name: 'iot_readings', column: 'ts' },
      { name: 'camera_analytics', column: 'ts' },
      { name: 'cruise_movements', column: 'ts' },
    ];

    let total = 0;
    const perTable = {};
    for (const { name, column } of tables) {
      // Table and column names are from this fixed allowlist, never user input.
      const res = await this.run(
        `DELETE FROM ${name} WHERE ${column} < now() - (INTERVAL '1 day' * $1)`,
        [days],
      );
      perTable[name] = res.rowCount;
      total += res.rowCount;
    }

    const stale = await this.run(
      "DELETE FROM analytics_cache WHERE updated_at < now() - INTERVAL '1 day'",
    );
    perTable.analytics_cache = stale.rowCount;
    total += stale.rowCount;

    return { total, perTable };
  }

  /** Row counts for every table. Drives scripts/verify-dataset.js. */
  async tableCounts() {
    const rows = await this.many(
      `SELECT c.relname AS table_name, c.reltuples::bigint AS estimate
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public' AND c.relkind = 'r'
       ORDER BY c.relname`,
    );

    // reltuples is only an estimate and is -1 before the first ANALYZE, so take
    // exact counts. The table list is small and this runs on demand, not per tick.
    const counts = {};
    for (const { table_name: name } of rows) {
      const row = await this.one(`SELECT COUNT(*) AS count FROM ${name}`);
      counts[name] = row.count;
    }
    return counts;
  }

  // -------------------------------------------------------------------------
  // Generation run bookkeeping
  // -------------------------------------------------------------------------

  async startGenerationRun({ runId, seed, backfillDays, targetUsers }) {
    return this.run(
      `INSERT INTO generation_runs (run_id, seed, backfill_days, target_users, status)
       VALUES ($1,$2,$3,$4,'running')
       ON CONFLICT (run_id) DO NOTHING`,
      [runId, seed, backfillDays, targetUsers],
    );
  }

  async completeGenerationRun(runId, rowCounts, status = 'completed') {
    return this.run(
      `UPDATE generation_runs
          SET completed_at = now(), row_counts = $2, status = $3
        WHERE run_id = $1`,
      [runId, j(rowCounts), status],
    );
  }

  async getLastGenerationRun() {
    return this.one(
      `SELECT run_id AS "runId", seed, backfill_days AS "backfillDays",
              target_users AS "targetUsers", started_at AS "startedAt",
              completed_at AS "completedAt", row_counts AS "rowCounts", status
       FROM generation_runs
       ORDER BY started_at DESC
       LIMIT 1`,
    );
  }
}

module.exports = { DatabaseManager, buildBulkInsert };
