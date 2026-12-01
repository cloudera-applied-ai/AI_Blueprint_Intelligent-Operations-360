'use strict';

/**
 * Park simulator.
 *
 * Rewritten from the original park-simulator.js (2,671 lines). What changed and why:
 *
 *   * No in-memory visitor state. The original held `this.users` (2,000 user
 *     objects) and `this.activeVisitors` as Maps, and mutated
 *     `user.currentVisit.currentArea` in place every tick. Positions reached the
 *     database only on entry and exit, so a restart teleported every guest — and
 *     since the DuckDB handle was ':memory:', nothing survived at all.
 *     Live positions now live in active_visitor_positions.
 *
 *   * No CircularBuffers. The original buffered movements, purchases and posts in
 *     three ring buffers with a *global* cap of 200 and flushed at most once per
 *     60s via a serial await-per-row loop. With 800-1500 visitors ticking every
 *     5s a buffer could wrap before the flush, silently dropping records whose
 *     `storedInDb` flag was still false. Writes are now batched per tick.
 *
 *   * No operational Maps. The eleven nested Maps on parkState all serialised to
 *     `{}`. They are now rows in park_operational_state, which doubles as the
 *     control channel for the agent system in the Application service.
 *
 *   * No revenue counter. `revenueToday` was incremented in memory and
 *     snapshotted every five minutes, so a crash lost or double-counted it.
 *     Revenue is derived from purchases + revenue_adjustments.
 *
 *   * Analytics methods are gone. The ~20 getters that computed revenue,
 *     sentiment, attraction and trend analytics over in-memory state belong to
 *     the Application service, reimplemented as SQL against Impala.
 */

const { addMinutes, differenceInMinutes } = require('date-fns');

const rng = require('../lib/random');
const { faker } = rng;
const clock = require('../lib/clock');
const { ENTRANCE_AREA, DESTINATION_AREAS } = require('../domain/constants');
const { resolveAction, effectivenessLabel } = require('./agent-actions');

const { PAYMENT_METHODS, totalOf, merchandiseLines, foodLines } = require('../domain/purchases');

class ParkSimulator {
  constructor({ dataGenerator, dbManager, config }) {
    this.dataGenerator = dataGenerator;
    this.db = dbManager;
    this.config = config;

    this.currentWeather = null;
    this.shuttingDown = false;
    this.running = false;

    // Operational state is refreshed from the database each tick. It is small
    // (one row per active control) and is the only cross-process channel, so it
    // must not be cached longer than a tick or agent actions appear to do nothing.
    this.operationalState = new Map();

    this.stats = { ticks: 0, movements: 0, purchases: 0, posts: 0, admitted: 0, departed: 0 };
  }

  // -------------------------------------------------------------------------
  // Lifecycle
  // -------------------------------------------------------------------------

  async initialize() {
    const existingUsers = await this.db.getUserCount();
    console.log(`Simulator initialising — ${existingUsers} users in database`);

    // The original unconditionally regenerated users and called
    // pineconeService.clearIndex() whenever the count was short. Because the DB
    // was in-memory the count was always 0, so that destructive branch ran on
    // every single boot. Seeding is now the backfill script's job
    // (scripts/backfill.js); the simulator only ever reads.
    if (existingUsers === 0) {
      console.warn('Warning: No users found. Run `npm run generate` to build the dataset.');
    }

    await this.refreshOperationalState();

    const weather = await this.db.getCurrentWeather();
    if (weather) {
      this.currentWeather = weather;
      console.log(`Restored weather: ${weather.condition}, ${weather.temperature}°F`);
    } else {
      await this.updateWeather();
    }

    const active = await this.db.getActiveVisitorCount();
    console.log(`${active} visitors already in the park (restored from database)`);

    // Restore whether the simulation was running. park_state.is_open records it,
    // so an operator who stopped the simulation does not find it silently
    // resumed by the next restart. A database with no park_state row at all
    // (a fresh backfill) defaults to running.
    const saved = await this.db.loadParkState();
    this.running = saved ? saved.isOpen : true;
    console.log(`Simulation ${this.running ? 'running' : 'paused'} (restored)`);

    return { users: existingUsers, activeVisitors: active, running: this.running };
  }

  async start() {
    this.running = true;
    await this.saveParkState();
  }

  async stop() {
    this.running = false;
    await this.saveParkState();
  }

  async shutdown() {
    // shuttingDown alone stops ticks and admissions. The snapshot must record
    // whether the simulation was *running*, not that it is shutting down:
    // clearing `running` first persisted is_open=false on every graceful stop,
    // so each restart (a redeploy, a container restart) came back paused.
    this.shuttingDown = true;
    await this.saveParkState();
    this.running = false;
    console.log('Simulator stopped');
  }

  // -------------------------------------------------------------------------
  // Operational state
  // -------------------------------------------------------------------------

  async refreshOperationalState() {
    // Pass the simulation clock so a pinned reference time (reproducible
    // backfills, tests) does not make every control look expired.
    const rows = await this.db.getOperationalState(null, clock.now());
    this.operationalState = new Map(
      rows.map((r) => [`${r.controlType}:${r.scopeKey}`, r]),
    );
    return this.operationalState;
  }

  getControl(controlType, scopeKey) {
    return (
      this.operationalState.get(`${controlType}:${scopeKey}`) ||
      this.operationalState.get(`${controlType}:*`) ||
      null
    );
  }

  /** Processing-speed multiplier for an area or attraction, default 1. */
  getProcessingSpeed(scopeKey) {
    const c = this.getControl('processingSpeed', scopeKey);
    if (!c) return 1;
    if (typeof c.payload.multiplier === 'number') return c.payload.multiplier;
    if (typeof c.payload.waitReduction === 'number') return 1 / Math.max(0.1, 1 - c.payload.waitReduction);
    return 1;
  }

  isAreaLocked(area) {
    const c = this.getControl('areaLockdown', area);
    return Boolean(c && (c.payload.locked || c.payload.evacuating));
  }

  /** Destinations a visitor may move to, honouring lockdowns. */
  openDestinations() {
    const open = DESTINATION_AREAS.filter((a) => !this.isAreaLocked(a));
    // If everything is locked down, the gates remain reachable so visitors can leave.
    return open.length ? open : [ENTRANCE_AREA];
  }

  // -------------------------------------------------------------------------
  // The tick
  // -------------------------------------------------------------------------

  /**
   * One simulation step. Reads visitors whose next move is due, generates their
   * movement and any purchase, and writes everything in batches.
   */
  async tick() {
    if (!this.running || this.shuttingDown || !this.db.isReady()) {
      return { skipped: true };
    }

    const now = clock.now();
    await this.refreshOperationalState();

    const due = await this.db.getDueVisitorPositions(this.config.simulation.maxActiveVisitors, now);
    if (due.length === 0) {
      this.stats.ticks += 1;
      return { movements: [], purchases: [], departed: [], activeVisitors: 0 };
    }

    const movements = [];
    const purchases = [];
    const positionUpdates = [];
    const departedUserIds = [];
    const closedVisits = [];

    for (const pos of due) {
      // Departure first: a visitor past their planned exit leaves rather than moving.
      if (this.shouldVisitorLeave(pos, now, due.length)) {
        departedUserIds.push(pos.userId);
        closedVisits.push({
          visitId: pos.visitId,
          userId: pos.userId,
          exitTime: now.toISOString(),
          duration: differenceInMinutes(now, new Date(pos.visitStartedAt)),
        });
        continue;
      }

      const movement = this.generateMovement(pos, now);
      if (!movement) continue;
      movements.push(movement);

      const purchase = this.maybeGeneratePurchase(pos, movement, now);
      if (purchase) purchases.push(purchase);

      // Dwell is the queue plus the activity plus a short walk — the same
      // formula the history generator uses, so live and historical timelines
      // are paced identically. Only the queue is shortened by the
      // processing-speed control, since extra staff move the line along but do
      // not make the ride shorter.
      const speed = this.getProcessingSpeed(movement.area);
      const queueMinutes = (movement.waitTime ?? 0) / Math.max(0.1, speed);
      const dwellMinutes = Math.max(2, queueMinutes + (movement.duration ?? 0) + rng.float(1, 3));

      positionUpdates.push({
        userId: pos.userId,
        visitId: pos.visitId,
        currentArea: movement.area,
        currentActivity: movement.activity,
        enteredAreaAt: movement.area === pos.currentArea ? pos.enteredAreaAt : now,
        nextMovementAt: addMinutes(now, dwellMinutes),
        visitStartedAt: pos.visitStartedAt,
        plannedExitAt: pos.plannedExitAt,
      });
    }

    // Writes are batched and ordered so foreign keys always resolve.
    if (movements.length) {
      this.stats.movements += await this.db.insertMovementBatch(movements);
    }
    if (purchases.length) {
      this.stats.purchases += await this.db.insertPurchaseBatch(purchases);
    }
    if (positionUpdates.length) {
      await this.db.upsertActiveVisitorPositions(positionUpdates);
    }
    for (const visit of closedVisits) {
      await this.db.updateVisit(visit.userId, visit);
      await this.db.setUserActive(visit.userId, false);
    }
    if (departedUserIds.length) {
      await this.db.removeActiveVisitors(departedUserIds);
      this.stats.departed += departedUserIds.length;
    }

    this.stats.ticks += 1;

    return {
      movements,
      purchases,
      departed: departedUserIds,
      activeVisitors: await this.db.getActiveVisitorCount(),
    };
  }

  /**
   * Generate the next movement for a visitor at a position.
   *
   * generateSingleMovement ignores its `user` argument entirely (verified), which
   * is why a tick needs no user rows at all — a meaningful saving over the
   * original, which kept all 2,000 user objects resident.
   */
  generateMovement(pos, now) {
    const movement = this.dataGenerator.generateSingleMovement(
      null,
      pos.currentArea,
      this.currentWeather,
      now,
    );
    if (!movement) return null;

    // Respect lockdowns: a visitor never walks into a closed area.
    let area = movement.area;
    if (area !== pos.currentArea && this.isAreaLocked(area)) {
      area = rng.pick(this.openDestinations());
    }

    return {
      id: `MOV_${now.getTime()}_${faker.string.alphanumeric(8)}`,
      visitId: pos.visitId,
      userId: pos.userId,
      timestamp: now,
      area,
      activity: movement.activity,
      duration: movement.duration ?? 0,
      waitTime: Math.round((movement.waitTime ?? 0) / Math.max(0.1, this.getProcessingSpeed(area))),
    };
  }

  maybeGeneratePurchase(pos, movement, now) {
    const type = movement.activity?.type;
    const isRestaurant = type === 'restaurant';
    const isShop = type === 'shop' && rng.chance(0.4);
    if (!isRestaurant && !isShop) return null;

    if (isRestaurant) {
      const lines = foodLines(movement.activity.spending ?? rng.float(8, 45));
      return {
        id: `PUR_${now.getTime()}_${faker.string.alphanumeric(8)}`,
        visitId: pos.visitId,
        userId: pos.userId,
        timestamp: now,
        type: 'food',
        location: movement.activity.name,
        items: lines,
        amount: totalOf(lines),
        paymentMethod: rng.pick(PAYMENT_METHODS),
        weatherRelated: false,
      };
    }

    const { picked, lines } = merchandiseLines();
    // Weather-triggered merchandise is tagged so the weather/revenue correlation
    // the Application charts is actually present in the data.
    const weatherRelated = picked.some(
      (i) => i.weatherTrigger && this.weatherMatchesTrigger(i.weatherTrigger),
    );

    return {
      id: `PUR_${now.getTime()}_${faker.string.alphanumeric(8)}`,
      visitId: pos.visitId,
      userId: pos.userId,
      timestamp: now,
      type: 'merchandise',
      location: movement.activity.name,
      items: lines,
      amount: totalOf(lines),
      paymentMethod: rng.pick(PAYMENT_METHODS),
      weatherRelated,
    };
  }

  weatherMatchesTrigger(trigger) {
    if (!this.currentWeather) return false;
    const condition = String(this.currentWeather.condition || '').toLowerCase();
    const temp = this.currentWeather.temperature ?? 70;
    if (trigger === 'rain') return condition.includes('rain') || condition.includes('storm');
    if (trigger === 'hot') return temp >= 85;
    if (trigger === 'cold') return temp <= 45;
    return false;
  }

  /**
   * Departure decision. Preserves the original's floor behaviour: when the park
   * is nearly empty nobody leaves before four hours, so the simulation doesn't
   * drain itself.
   */
  shouldVisitorLeave(pos, now, currentVisitorCount) {
    const minVisitors = 200;
    const timeInPark = differenceInMinutes(now, new Date(pos.visitStartedAt));

    if (currentVisitorCount <= minVisitors) return timeInPark > 240;
    if (pos.plannedExitAt) return now >= new Date(pos.plannedExitAt);
    return timeInPark > 300;
  }

  // -------------------------------------------------------------------------
  // Visitor admission
  // -------------------------------------------------------------------------

  /** Admit up to `count` inactive users into the park. */
  async admitVisitors(count = 1) {
    if (this.shuttingDown || !this.db.isReady()) return [];

    const active = await this.db.getActiveVisitorCount();
    const room = this.config.simulation.maxActiveVisitors - active;
    const toAdmit = Math.max(0, Math.min(count, room));
    if (toAdmit === 0) return [];

    const candidates = await this.db.getRandomInactiveUsers(toAdmit);
    if (candidates.length === 0) return [];

    const now = clock.now();
    const visits = [];
    const positions = [];

    for (const { userId } of candidates) {
      const visitId = faker.string.uuid();
      const plannedMinutes = rng.int(180, 540); // 3-9 hours
      visits.push({
        visitId,
        userId,
        date: now.toISOString().slice(0, 10),
        entryTime: now.toISOString(),
        entryGate: rng.pick(['North Gate', 'South Gate', 'Main Gate']),
        ticketType: rng.pick(['single_day', 'multi_day', 'annual_pass', 'vip']),
        weather: this.currentWeather
          ? { condition: this.currentWeather.condition, temperature: this.currentWeather.temperature }
          : null,
        isActive: true,
      });
      positions.push({
        userId,
        visitId,
        currentArea: ENTRANCE_AREA,
        currentActivity: null,
        enteredAreaAt: now,
        // Gate processing: new arrivals move on quickly rather than all at once.
        nextMovementAt: addMinutes(now, rng.float(0.5, 4)),
        visitStartedAt: now,
        plannedExitAt: addMinutes(now, plannedMinutes),
      });
    }

    // Visits before positions — active_visitor_positions has a FK onto visits.
    await this.db.insertVisitBatch(visits);
    await this.db.upsertActiveVisitorPositions(positions);
    for (const { userId } of candidates) {
      await this.db.setUserActive(userId, true);
    }

    this.stats.admitted += candidates.length;
    return candidates.map((c) => c.userId);
  }

  // -------------------------------------------------------------------------
  // Scheduled generators
  // -------------------------------------------------------------------------

  async updateWeather() {
    const now = clock.now();
    const weather = this.dataGenerator.generateWeatherData(now);
    weather.date = now.toISOString().slice(0, 10);
    await this.db.upsertWeather(weather);
    this.currentWeather = weather;
    return weather;
  }

  /** Posts from visitors currently in the park, so currentArea is always real. */
  async generateRealtimeSocialPosts(limit = 20) {
    if (!this.db.isReady()) return [];
    const positions = await this.db.getActiveVisitorPositions(limit * 5);
    if (positions.length === 0) return [];

    const now = clock.now();
    const chosen = rng.pickMany(positions, Math.min(limit, positions.length));
    const posts = chosen
      .filter(() => rng.chance(0.35))
      .map((pos) => {
        const sentiment = this.rollSentiment(pos.currentArea);
        return {
          id: `SOC_${now.getTime()}_${faker.string.alphanumeric(8)}`,
          userId: pos.userId,
          platform: rng.pick(['Instagram', 'Twitter', 'Facebook', 'TikTok']),
          username: null,
          content: this.composePost(sentiment, pos.currentArea),
          sentiment,
          timestamp: now,
          likes: sentiment === 'positive' ? rng.int(5, 150) : rng.int(0, 30),
          shares: sentiment === 'positive' ? rng.int(0, 25) : rng.int(0, 5),
          currentArea: pos.currentArea,
          weather: this.currentWeather ? this.currentWeather.condition : null,
        };
      });

    if (posts.length) {
      this.stats.posts += await this.db.insertSocialPostBatch(posts);
    }
    return posts;
  }

  /**
   * Sentiment reflects conditions rather than being uniform noise: long queues
   * and locked-down areas push it negative, promotions and extra staff push it
   * positive. In the original this was a flat random roll, so sentiment analytics
   * showed no relationship to anything happening in the park.
   */
  rollSentiment(area) {
    let positive = 0.5;
    let negative = 0.2;

    if (this.getControl('promotion', area)) positive += 0.15;
    if (this.getControl('staffAllocation', area)) positive += 0.05;
    const boost = this.getControl('socialMediaBoost', '*');
    if (boost?.payload?.sentimentLift) positive += Math.min(0.2, boost.payload.sentimentLift);
    if (this.isAreaLocked(area)) { negative += 0.3; positive -= 0.2; }
    if (this.currentWeather) {
      const c = String(this.currentWeather.condition || '').toLowerCase();
      if (c.includes('rain') || c.includes('storm')) { negative += 0.15; positive -= 0.1; }
    }

    positive = Math.max(0.05, positive);
    negative = Math.max(0.05, negative);
    const neutral = Math.max(0.05, 1 - positive - negative);
    return rng.weighted([['positive', positive], ['neutral', neutral], ['negative', negative]]);
  }

  composePost(sentiment, area) {
    const templates = {
      positive: [
        `Having an amazing time in ${area}!`,
        `${area} is absolutely stunning today`,
        `Best day ever at the park — ${area} is a must-see!`,
      ],
      neutral: [
        `Spending the afternoon in ${area}.`,
        `Currently at ${area} with the family.`,
        `Lines in ${area} are about what you'd expect.`,
      ],
      negative: [
        `Waiting forever in ${area}, not impressed`,
        `${area} is way too crowded right now.`,
        `Disappointed with our experience in ${area}.`,
      ],
    };
    return rng.pick(templates[sentiment] || templates.neutral);
  }

  // -------------------------------------------------------------------------
  // Agent control plane
  // -------------------------------------------------------------------------

  /**
   * Apply an agent action. Called by the control API, which the Application
   * service's agent system posts to — replacing the original in-process
   * parkSimulator.handleAgentAction() call that cannot survive the split.
   */
  async handleAgentAction(action, { source = 'operator', diceRoll = null } = {}) {
    const now = clock.now();
    // diceRoll is for tests and replay; production leaves it null so the d20 is
    // rolled from the seeded stream.
    const resolved = resolveAction(action, { source, now, diceRoll });

    if (resolved.controlEntries.length) {
      await this.db.setOperationalStateBatch(resolved.controlEntries);
    }

    if (resolved.revenueAmount > 0) {
      await this.db.insertRevenueAdjustmentBatch([{
        id: `REV_${now.getTime()}_${faker.string.alphanumeric(8)}`,
        timestamp: now,
        source,
        actionType: action.type,
        scopeKey: action.area || action.attraction || action.targetArea || null,
        amount: resolved.revenueAmount,
        diceRoll: resolved.diceRoll,
        details: { action, outcome: resolved.label },
      }]);
    }

    for (const effect of resolved.effects) {
      await this.applyEffect(effect, action, resolved);
    }

    // Maintenance work closes the alerts it targets, so an agent that schedules
    // a repair sees the queue shrink. A critical failure (1) fixes nothing.
    if ((action.type === 'scheduleMaintenance' || action.type === 'emergencyMaintenance') && resolved.diceRoll > 1) {
      const target = action.attraction || action.area || action.targetArea || action.deviceId;
      resolved.maintenanceResolved = await this.db.resolveMaintenanceAlerts(target, { at: now, by: source });
    }

    await this.refreshOperationalState();

    console.log(
      `${action.type} (${resolved.diceRoll} ${resolved.label}) ` +
      `→ ${resolved.controlEntries.length} control(s)` +
      (resolved.revenueAmount ? `, $${resolved.revenueAmount} revenue` : ''),
    );

    return resolved;
  }

  /** Side effects that move visitors, beyond writing control state. */
  async applyEffect(effect, action, resolved) {
    const area = action.targetArea || action.area;

    if (effect === 'accelerateGates') {
      // Pull forward the next movement of everyone queued at the gates.
      const positions = await this.db.getActiveVisitorPositions(2000);
      const atGates = positions.filter((p) => p.currentArea === ENTRANCE_AREA);
      if (!atGates.length) return;
      const now = clock.now();
      await this.db.upsertActiveVisitorPositions(atGates.map((p) => ({
        ...p,
        nextMovementAt: addMinutes(now, rng.float(0, 0.5)),
      })));
      return;
    }

    if (effect === 'evacuateArea' && area) {
      const positions = await this.db.getActiveVisitorPositions(5000);
      const inArea = positions.filter((p) => p.currentArea === area);
      if (!inArea.length) return;
      const now = clock.now();
      const destinations = this.openDestinations().filter((a) => a !== area);
      await this.db.upsertActiveVisitorPositions(inArea.map((p) => ({
        ...p,
        currentArea: rng.pick(destinations.length ? destinations : [ENTRANCE_AREA]),
        currentActivity: null,
        enteredAreaAt: now,
        nextMovementAt: addMinutes(now, rng.float(0, 1)),
      })));
      return;
    }

    if (effect === 'redistributeArea' && area) {
      const control = resolved.controlEntries.find((c) => c.controlType === 'crowdRedirect');
      const rate = control?.payload?.redirectionRate ?? control?.payload?.flowRate ?? 0.2;
      const alternatives = (action.alternativeAreas || []).filter((a) => !this.isAreaLocked(a));
      if (!alternatives.length) return;

      const positions = await this.db.getActiveVisitorPositions(5000);
      const inArea = positions.filter((p) => p.currentArea === area);
      const moveCount = Math.floor(inArea.length * Math.min(rate, 0.8));
      if (moveCount <= 0) return;

      const now = clock.now();
      await this.db.upsertActiveVisitorPositions(
        rng.pickMany(inArea, moveCount).map((p) => ({
          ...p,
          currentArea: rng.pick(alternatives),
          currentActivity: null,
          enteredAreaAt: now,
          nextMovementAt: addMinutes(now, rng.float(0, 2)),
        })),
      );
    }
  }

  // -------------------------------------------------------------------------
  // State for the live channel
  // -------------------------------------------------------------------------

  async saveParkState() {
    const [revenue, active] = await Promise.all([
      this.db.getTodayRevenue(clock.now()),
      this.db.getActiveVisitorCount(),
    ]);
    await this.db.saveParkState({
      isOpen: this.running,
      totalVisitors: active,
      revenueToday: revenue.revenue,
      status: {
        weather: this.currentWeather ? this.currentWeather.condition : null,
        stats: this.stats,
      },
    });
  }

  /** Minimal live state for the WebSocket channel. */
  async getLiveState() {
    const [revenue, active, areaPopulation] = await Promise.all([
      this.db.getTodayRevenue(clock.now()),
      this.db.getActiveVisitorCount(),
      this.db.getAreaPopulation(),
    ]);

    return {
      isOpen: this.running,
      activeVisitors: active,
      revenueToday: revenue.revenue,
      purchaseRevenue: revenue.purchaseRevenue,
      adjustmentRevenue: revenue.adjustmentRevenue,
      transactions: revenue.transactions,
      weather: this.currentWeather,
      areaPopulation: areaPopulation.reduce((acc, r) => ({ ...acc, [r.area]: r.count }), {}),
      operationalControls: [...this.operationalState.values()].map((c) => ({
        controlType: c.controlType, scopeKey: c.scopeKey, expiresAt: c.expiresAt,
      })),
      stats: this.stats,
      timestamp: clock.now().toISOString(),
    };
  }
}

module.exports = { ParkSimulator };
