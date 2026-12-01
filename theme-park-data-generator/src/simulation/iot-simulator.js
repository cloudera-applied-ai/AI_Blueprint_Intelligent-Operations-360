'use strict';

/**
 * Live IoT producer.
 *
 * The original iot-simulator.js was 1,324 lines, of which the great majority
 * were ~40 prediction and analysis heuristics (predictRain,
 * calculateFailureProbability, analyzeWaterSafety, predictRestroomPeakUsage,
 * calculateComfortScore, …). Those read sensor data to produce insight — they
 * are consumer-side analytics and belong to the Application service, where they
 * can run as SQL over Iceberg rather than over in-memory arrays.
 *
 * What remains here is the producer: emit readings, derive anomalies, and write
 * them through to Postgres. The original persisted none of this — it accumulated
 * nine in-memory collections and there was no IoT table in the schema at all.
 */

const rng = require('../lib/random');
const clock = require('../lib/clock');
const { DEVICES, DEVICE_METRICS } = require('../domain/iot-devices');

/** Metrics that track how busy the park is, rather than sitting mid-range. */
const CROWD_DRIVEN = new Set([
  'people_count', 'dwell_seconds', 'usage_count', 'sound_level', 'pm25', 'co2',
]);

const OPEN_HOUR = 9;
const CLOSE_HOUR = 22;

class IoTSimulator {
  constructor({ dbManager, config }) {
    this.db = dbManager;
    this.config = config;
    // Rolling per-device baselines, so anomaly sigma is measured against what
    // the device has actually been reporting rather than a static range.
    this.baselines = new Map();
    this.stats = { readings: 0, anomalies: 0, cameraRows: 0, events: 0, alerts: 0 };
  }

  async initialize() {
    const written = await this.db.upsertIotDevices(DEVICES);
    console.log(`IoT: ${written} devices registered`);
    return written;
  }

  /** Attendance-driven load factor for the current hour. */
  loadFactor(now, activeVisitors) {
    const hour = now.getHours();
    if (hour < OPEN_HOUR || hour >= CLOSE_HOUR) return 0.05;
    const phase = (hour - OPEN_HOUR) / (CLOSE_HOUR - OPEN_HOUR);
    const curve = Math.sin(Math.PI * phase) ** 0.7;
    const occupancy = Math.min(1, activeVisitors / Math.max(1, this.config.simulation.maxActiveVisitors));
    return Math.max(0.05, curve * (0.4 + 0.6 * occupancy));
  }

  baselineKey(deviceId, metric) {
    return `${deviceId}:${metric}`;
  }

  /**
   * One sampling pass across every device. Called on a timer by the server.
   * Returns what was written so the WebSocket layer can broadcast anomalies.
   */
  async sample({ activeVisitors = 0, weather = null } = {}) {
    if (!this.db.isReady()) return { readings: 0, anomalies: [] };

    const now = clock.now();
    const load = this.loadFactor(now, activeVisitors);

    const readings = [];
    const anomalies = [];
    const cameraRows = [];

    for (const device of DEVICES) {
      for (const spec of DEVICE_METRICS[device.deviceType]) {
        const span = spec.max - spec.min;
        let centre = CROWD_DRIVEN.has(spec.metric)
          ? spec.min + span * load
          : spec.min + span * 0.5;

        // Weather stations report the actual weather rather than noise, so the
        // IoT feed and the weather table agree.
        if (device.deviceType === 'weather_station' && weather) {
          if (spec.metric === 'temperature' && weather.temperature != null) centre = weather.temperature;
          if (spec.metric === 'humidity' && weather.humidity != null) centre = weather.humidity;
          if (spec.metric === 'wind_speed' && weather.windSpeed != null) centre = weather.windSpeed;
        }

        const noise = rng.gaussian(0, span * 0.05);
        const isExcursion = rng.chance(0.003);
        const excursion = isExcursion
          ? span * rng.float(0.35, 0.6) * (rng.chance(0.5) ? 1 : -1)
          : 0;
        const value = Math.min(spec.max * 1.5, Math.max(0, centre + noise + excursion));

        readings.push({
          deviceId: device.deviceId,
          deviceType: device.deviceType,
          zone: device.zone,
          area: device.area,
          timestamp: now,
          metric: spec.metric,
          value: Number(value.toFixed(3)),
          unit: spec.unit,
          payload: null,
        });

        // Rolling baseline: exponential moving mean and mean-absolute deviation.
        const key = this.baselineKey(device.deviceId, spec.metric);
        const prev = this.baselines.get(key);
        const mean = prev ? prev.mean + 0.2 * (value - prev.mean) : value;
        const dev = prev ? prev.dev + 0.2 * (Math.abs(value - mean) - prev.dev) : span * 0.05;
        this.baselines.set(key, { mean, dev });

        const sigma = dev > 1e-6 ? Math.abs(value - mean) / dev : 0;
        // Thresholds match the original's documented behaviour: >3 sigma HIGH,
        // >4 sigma CRITICAL.
        if (sigma > 3) {
          anomalies.push({
            id: `AN_${now.getTime()}_${device.deviceId}_${spec.metric}`,
            deviceId: device.deviceId,
            area: device.area,
            timestamp: now,
            anomalyType: `${spec.metric}_excursion`,
            severity: sigma > 4 ? 'CRITICAL' : 'HIGH',
            metric: spec.metric,
            observed: Number(value.toFixed(3)),
            expected: Number(mean.toFixed(3)),
            sigma: Number(sigma.toFixed(2)),
            details: { zone: device.zone, unit: spec.unit, deviceType: device.deviceType },
          });
        }
      }

      if (device.deviceType === 'camera') {
        const spec = DEVICE_METRICS.camera.find((m) => m.metric === 'people_count');
        const people = Math.round((spec.max - spec.min) * load);
        cameraRows.push({
          id: `CA_${now.getTime()}_${device.deviceId}`,
          deviceId: device.deviceId,
          zone: device.zone,
          area: device.area,
          timestamp: now,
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

    this.stats.readings += await this.db.insertIotReadingBatch(readings);
    this.stats.cameraRows += await this.db.insertCameraAnalyticsBatch(cameraRows);
    if (anomalies.length) {
      this.stats.anomalies += await this.db.insertIotAnomalyBatch(anomalies);
    }

    // Devices are alive: record it so a stale last_seen_at means something.
    await this.db.upsertIotDevices(DEVICES.map((d) => ({ ...d, lastSeenAt: now })));

    return { readings: readings.length, anomalies };
  }

  /** Occasional security events and predictive-maintenance alerts. */
  async sampleEvents({ activeVisitors = 0 } = {}) {
    if (!this.db.isReady()) return { securityEvents: [], maintenanceAlerts: [] };

    const now = clock.now();
    const busy = activeVisitors / Math.max(1, this.config.simulation.maxActiveVisitors);
    const securityEvents = [];
    const maintenanceAlerts = [];

    if (rng.chance(0.15 + busy * 0.2)) {
      const device = rng.pick(DEVICES);
      securityEvents.push({
        id: `SE_${now.getTime()}_${rng.int(1000, 9999)}`,
        zone: device.zone,
        area: device.area,
        timestamp: now,
        eventType: rng.pick(['lost_child', 'unattended_bag', 'altercation', 'restricted_access', 'medical_assist']),
        severity: rng.weighted([['LOW', 0.5], ['MEDIUM', 0.3], ['HIGH', 0.15], ['CRITICAL', 0.05]]),
        description: `Reported in ${device.zone}`,
        details: { deviceId: device.deviceId },
      });
    }

    if (rng.chance(0.05)) {
      const sensors = DEVICES.filter((d) => d.deviceType.includes('sensor'));
      const sensor = rng.pick(sensors);
      maintenanceAlerts.push({
        id: `MA_${now.getTime()}_${sensor.deviceId}`,
        deviceId: sensor.deviceId,
        attraction: null,
        area: sensor.area,
        timestamp: now,
        alertType: rng.pick(['bearing_wear', 'calibration_drift', 'seal_degradation', 'vibration_trend']),
        severity: rng.weighted([['LOW', 0.4], ['MEDIUM', 0.4], ['HIGH', 0.2]]),
        predictedFailure: new Date(now.getTime() + rng.int(3, 45) * 86_400_000),
        confidence: Number(rng.float(0.55, 0.95).toFixed(2)),
        details: { zone: sensor.zone },
      });
    }

    if (securityEvents.length) this.stats.events += await this.db.insertSecurityEventBatch(securityEvents);
    if (maintenanceAlerts.length) this.stats.alerts += await this.db.insertMaintenanceAlertBatch(maintenanceAlerts);

    return { securityEvents, maintenanceAlerts };
  }
}

module.exports = { IoTSimulator };
