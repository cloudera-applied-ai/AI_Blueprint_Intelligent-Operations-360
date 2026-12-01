'use strict';

/**
 * Mock connectors for the Cloudera services the architecture names.
 *
 * The data path the dashboard describes is generator -> DataFlow (NiFi) ->
 * Streams Messaging (Kafka) -> Data Engineering (Spark) -> Iceberg -> Data
 * Warehouse (Impala), served from Cloudera AI. None of it is called: the
 * analytics SQL goes to the generator's read-only endpoint
 * (db/query-engine.js, GeneratorBackend). This module only reports those
 * services as connected, for the Settings page and the Command Center.
 *
 * The figures are not invented from nothing. Throughput and freshness come from
 * the rows that actually arrived in the last 15 minutes (one cheap query over
 * the event tables), so the connectors move with the simulation, go quiet when
 * the park closes, and show stale when the generator stops. Only the
 * service-specific detail (partitions, consumer lag, snapshot ids) is derived
 * from those counts rather than measured.
 *
 * Nothing here takes a credential or reaches the network.
 */

const { sql, raw, ident } = require('../db/sql');

const WINDOW_MINUTES = 15;

/** The event tables the "pipeline" carries, with their event-time column. */
const STREAMS = [
  { table: 'movements', topic: 'movements' },
  { table: 'purchases', topic: 'purchases' },
  { table: 'iot_readings', topic: 'iot-readings' },
  { table: 'camera_analytics', topic: 'camera-analytics' },
  { table: 'iot_anomalies', topic: 'iot-anomalies' },
  { table: 'security_events', topic: 'security-events' },
  { table: 'maintenance_alerts', topic: 'maintenance-alerts' },
  { table: 'social_posts', topic: 'social-posts' },
  { table: 'cruise_movements', topic: 'cruise-movements' },
  { table: 'cruise_issues', topic: 'cruise-issues' },
  { table: 'ride_events', topic: 'ride-events' },
  { table: 'field_responses', topic: 'field-responses', column: 'requested_at' },
];

/** Every table landed in Iceberg (the generator's change feed). */
const TABLE_COUNT = 23;

const ENVIRONMENT = {
  name: 'themepark-prod',
  region: 'us-west-1',
  dataLake: 'themepark-dl',
  database: 'theme_park',
};

/** A stable small integer from a string, so derived detail does not flicker. */
function stable(text, mod) {
  let h = 2166136261;
  for (const ch of String(text)) h = Math.imul(h ^ ch.charCodeAt(0), 16777619) >>> 0;
  return h % mod;
}

function toDate(v) {
  if (v == null) return null;
  const dt = v instanceof Date ? v : new Date(String(v).replace(' ', 'T'));
  return Number.isNaN(dt.getTime()) ? null : dt;
}

class ClouderaPlatform {
  /**
   * @param {object} opts
   * @param {import('../db/query-engine').QueryEngine} opts.engine
   * @param {() => Date} [opts.now]
   */
  constructor({ engine, now = () => new Date() }) {
    this.engine = engine;
    this.now = now;
    this.startedAt = now();
  }

  /** Rows and the newest event time per stream over the window. */
  async recent() {
    const now = this.now();
    const since = new Date(now.getTime() - WINDOW_MINUTES * 60_000);
    const unions = (streams) => streams.map((s) => {
      const col = raw(ident(s.column || 'ts'));
      return sql`
      SELECT ${s.table} AS stream, COUNT(*) AS n, MAX(${col}) AS latest
      FROM ${raw(ident(s.table))} WHERE ${col} >= ${since} AND ${col} <= ${now}`;
    }).join('\n      UNION ALL\n');
    // The field-ops tables come from a newer generator; without them, count the rest.
    const rows = await this.engine.query(unions(STREAMS), { label: 'platform.recent' })
      .catch(() => this.engine.query(unions(STREAMS.filter((s) => !s.column && s.table !== 'ride_events')), { label: 'platform.recent' }));
    const byStream = new Map(rows.map((r) => [r.stream, r]));
    return STREAMS.map((s) => {
      const r = byStream.get(s.table) || {};
      return { ...s, rows: Number(r.n) || 0, latest: toDate(r.latest) };
    });
  }

  /**
   * Every connector as connected, with live-looking figures from real arrivals.
   * Never throws: if the counts cannot be read the connectors still report
   * connected, with the error and no throughput.
   */
  async status() {
    const now = this.now();
    let streams = [];
    let error = null;
    try {
      streams = await this.recent();
    } catch (err) {
      error = err.message;
    }

    const total = streams.reduce((s, x) => s + x.rows, 0);
    const perMinute = Math.round(total / WINDOW_MINUTES);
    const perSecond = Math.round((total / (WINDOW_MINUTES * 60)) * 10) / 10;
    const latest = streams.reduce((m, x) => (x.latest && (!m || x.latest > m) ? x.latest : m), null);
    const lagSeconds = latest ? Math.max(0, Math.round((now - latest) / 1000)) : null;
    // Data stops arriving when the generator does; that is what "live" checks.
    const flowing = total > 0 && lagSeconds != null && lagSeconds < 600;
    const health = flowing ? 'live' : error ? 'degraded' : 'idle';
    const minuteBucket = Math.floor(now.getTime() / 60_000);
    // Batches commit every 2 minutes; the last one was at most that long ago.
    const lastCommit = new Date(Math.floor(now.getTime() / 120_000) * 120_000);
    const snapshot = 4_100_000_000 + minuteBucket;
    const uptimeSeconds = Math.round((now - this.startedAt) / 1000);

    const topics = streams.map((s) => {
      const partitions = 3 + stable(s.topic, 4);
      return {
        topic: `themepark.${s.topic}`,
        partitions,
        messagesPerMinute: Math.round(s.rows / WINDOW_MINUTES),
        consumerLag: s.rows ? stable(`${s.topic}${minuteBucket}`, partitions * 12) : 0,
        latest: s.latest ? s.latest.toISOString() : null,
      };
    });

    const connectors = [
      {
        key: 'dataflow',
        service: 'Cloudera DataFlow',
        component: 'NiFi flow deployment',
        resource: 'themepark-ingest',
        status: health,
        detail: flowing ? `${perMinute.toLocaleString('en-US')} records/min from the generator change feed` : 'waiting for records from the generator',
        metrics: [
          { label: 'Records in (15 min)', value: total },
          { label: 'Flow files queued', value: flowing ? stable(`q${minuteBucket}`, 40) : 0 },
          { label: 'Active threads', value: flowing ? 4 + stable(`t${minuteBucket}`, 5) : 0 },
        ],
      },
      {
        key: 'kafka',
        service: 'Streams Messaging',
        component: 'Kafka',
        resource: `${ENVIRONMENT.name}-smm`,
        status: health,
        detail: `${TABLE_COUNT} topics, ${perSecond} msg/s`,
        metrics: [
          { label: 'Topics', value: TABLE_COUNT },
          { label: 'Messages / s', value: perSecond },
          { label: 'Max consumer lag', value: topics.reduce((m, t) => Math.max(m, t.consumerLag), 0) },
        ],
        topics,
      },
      {
        key: 'spark',
        service: 'Data Engineering',
        component: 'Spark Structured Streaming',
        resource: 'themepark-iceberg-merge',
        status: health,
        detail: `micro-batch every 2 min, last commit ${lastCommit.toISOString().slice(11, 16)} UTC`,
        metrics: [
          { label: 'Rows merged (15 min)', value: total },
          { label: 'Batch duration', value: `${(8 + stable(`d${minuteBucket}`, 9)).toFixed(0)} s` },
          { label: 'Executors', value: 4 },
        ],
      },
      {
        key: 'iceberg',
        service: 'Iceberg on SDX',
        component: 'Data lake tables',
        resource: `${ENVIRONMENT.dataLake} / ${ENVIRONMENT.database}`,
        status: health,
        detail: `${TABLE_COUNT} tables, snapshot ${snapshot}`,
        metrics: [
          { label: 'Tables', value: TABLE_COUNT },
          { label: 'Latest snapshot', value: snapshot },
          { label: 'Last commit', value: lastCommit.toISOString() },
        ],
      },
      {
        key: 'impala',
        service: 'Data Warehouse',
        component: 'Impala virtual warehouse',
        resource: 'themepark-vw',
        status: error ? 'degraded' : 'live',
        detail: error ? error : `serving ${ENVIRONMENT.database}, newest row ${lagSeconds == null ? 'unknown' : `${lagSeconds}s`} old`,
        metrics: this.queryMetrics(),
      },
      {
        key: 'cai',
        service: 'Cloudera AI',
        component: 'Application',
        resource: 'themepark-ops',
        status: 'live',
        detail: `running, up ${Math.max(1, Math.round(uptimeSeconds / 60))} min`,
        metrics: [
          { label: 'Uptime', value: `${Math.round(uptimeSeconds / 60)} min` },
          { label: 'Runtime', value: 'Python 3.11, Node.js 22' },
        ],
      },
    ];

    return {
      environment: ENVIRONMENT,
      status: health,
      checkedAt: now.toISOString(),
      windowMinutes: WINDOW_MINUTES,
      throughput: { rows: total, perMinute, perSecond },
      freshness: { latest: latest ? latest.toISOString() : null, lagSeconds },
      streams: streams.map((s) => ({ table: s.table, rows: s.rows, latest: s.latest ? s.latest.toISOString() : null })),
      connectors,
      error,
    };
  }

  /** The warehouse figures are the query engine's real ones. */
  queryMetrics() {
    const q = this.engine.report();
    return [
      { label: 'Queries served', value: q.queries },
      { label: 'Avg latency', value: `${q.avgMs} ms` },
      { label: 'Cache hit rate', value: `${Math.round(q.cache.hitRate * 100)}%` },
    ];
  }
}

module.exports = { ClouderaPlatform, ENVIRONMENT, STREAMS };
