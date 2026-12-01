'use strict';

/**
 * Seeded randomness.
 *
 * The original called faker.seed() in one script but used bare Math.random() in
 * 168 places across the generator files. Math.random() cannot be seeded, so a
 * "seeded" run was never actually reproducible — the user ids matched but every
 * sensor reading, anomaly, sentiment roll and cruise event differed.
 *
 * Everything random in this service goes through here. Seeding this module also
 * seeds faker, so one call fixes both sources.
 */

const { faker } = require('@faker-js/faker');

/** mulberry32 — small, fast, good enough for synthetic data, and fully deterministic. */
function mulberry32(a) {
  let t = a >>> 0;
  return function next() {
    t = (t + 0x6d2b79f5) >>> 0;
    let r = Math.imul(t ^ (t >>> 15), 1 | t);
    r = (r + Math.imul(r ^ (r >>> 7), 61 | r)) ^ r;
    return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
  };
}

let impl = Math.random;
let currentSeed = null;

/**
 * Seed the generator. Pass null for a non-reproducible run (uses Math.random).
 * Returns the seed actually in effect.
 */
function seed(value) {
  if (value === null || value === undefined) {
    impl = Math.random;
    currentSeed = null;
    // faker still needs *a* seed or it uses its own internal entropy; leaving it
    // unseeded is the honest behaviour for an explicitly unseeded run.
    return null;
  }
  const n = Number(value) >>> 0;
  impl = mulberry32(n);
  faker.seed(n);
  currentSeed = n;
  return n;
}

function getSeed() {
  return currentSeed;
}

/** Uniform [0, 1). Drop-in replacement for Math.random(). */
function random() {
  return impl();
}

/** Integer in [min, max] inclusive. */
function int(min, max) {
  return Math.floor(random() * (max - min + 1)) + min;
}

/** Float in [min, max). */
function float(min, max) {
  return random() * (max - min) + min;
}

/** Uniform choice from an array. */
function pick(arr) {
  if (!arr || arr.length === 0) return undefined;
  return arr[Math.floor(random() * arr.length)];
}

/** n distinct choices (or fewer if the array is shorter). */
function pickMany(arr, n) {
  const copy = [...arr];
  const out = [];
  while (out.length < n && copy.length) {
    out.push(copy.splice(Math.floor(random() * copy.length), 1)[0]);
  }
  return out;
}

/** True with probability p. */
function chance(p) {
  return random() < p;
}

/**
 * Weighted choice. `weighted([['a',0.7],['b',0.3]])`.
 * Weights need not sum to 1.
 */
function weighted(pairs) {
  const total = pairs.reduce((s, [, w]) => s + w, 0);
  let r = random() * total;
  for (const [value, w] of pairs) {
    r -= w;
    if (r <= 0) return value;
  }
  return pairs[pairs.length - 1][0];
}

/** Approximately normal via sum of uniforms, clamped. Used for sensor noise. */
function gaussian(mean = 0, stdDev = 1) {
  // Box-Muller, drawing both uniforms from the seeded stream.
  let u = 0;
  let v = 0;
  while (u === 0) u = random();
  while (v === 0) v = random();
  return mean + stdDev * Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

module.exports = {
  seed, getSeed, random, int, float, pick, pickMany, chance, weighted, gaussian, faker,
};
