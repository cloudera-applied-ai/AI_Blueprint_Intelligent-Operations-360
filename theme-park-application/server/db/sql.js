'use strict';

/**
 * Safe SQL value rendering.
 *
 * Impala over HiveServer2 does not support server-side parameter binding the way
 * `pg` does — statements are sent as text. Rather than interpolate freely, every
 * value goes through here, which accepts only types it can render unambiguously
 * and rejects anything else.
 *
 * Analytics parameters are all internal (periods, limits, ids, dates), so a
 * strict allowlist costs nothing and removes the injection surface that string
 * interpolation would otherwise create.
 */

const IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

// Reject C0 controls and DEL in string literals rather than trying to escape them.
// eslint-disable-next-line no-control-regex -- matching control characters is the point
const CONTROL_RE = new RegExp('[\\u0000-\\u001f\\u007f]');

/**
 * Marker for a fragment that is already trusted SQL.
 *
 * Only two things may be wrapped in raw(): output from server/db/dialect.js, and
 * identifiers that have been through ident(). Anything derived from a request
 * must go through lit() instead. Keeping the escape hatch explicit and narrow is
 * what makes the rest of this layer worth having.
 */
const RAW = Symbol('raw-sql');

function raw(fragment) {
  if (typeof fragment !== 'string') throw new Error('raw() expects a string');
  return { [RAW]: fragment };
}

function isRaw(value) {
  return Boolean(value) && typeof value === 'object' && RAW in value;
}

/** Render a literal. Throws on anything it cannot render safely. */
function lit(value) {
  if (isRaw(value)) return value[RAW];

  if (value === null || value === undefined) return 'NULL';

  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error(`Non-finite number in SQL: ${value}`);
    return String(value);
  }

  if (typeof value === 'boolean') return value ? 'TRUE' : 'FALSE';

  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) throw new Error('Invalid Date in SQL');
    // Both engines accept this form.
    const iso = value.toISOString().replace('T', ' ').replace('Z', '');
    return `CAST('${iso}' AS TIMESTAMP)`;
  }

  if (typeof value === 'string') {
    if (CONTROL_RE.test(value)) throw new Error('Control character in SQL string');
    return `'${value.replace(/'/g, "''")}'`;
  }

  if (Array.isArray(value)) {
    if (value.length === 0) throw new Error('Empty array cannot be rendered as an IN list');
    return `(${value.map(lit).join(', ')})`;
  }

  throw new Error(`Cannot render ${typeof value} as a SQL literal`);
}

/** Validate an identifier (table, column). Never interpolate one unchecked. */
function ident(name) {
  if (!IDENT_RE.test(name)) throw new Error(`Unsafe SQL identifier: ${name}`);
  return name;
}

/** Clamp a LIMIT to a sane range. */
function limit(value, fallback = 100, max = 10000) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(Math.floor(n), max);
}

/**
 * Tagged template: sql`SELECT ... WHERE x = ${value}`.
 * Interpolations go through lit(); the static parts are trusted.
 */
function sql(strings, ...values) {
  return strings.reduce(
    (acc, part, i) => acc + part + (i < values.length ? lit(values[i]) : ''),
    '',
  );
}

/** Period name -> window, shared by every analytics query. */
const PERIODS = {
  today: { days: 1, label: 'today' },
  week: { days: 7, label: 'last 7 days' },
  month: { days: 30, label: 'last 30 days' },
  quarter: { days: 90, label: 'last 90 days' },
  year: { days: 365, label: 'last 365 days' },
};

function periodDays(period) {
  const key = String(period || 'today').toLowerCase();
  const p = PERIODS[key];
  if (!p) {
    throw Object.assign(new Error(`Unknown period "${period}"`), {
      code: 'BAD_PERIOD',
      valid: Object.keys(PERIODS),
    });
  }
  return p.days;
}

module.exports = { lit, ident, limit, sql, raw, isRaw, PERIODS, periodDays };
