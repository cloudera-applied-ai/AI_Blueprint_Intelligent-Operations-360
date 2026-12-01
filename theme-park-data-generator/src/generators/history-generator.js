'use strict';

/**
 * Historical data generation.
 *
 * This exists because the original's history was almost entirely empty.
 * `generateParkVisit()` built a visit and then called generateMovements(),
 * generatePurchases(), generateInteractions() and calculateVisitMetrics() —
 * all four of which were stubs returning `[]` / `{}` (data-manager.js:754-757).
 * So 365 days of "history" consisted of visit rows with an entry time and
 * weather, and nothing else. Movement and purchase data only ever existed for
 * the live visitors, in memory, and vanished on restart.
 *
 * Everything here is driven by the seeded RNG and the pinned clock, so a given
 * seed and reference date reproduce the dataset exactly.
 */

const { addMinutes, differenceInMinutes, format } = require('date-fns');

const rng = require('../lib/random');
const { faker } = rng;
const {
  ENTRANCE_AREA, DESTINATION_AREAS, PARK_AREAS,
} = require('../domain/constants');
const { DEVICES, DEVICE_METRICS } = require('../domain/iot-devices');
const {
  PORTS, ISSUE_TYPES, SHIP_STATUSES, CABIN_CLASSES,
} = require('../domain/cruise-fleet');

const { PAYMENT_METHODS, totalOf, merchandiseLines, foodLines } = require('../domain/purchases');
const PLATFORMS = ['Instagram', 'Twitter', 'Facebook', 'TikTok'];

/** Park operating window, used to bound movements and IoT sampling. */
const OPEN_HOUR = 9;
const CLOSE_HOUR = 22;

class HistoryGenerator {
  constructor({ dataGenerator, config }) {
    this.gen = dataGenerator;
    this.config = config;
  }

  // -------------------------------------------------------------------------
  // Visit timelines — the movements and purchases that were missing entirely
  // -------------------------------------------------------------------------

  /**
   * Walk a visitor through the park for the duration of a historical visit.
   * Reuses dataGenerator.generateSingleMovement so historical and live movements
   * follow identical activity-selection rules.
   */
  /**
   * Normalise a visit's window to the park's operating hours.
   *
   * generateParkVisit stores entryTime/exitTime as bare 'HH:mm:ss' with no date,
   * so a visit entering at 14:30 with a 600-minute stay produces exitTime
   * '00:30:00' — which reads as *earlier* the same day. Left alone that yields
   * visits with no movements, and movements that land on the following date.
   * The original never surfaced this because it generated no movements at all.
   *
   * A park closes, so the honest fix is to clamp the stay to closing time and
   * make `duration` agree with the window actually used.
   */
  normaliseVisitWindow(visit, visitDate) {
    const entry = this.parseTimeOnDate(visitDate, visit.entryTime, OPEN_HOUR);

    const close = new Date(visitDate);
    close.setHours(CLOSE_HOUR, 0, 0, 0);

    // Derive the exit from the duration rather than the wrapped time string.
    let exit = addMinutes(entry, visit.duration ?? 0);
    if (exit > close) exit = close;

    // Guarantee a usable window: at least 45 minutes, still inside closing time.
    if (differenceInMinutes(exit, entry) < 45) {
      exit = addMinutes(entry, 45);
      if (exit > close) {
        // Entering less than 45 minutes before close — pull entry earlier instead.
        exit = new Date(close);
        const pulled = addMinutes(exit, -45);
        return { entry: pulled, exit, duration: 45 };
      }
    }

    return { entry, exit, duration: differenceInMinutes(exit, entry) };
  }

  generateVisitMovements(visit, weather, visitDate) {
    const { entry, exit } = this.normaliseVisitWindow(visit, visitDate);
    if (!(exit > entry)) return [];

    const movements = [];
    let currentArea = ENTRANCE_AREA;
    let t = new Date(entry);
    // Hard cap: a 13-hour visit at ~8 minutes per activity is well under this,
    // so the cap only guards against a pathological duration.
    const maxMovements = 120;

    while (t < exit && movements.length < maxMovements) {
      const m = this.gen.generateSingleMovement(null, currentArea, weather, t);
      if (!m) break;

      const area = m.area || currentArea;
      movements.push({
        id: `MOV_${t.getTime()}_${faker.string.alphanumeric(8)}`,
        visitId: visit.visitId,
        userId: visit.userId,
        timestamp: new Date(t),
        area,
        activity: m.activity,
        duration: m.duration ?? 0,
        waitTime: m.waitTime ?? 0,
      });

      currentArea = area;
      // Advance by the activity duration, its queue, and a short walk.
      const step = (m.duration ?? 0) + (m.waitTime ?? 0) + rng.float(2, 6);
      t = addMinutes(t, Math.max(3, step));
    }

    return movements;
  }

  /**
   * Purchases derived from the movement timeline, using the same rules as the
   * live path: restaurants always transact, shops convert at 40%.
   */
  generateVisitPurchases(visit, movements, weather) {
    const purchases = [];

    for (const m of movements) {
      const type = m.activity?.type;
      const isRestaurant = type === 'restaurant';
      const isShop = type === 'shop' && rng.chance(0.4);
      if (!isRestaurant && !isShop) continue;

      if (isRestaurant) {
        const lines = foodLines(m.activity.spending ?? rng.float(8, 45));
        purchases.push({
          id: `PUR_${m.timestamp.getTime()}_${faker.string.alphanumeric(8)}`,
          visitId: visit.visitId,
          userId: visit.userId,
          timestamp: m.timestamp,
          type: 'food',
          location: m.activity.name,
          items: lines,
          amount: totalOf(lines),
          paymentMethod: rng.pick(PAYMENT_METHODS),
          weatherRelated: false,
        });
        continue;
      }

      const { picked, lines } = merchandiseLines();
      purchases.push({
        id: `PUR_${m.timestamp.getTime()}_${faker.string.alphanumeric(8)}`,
        visitId: visit.visitId,
        userId: visit.userId,
        timestamp: m.timestamp,
        type: 'merchandise',
        location: m.activity.name,
        items: lines,
        amount: totalOf(lines),
        paymentMethod: rng.pick(PAYMENT_METHODS),
        // Tagged against the day's actual weather, so the weather/revenue
        // correlation the dashboard charts is really present in the data.
        weatherRelated: picked.some((i) => i.weatherTrigger && this.triggerMatches(i.weatherTrigger, weather)),
      });
    }

    return purchases;
  }

  /**
   * Social posts anchored to a visit.
   *
   * The original generated posts with a random `daysAgo` between 0 and 365,
   * unrelated to whether the user was in the park that day, and tagged them with
   * an area drawn from a vocabulary that existed nowhere else. A post here always
   * falls inside a real visit window and names an area the visitor actually
   * occupied at that time.
   */
  generateVisitSocialPosts(visit, movements, weather, user) {
    if (movements.length === 0) return [];

    // Heavier social users post more; most visits produce none.
    const networks = user.socialNetworks ? Object.keys(user.socialNetworks).length : 0;
    const postChance = Math.min(0.6, 0.12 + networks * 0.08);
    const count = rng.chance(postChance) ? rng.int(1, 3) : 0;
    if (count === 0) return [];

    return rng.pickMany(movements, Math.min(count, movements.length)).map((m) => {
      const sentiment = this.rollHistoricalSentiment(m, weather);
      return {
        id: `SOC_${m.timestamp.getTime()}_${faker.string.alphanumeric(8)}`,
        userId: visit.userId,
        platform: rng.pick(PLATFORMS),
        username: this.pickHandle(user),
        content: this.composePost(sentiment, m.area, m.activity),
        sentiment,
        timestamp: m.timestamp,
        likes: sentiment === 'positive' ? rng.int(5, 150) : rng.int(0, 30),
        shares: sentiment === 'positive' ? rng.int(0, 25) : rng.int(0, 5),
        currentArea: m.area,
        weather: weather ? weather.condition : null,
      };
    });
  }

  /**
   * Sentiment driven by what actually happened: a long queue or bad weather
   * pushes negative. The original rolled it from the visitor's spending tier
   * alone, so sentiment analytics correlated with nothing observable.
   */
  rollHistoricalSentiment(movement, weather) {
    let positive = 0.5;
    let negative = 0.2;

    const wait = movement.waitTime ?? 0;
    if (wait > 60) { negative += 0.25; positive -= 0.2; }
    else if (wait > 30) { negative += 0.1; positive -= 0.05; }
    else if (wait < 10) { positive += 0.1; }

    if (weather) {
      const c = String(weather.condition || '').toLowerCase();
      if (c.includes('rain') || c.includes('storm')) { negative += 0.15; positive -= 0.1; }
      if (c.includes('sunny') || c.includes('clear')) { positive += 0.05; }
      if ((weather.temperature ?? 70) > 95) { negative += 0.1; positive -= 0.05; }
    }

    positive = Math.max(0.05, positive);
    negative = Math.max(0.05, negative);
    const neutral = Math.max(0.05, 1 - positive - negative);
    return rng.weighted([['positive', positive], ['neutral', neutral], ['negative', negative]]);
  }

  // -------------------------------------------------------------------------
  // Weather
  // -------------------------------------------------------------------------

  /** One weather record per day across the backfill window. */
  generateWeatherSeries(dates) {
    return dates.map((date) => {
      const w = this.gen.generateWeatherData(date);
      w.date = format(date, 'yyyy-MM-dd');
      return w;
    });
  }

  // -------------------------------------------------------------------------
  // IoT
  // -------------------------------------------------------------------------

  get devices() {
    return DEVICES;
  }

  /**
   * Readings for every device across one day, sampled at `intervalMinutes`.
   * Values follow a daily attendance curve so crowd metrics peak midday, and a
   * small fraction are pushed beyond 3 sigma to create genuine anomalies.
   */
  generateIotDay(date, { intervalMinutes = 60, attendance = 1 } = {}) {
    const readings = [];
    const anomalies = [];
    const cameraRows = [];

    for (let hour = OPEN_HOUR; hour < CLOSE_HOUR; hour += 1) {
      for (let minute = 0; minute < 60; minute += intervalMinutes) {
        if (intervalMinutes >= 60 && minute > 0) break;
        const ts = new Date(date);
        ts.setHours(hour, minute, 0, 0);

        // Attendance curve: ramps to a midday peak, tails off at close.
        const phase = (hour - OPEN_HOUR) / (CLOSE_HOUR - OPEN_HOUR);
        const curve = Math.sin(Math.PI * phase) ** 0.7;
        const load = Math.max(0.05, curve * attendance);

        for (const device of DEVICES) {
          for (const spec of DEVICE_METRICS[device.deviceType]) {
            const span = spec.max - spec.min;
            const crowdDriven = ['people_count', 'dwell_seconds', 'usage_count', 'sound_level', 'pm25', 'co2'];
            const centre = crowdDriven.includes(spec.metric)
              ? spec.min + span * load
              : spec.min + span * 0.5;
            const noise = rng.gaussian(0, span * 0.06);

            // ~0.4% of samples are a genuine excursion, which is what makes the
            // anomaly tables non-empty and the detection logic meaningful.
            const isAnomaly = rng.chance(0.004);
            const excursion = isAnomaly ? span * rng.float(0.35, 0.6) * (rng.chance(0.5) ? 1 : -1) : 0;
            const value = Math.min(spec.max * 1.5, Math.max(0, centre + noise + excursion));

            readings.push({
              deviceId: device.deviceId,
              deviceType: device.deviceType,
              zone: device.zone,
              area: device.area,
              timestamp: ts,
              metric: spec.metric,
              value: Number(value.toFixed(3)),
              unit: spec.unit,
              payload: null,
            });

            if (isAnomaly) {
              const sigma = Math.abs(excursion) / Math.max(1e-6, span * 0.06);
              anomalies.push({
                id: `AN_${ts.getTime()}_${device.deviceId}_${spec.metric}`,
                deviceId: device.deviceId,
                area: device.area,
                timestamp: ts,
                anomalyType: `${spec.metric}_excursion`,
                severity: sigma > 4 ? 'CRITICAL' : 'HIGH',
                metric: spec.metric,
                observed: Number(value.toFixed(3)),
                expected: Number(centre.toFixed(3)),
                sigma: Number(sigma.toFixed(2)),
                details: { zone: device.zone, unit: spec.unit },
              });
            }
          }

          if (device.deviceType === 'camera') {
            const people = Math.round((spanOf('camera', 'people_count')) * load);
            cameraRows.push({
              id: `CA_${ts.getTime()}_${device.deviceId}`,
              deviceId: device.deviceId,
              zone: device.zone,
              area: device.area,
              timestamp: ts,
              peopleCount: people,
              dwellSeconds: Math.round(rng.float(30, 900)),
              queueLength: Math.round(people * rng.float(0.1, 0.4)),
              sentiment: rng.weighted([['positive', 0.5], ['neutral', 0.35], ['negative', 0.15]]),
              demographics: {
                adults: Math.round(people * rng.float(0.5, 0.75)),
                children: Math.round(people * rng.float(0.15, 0.4)),
              },
            });
          }
        }
      }
    }

    return { readings, anomalies, cameraAnalytics: cameraRows };
  }

  /** Security events and maintenance alerts for one day. */
  generateIotEvents(date, { attendance = 1 } = {}) {
    const securityEvents = [];
    const maintenanceAlerts = [];

    const eventCount = rng.int(0, Math.max(1, Math.round(4 * attendance)));
    for (let i = 0; i < eventCount; i += 1) {
      const device = rng.pick(DEVICES);
      const ts = this.randomTimeInDay(date);
      securityEvents.push({
        id: `SE_${ts.getTime()}_${i}`,
        zone: device.zone,
        area: device.area,
        timestamp: ts,
        eventType: rng.pick(['lost_child', 'unattended_bag', 'altercation', 'restricted_access', 'medical_assist']),
        severity: rng.weighted([['LOW', 0.5], ['MEDIUM', 0.3], ['HIGH', 0.15], ['CRITICAL', 0.05]]),
        description: `Reported in ${device.zone}`,
        details: { deviceId: device.deviceId },
      });
    }

    if (rng.chance(0.35)) {
      const sensor = rng.pick(DEVICES.filter((d) => d.deviceType.includes('sensor')));
      const ts = this.randomTimeInDay(date);
      maintenanceAlerts.push({
        id: `MA_${ts.getTime()}_${sensor.deviceId}`,
        deviceId: sensor.deviceId,
        attraction: null,
        area: sensor.area,
        timestamp: ts,
        alertType: rng.pick(['bearing_wear', 'calibration_drift', 'seal_degradation', 'vibration_trend']),
        severity: rng.weighted([['LOW', 0.4], ['MEDIUM', 0.4], ['HIGH', 0.2]]),
        predictedFailure: addMinutes(ts, rng.int(60 * 24 * 3, 60 * 24 * 45)),
        confidence: Number(rng.float(0.55, 0.95).toFixed(2)),
        details: { zone: sensor.zone },
      });
    }

    return { securityEvents, maintenanceAlerts };
  }

  // -------------------------------------------------------------------------
  // Cruise
  // -------------------------------------------------------------------------

  /**
   * One day of fleet activity: an operations snapshot and several position
   * reports per ship, plus occasional issues.
   */
  generateCruiseDay(date, fleet, { positionsPerDay = 4 } = {}) {
    const operations = [];
    const movements = [];
    const issues = [];

    for (const ship of fleet) {
      const ts = this.randomTimeInDay(date);
      const capacity = ship.passengers * 100;
      const occupancy = rng.float(0.72, 1.02);

      operations.push({
        id: `OP_${format(date, 'yyyyMMdd')}_${ship.shipId}`,
        shipId: ship.shipId,
        timestamp: ts,
        status: rng.pick(SHIP_STATUSES),
        occupancyPct: Number((occupancy * 100).toFixed(2)),
        satisfaction: Number(rng.float(3.2, 4.9).toFixed(2)),
        revenue: Number((capacity * occupancy * rng.float(95, 240)).toFixed(2)),
        fuelEfficiency: Number(rng.float(0.62, 0.94).toFixed(3)),
        details: { port: rng.pick(PORTS), crew: Math.round(ship.crew * 100) },
      });

      for (let i = 0; i < positionsPerDay; i += 1) {
        const pts = new Date(date);
        pts.setHours(Math.floor((24 / positionsPerDay) * i), rng.int(0, 59), 0, 0);
        movements.push({
          shipId: ship.shipId,
          timestamp: pts,
          // Gulf / Caribbean cruising box.
          latitude: Number(rng.float(18.0, 30.5).toFixed(5)),
          longitude: Number(rng.float(-89.5, -64.0).toFixed(5)),
          heading: Number(rng.float(0, 359.9).toFixed(1)),
          speedKnots: Number(rng.float(0, 22).toFixed(1)),
          destination: rng.pick(PORTS),
        });
      }

      if (rng.chance(0.18)) {
        const its = this.randomTimeInDay(date);
        const severity = rng.weighted([['LOW', 0.4], ['MEDIUM', 0.35], ['HIGH', 0.2], ['CRITICAL', 0.05]]);
        const resolved = rng.chance(0.8);
        issues.push({
          id: `CI_${its.getTime()}_${ship.shipId}`,
          shipId: ship.shipId,
          timestamp: its,
          issueType: rng.pick(ISSUE_TYPES),
          severity,
          description: `${ship.shipName}: reported incident`,
          details: { port: rng.pick(PORTS) },
          resolvedAt: resolved ? addMinutes(its, rng.int(30, 1440)) : null,
          resolvedBy: resolved ? rng.pick(['ops', 'medical', 'engineering', 'guest_services']) : null,
        });
      }
    }

    return { operations, movements, issues };
  }

  /**
   * Cruise passengers, a share of whom are park visitors on that date.
   *
   * This is what makes the "tourism combined" analytics joinable: without a
   * user_id link, cruise and park data can only ever be compared side by side.
   */
  generateCruisePassengers(date, fleet, parkUserIdsOnDate) {
    const passengers = [];
    const pool = [...parkUserIdsOnDate];

    for (const ship of fleet) {
      // A small number of tracked passengers per ship per day, not the full manifest.
      const count = rng.int(2, 8);
      for (let i = 0; i < count; i += 1) {
        const linkToPark = pool.length > 0 && rng.chance(0.45);
        const userId = linkToPark ? pool.splice(rng.int(0, pool.length - 1), 1)[0] : null;
        const embarked = this.randomTimeInDay(date);
        passengers.push({
          id: `PX_${embarked.getTime()}_${ship.shipId}_${i}`,
          shipId: ship.shipId,
          userId,
          embarkedAt: embarked,
          disembarkedAt: rng.chance(0.7) ? addMinutes(embarked, rng.int(60 * 24 * 3, 60 * 24 * 10)) : null,
          cabinClass: rng.pick(CABIN_CLASSES),
          partySize: rng.int(1, 6),
          visitedPark: Boolean(userId),
          details: { port: rng.pick(PORTS) },
        });
      }
    }

    return passengers;
  }

  // -------------------------------------------------------------------------
  // Helpers
  // -------------------------------------------------------------------------

  triggerMatches(trigger, weather) {
    if (!weather) return false;
    const c = String(weather.condition || '').toLowerCase();
    const t = weather.temperature ?? 70;
    if (trigger === 'rain') return c.includes('rain') || c.includes('storm');
    if (trigger === 'hot') return t >= 85;
    if (trigger === 'cold') return t <= 45;
    return false;
  }

  pickHandle(user) {
    if (!user.socialNetworks) return null;
    const nets = Object.values(user.socialNetworks);
    const withHandle = nets.find((n) => n && n.username);
    return withHandle ? withHandle.username : null;
  }

  composePost(sentiment, area, activity) {
    const what = activity?.name || area;
    const templates = {
      positive: [
        `${what} was incredible! Best part of the day`,
        `Loving ${area} right now`,
        `Can't recommend ${what} enough!`,
      ],
      neutral: [
        `Just did ${what}.`,
        `Spending some time in ${area}.`,
        `${what} was about what I expected.`,
      ],
      negative: [
        `The queue for ${what} was far too long`,
        `${area} is overcrowded today.`,
        `Not worth the wait at ${what}.`,
      ],
    };
    return rng.pick(templates[sentiment] || templates.neutral);
  }

  /** Parse an 'HH:mm:ss' time onto a date, falling back to a default hour. */
  parseTimeOnDate(date, timeStr, fallbackHour) {
    const d = new Date(date);
    const m = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(String(timeStr || ''));
    if (m) {
      d.setHours(Number(m[1]), Number(m[2]), Number(m[3] || 0), 0);
    } else {
      d.setHours(fallbackHour, 0, 0, 0);
    }
    return d;
  }

  randomTimeInDay(date) {
    const d = new Date(date);
    d.setHours(rng.int(OPEN_HOUR, CLOSE_HOUR - 1), rng.int(0, 59), rng.int(0, 59), 0);
    return d;
  }
}

/** Range width for a device metric, used by the camera people_count shortcut. */
function spanOf(deviceType, metric) {
  const spec = DEVICE_METRICS[deviceType].find((s) => s.metric === metric);
  return spec ? spec.max - spec.min : 1;
}

module.exports = { HistoryGenerator, OPEN_HOUR, CLOSE_HOUR };
