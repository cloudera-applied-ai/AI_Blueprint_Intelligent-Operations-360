'use strict';

/** Shared shaping helpers for analytics results. */

function round2(v) {
  return v == null ? 0 : Math.round(Number(v) * 100) / 100;
}

function round1(v) {
  return v == null ? 0 : Math.round(Number(v) * 10) / 10;
}

function num(v, fallback = 0) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

/** Normalise a day value from either engine to 'YYYY-MM-DD'. */
function asDay(v) {
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  return String(v).slice(0, 10);
}

/** Period-over-period change, with a direction the UI can colour. */
function delta(current, previous) {
  const c = num(current);
  const p = num(previous);
  // A move from zero has no meaningful percentage; report 100% rather than
  // Infinity, which serialises to null in JSON and breaks the chart.
  const change = p === 0 ? (c === 0 ? 0 : 100) : ((c - p) / p) * 100;
  return {
    current: round2(c),
    previous: round2(p),
    changePercent: round1(change),
    direction: change > 1 ? 'up' : change < -1 ? 'down' : 'flat',
  };
}

/** Clamp a 0-1 score and round it for display. */
function score(v) {
  return Math.max(0, Math.min(1, Number(v) || 0));
}

module.exports = { round1, round2, num, asDay, delta, score };
