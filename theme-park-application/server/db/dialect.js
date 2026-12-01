'use strict';

/**
 * SQL dialect shim.
 *
 * The analytics queries run unchanged against Postgres (development) and Impala
 * (production), but four constructs genuinely differ between them. Everything
 * else in these queries is standard SQL.
 *
 *   JSON extraction  Postgres has JSONB operators; Impala has no JSON type, so
 *                    Iceberg stores these columns as STRING and extraction goes
 *                    through get_json_object().
 *   hour / day       Postgres extract(hour from x); Impala hour(x).
 *   case-insensitive Postgres has ILIKE; Impala does not.
 *   date difference  Avoided entirely — cutoffs are computed in JS and rendered
 *                    as TIMESTAMP literals, because interval syntax differs
 *                    (`interval '7 days'` vs `INTERVAL 7 DAYS`) and getting it
 *                    wrong fails only at runtime on the engine you tested least.
 *
 * Call dialect.use(engineName) once at startup.
 */

const { lit, ident, raw } = require('./sql');

let engine = 'postgres';

function use(name) {
  const e = String(name).toLowerCase();
  if (e !== 'postgres' && e !== 'impala') {
    throw new Error(`Unknown SQL dialect "${name}"`);
  }
  engine = e;
  return engine;
}

function current() {
  return engine;
}

/**
 * Extract a scalar field from a JSON column as text.
 *   jsonField('personal_info', 'firstName')
 * Nested paths are supported with dots: 'address.city'.
 */
function jsonField(column, path) {
  const col = column.includes('.')
    ? column.split('.').map(ident).join('.')
    : ident(column);
  const parts = String(path).split('.');
  parts.forEach((p) => {
    if (!/^[A-Za-z0-9_]+$/.test(p)) throw new Error(`Unsafe JSON path segment: ${p}`);
  });

  if (engine === 'impala') {
    return raw(`get_json_object(${col}, '$.${parts.join('.')}')`);
  }
  // Postgres: #>> takes a path array and returns text.
  return raw(`${col} #>> '{${parts.join(',')}}'`);
}

/** Same, cast to a number so it can be aggregated. */
function jsonNumber(column, path) {
  const extracted = lit(jsonField(column, path));
  return engine === 'impala'
    ? raw(`CAST(${extracted} AS DOUBLE)`)
    : raw(`CAST(NULLIF(${extracted}, '') AS DOUBLE PRECISION)`);
}

/**
 * Extract a field from one element of a JSON array column.
 *   jsonArrayField('items', 0, 'name')
 *
 * Neither engine can explode a JSON array the same way (Postgres has
 * jsonb_array_elements, Impala has nothing for a STRING column), so callers
 * unroll a bounded array with UNION ALL, one element index per branch.
 */
function jsonArrayField(column, index, path) {
  const col = column.includes('.')
    ? column.split('.').map(ident).join('.')
    : ident(column);
  if (!Number.isInteger(index) || index < 0) throw new Error(`Unsafe JSON array index: ${index}`);
  const parts = String(path).split('.');
  parts.forEach((p) => {
    if (!/^[A-Za-z0-9_]+$/.test(p)) throw new Error(`Unsafe JSON path segment: ${p}`);
  });

  if (engine === 'impala') {
    return raw(`get_json_object(${col}, '$[${index}].${parts.join('.')}')`);
  }
  return raw(`${col} #>> '{${index},${parts.join(',')}}'`);
}

/** Same, cast to a number so it can be aggregated. */
function jsonArrayNumber(column, index, path) {
  const extracted = lit(jsonArrayField(column, index, path));
  return engine === 'impala'
    ? raw(`CAST(${extracted} AS DOUBLE)`)
    : raw(`CAST(NULLIF(${extracted}, '') AS DOUBLE PRECISION)`);
}

/** Hour of day, 0-23. */
function hourOf(column) {
  const col = column.includes('.') ? column.split('.').map(ident).join('.') : ident(column);
  return raw(engine === 'impala' ? `hour(${col})` : `EXTRACT(HOUR FROM ${col})`);
}

/**
 * Hour from a text time column shaped 'HH:MM:SS'.
 *
 * visits.entry_time is stored as text, so the arrival hour has to come from the
 * string rather than from a timestamp. Both engines have substr() and accept INT.
 */
function hourFromTimeText(column) {
  const col = column.includes('.') ? column.split('.').map(ident).join('.') : ident(column);
  return raw(`CAST(substr(${col}, 1, 2) AS INT)`);
}

/** Truncate a timestamp to a date. */
function dayOf(column) {
  const col = column.includes('.') ? column.split('.').map(ident).join('.') : ident(column);
  return raw(engine === 'impala' ? `to_date(${col})` : `CAST(${col} AS DATE)`);
}

/** Day of week as an integer. Both engines count Sunday as 1 with this form. */
function dowOf(column) {
  const col = column.includes('.') ? column.split('.').map(ident).join('.') : ident(column);
  return raw(engine === 'impala' ? `dayofweek(${col})` : `EXTRACT(DOW FROM ${col}) + 1`);
}

/** Case-insensitive LIKE. `pattern` is rendered as a literal. */
function ilike(column, pattern) {
  const col = column.includes('.') ? column.split('.').map(ident).join('.') : ident(column);
  return raw(`lower(${col}) LIKE lower(${lit(pattern)})`);
}

/** Cast a JSON/text column to searchable text (for whole-document LIKE). */
function asText(column) {
  const col = column.includes('.') ? column.split('.').map(ident).join('.') : ident(column);
  return raw(engine === 'impala' ? `CAST(${col} AS STRING)` : `CAST(${col} AS TEXT)`);
}

/**
 * A cutoff timestamp, computed in JS rather than in SQL.
 * This is the single most important portability decision here.
 */
function daysAgo(days, from = new Date()) {
  return new Date(from.getTime() - days * 86_400_000);
}

/** Start of the current day, UTC. The process runs in UTC. */
function startOfToday(from = new Date()) {
  const d = new Date(from);
  d.setUTCHours(0, 0, 0, 0);
  return d;
}

/** The SQL text of a dialect fragment, when a string is needed rather than a marker. */
function text(fragment) {
  return lit(fragment);
}

module.exports = {
  use, current, jsonField, jsonNumber, jsonArrayField, jsonArrayNumber, hourOf, hourFromTimeText, dayOf, dowOf, ilike, asText,
  daysAgo, startOfToday, text,
};
