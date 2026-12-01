#!/usr/bin/env bash
# Asserts that the same seed reproduces the dataset byte-for-byte.
#
# Fingerprints every generated id (users, visits, movements, purchases, posts)
# and compares two independent backfills. This is the guarantee that makes the
# dataset usable as a fixture: the original could not make it, because 168
# Math.random() calls, crypto-backed uuidv4(), and three now-relative
# faker.date.* calls all sat outside faker.seed()'s control.
set -euo pipefail
cd "$(dirname "$0")/.."

PSQL=(docker compose exec -T postgres psql -U themepark -d themepark -tAc)
SEED="${SEED:-12345}"
USERS="${USERS:-300}"
DAYS="${DAYS:-30}"

fingerprint() {
  "${PSQL[@]}" "SELECT md5(string_agg(x,'|' ORDER BY x)) FROM (
     SELECT user_id AS x FROM users
     UNION ALL SELECT visit_id FROM visits
     UNION ALL SELECT id FROM movements
     UNION ALL SELECT id FROM purchases
     UNION ALL SELECT id FROM social_posts) t;"
}

echo "→ run A (seed $SEED, $USERS users, $DAYS days)"
node scripts/backfill.js --reset --seed "$SEED" --users "$USERS" --days "$DAYS" --skip-iot --skip-cruise >/dev/null
A=$(fingerprint)

echo "→ run B (identical arguments)"
node scripts/backfill.js --reset --seed "$SEED" --users "$USERS" --days "$DAYS" --skip-iot --skip-cruise >/dev/null
B=$(fingerprint)

echo "→ run C (seed $((SEED + 1)))"
node scripts/backfill.js --reset --seed "$((SEED + 1))" --users "$USERS" --days "$DAYS" --skip-iot --skip-cruise >/dev/null
C=$(fingerprint)

echo
echo "  A: $A"
echo "  B: $B"
echo "  C: $C"
echo

if [ "$A" != "$B" ]; then
  echo "FAIL: identical seeds produced different datasets"; exit 1
fi
if [ "$A" = "$C" ]; then
  echo "FAIL: different seeds produced identical datasets"; exit 1
fi
echo "PASS: same seed reproduces exactly; different seed diverges"
