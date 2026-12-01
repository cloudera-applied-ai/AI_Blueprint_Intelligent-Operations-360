'use strict';

/**
 * Controllable clock.
 *
 * Reproducibility needs two things pinned: the random stream (src/lib/random.js)
 * and the reference instant. The original read `new Date()` directly in dozens of
 * places, so even with a fixed seed every timestamp differed between runs.
 *
 * Live simulation uses the real clock. The historical backfill pins a reference
 * instant so that the same seed plus the same reference date yields a
 * byte-identical dataset.
 */

let reference = null;

/** Pin the clock. Pass null to return to real time. */
function setReference(date) {
  reference = date ? new Date(date) : null;
  return reference;
}

function isFixed() {
  return reference !== null;
}

function getReference() {
  return reference;
}

/** Current instant — the pinned reference when set, otherwise real time. */
function now() {
  return reference ? new Date(reference.getTime()) : new Date();
}

/** Milliseconds since epoch, honouring the pin. */
function nowMs() {
  return reference ? reference.getTime() : Date.now();
}

module.exports = { setReference, getReference, isFixed, now, nowMs };
