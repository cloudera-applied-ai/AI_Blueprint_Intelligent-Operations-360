'use strict';

/**
 * Purchase line items and totals.
 *
 * Shared by the historical backfill and the live simulator so the two cannot
 * drift — they previously carried copies of this logic, and both had the same
 * two defects:
 *
 *   - A merchandise total summed each line's price once, ignoring quantity, so
 *     three hats cost the same as one and line-level revenue (price × quantity)
 *     came to roughly twice the transaction totals.
 *   - A food total was the restaurant's spend, drawn independently of the food
 *     lines, so the lines and the amount never agreed.
 *
 * Now a purchase's amount is always the sum of its lines, to the cent.
 */

const rng = require('../lib/random');
const { MERCHANDISE } = require('./constants');

const PAYMENT_METHODS = ['credit_card', 'debit_card', 'mobile_pay', 'cash', 'gift_card'];
const FOOD_ITEMS = ['burger', 'pizza', 'churros', 'ice cream', 'hot dog', 'nachos', 'pretzel', 'lemonade'];

/** Sum of price × quantity, computed in cents so it is exact to the cent. */
function totalOf(lines) {
  const cents = lines.reduce((sum, l) => sum + Math.round(l.price * 100) * l.quantity, 0);
  return cents / 100;
}

/**
 * One to three merchandise lines. `picked` is returned alongside the persisted
 * lines because the caller needs each item's weatherTrigger, which is a domain
 * attribute and not part of the stored line.
 */
function merchandiseLines() {
  const picked = rng.pickMany(MERCHANDISE, rng.int(1, 3));
  const lines = picked.map((i) => ({
    name: i.item,
    category: i.category,
    price: i.price,
    quantity: rng.int(1, 3),
  }));
  return { picked, lines };
}

/**
 * One to three food lines whose total matches the restaurant's spend.
 *
 * Relative prices and quantities are random; prices are then scaled so the
 * order costs what this restaurant's price band says it should. Rounding to the
 * cent leaves the total within a few cents of the target, and the purchase
 * amount is taken from the lines, never from the target.
 */
function foodLines(targetTotal) {
  const lines = rng.pickMany(FOOD_ITEMS, rng.int(1, 3)).map((name) => ({
    name,
    price: rng.float(4, 18),
    quantity: rng.int(1, 3),
  }));
  const baseTotal = lines.reduce((sum, l) => sum + l.price * l.quantity, 0);
  const scale = targetTotal > 0 && baseTotal > 0 ? targetTotal / baseTotal : 1;
  for (const l of lines) {
    l.price = Math.max(0.5, Number((l.price * scale).toFixed(2)));
  }
  return lines;
}

module.exports = { PAYMENT_METHODS, FOOD_ITEMS, totalOf, merchandiseLines, foodLines };
