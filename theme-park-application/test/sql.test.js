require('../server/config');
const { lit, ident, limit, sql, raw, periodDays } = require('../server/db/sql');
const d = require('../server/db/dialect');

let pass = 0, fail = 0;
const check = (n, c, e = '') => { c ? (pass++, console.log(`  ok   ${n}`)) : (fail++, console.log(`  FAIL ${n} ${e}`)); };
const throws = (n, fn) => { try { fn(); fail++; console.log(`  FAIL ${n} (did not throw)`); } catch { pass++; console.log(`  ok   ${n}`); } };

console.log('\nSQL safety');
check('number', lit(42) === '42');
check('boolean', lit(true) === 'TRUE');
check('null', lit(null) === 'NULL');
check('undefined is NULL', lit(undefined) === 'NULL');
check("single quotes doubled", lit("O'Brien") === "'O''Brien'");
check('injection attempt is neutralised',
  lit("'; DROP TABLE users; --") === "'''; DROP TABLE users; --'");
check('array becomes an IN list', lit(['a', 'b']) === "('a', 'b')");
check('date renders portably', lit(new Date('2026-06-15T12:00:00Z')) === "CAST('2026-06-15 12:00:00.000' AS TIMESTAMP)");

throws('object is rejected', () => lit({ a: 1 }));
throws('function is rejected', () => lit(() => {}));
throws('NaN is rejected', () => lit(NaN));
throws('Infinity is rejected', () => lit(Infinity));
throws('invalid date is rejected', () => lit(new Date('nope')));
throws('empty array is rejected', () => lit([]));
throws('control character is rejected', () => lit(`a${String.fromCharCode(0)}b`));
throws('DEL character is rejected', () => lit(`a${String.fromCharCode(127)}b`));

console.log('\nIdentifiers');
check('plain identifier', ident('user_id') === 'user_id');
throws('semicolon rejected', () => ident('users; DROP TABLE x'));
throws('space rejected', () => ident('user id'));
throws('quote rejected', () => ident("users'"));
throws('leading digit rejected', () => ident('1users'));

console.log('\nLimits');
check('clamps above max', limit(99999, 100, 1000) === 1000);
check('falls back on negative', limit(-5, 100) === 100);
check('falls back on garbage', limit('abc', 100) === 100);
check('floors a float', limit(10.9, 100) === 10);

console.log('\nTemplates');
check('interpolates values safely',
  sql`WHERE a = ${1} AND b = ${"x'y"}` === "WHERE a = 1 AND b = 'x''y'");
check('raw passes through', sql`SELECT ${raw('COUNT(*)')} FROM t` === 'SELECT COUNT(*) FROM t');
throws('raw rejects non-strings', () => raw({ evil: true }));

console.log('\nPeriods');
check('week is 7 days', periodDays('week') === 7);
check('defaults to today', periodDays(undefined) === 1);
check('case-insensitive', periodDays('WEEK') === 7);
throws('unknown period rejected', () => periodDays('decade'));

console.log('\nDialect portability');
for (const engine of ['postgres', 'impala']) {
  d.use(engine);
  const json = sql`${d.jsonField('personal_info', 'firstName')}`;
  const hour = sql`${d.hourOf('ts')}`;
  const day = sql`${d.dayOf('ts')}`;
  check(`${engine}: json extraction is engine-specific`,
    engine === 'impala' ? json.includes('get_json_object') : json.includes('#>>'), json);
  check(`${engine}: hour extraction is engine-specific`,
    engine === 'impala' ? hour === 'hour(ts)' : hour.includes('EXTRACT'), hour);
  check(`${engine}: day truncation is engine-specific`,
    engine === 'impala' ? day.includes('to_date') : day.includes('AS DATE'), day);
  check(`${engine}: ilike has no ILIKE keyword`,
    !sql`${d.ilike('area', '%x%')}`.includes('ILIKE'));
  check(`${engine}: hourFromTimeText uses substr`,
    sql`${d.hourFromTimeText('entry_time')}`.includes('substr'));
  const element = sql`${d.jsonArrayField('items', 2, 'name')}`;
  check(`${engine}: json array element extraction is engine-specific`,
    engine === 'impala'
      ? element === "get_json_object(items, '$[2].name')"
      : element === "items #>> '{2,name}'", element);
  check(`${engine}: json array numbers are cast`,
    sql`${d.jsonArrayNumber('items', 0, 'price')}`.startsWith('CAST('));
}
d.use('postgres');
throws('unknown dialect rejected', () => d.use('oracle'));
throws('unsafe json path rejected', () => d.jsonField('personal_info', "a'; DROP"));
throws('unsafe json array path rejected', () => d.jsonArrayField('items', 0, "a'; DROP"));
throws('negative json array index rejected', () => d.jsonArrayField('items', -1, 'name'));
throws('non-integer json array index rejected', () => d.jsonArrayField('items', '0; DROP', 'name'));

console.log('\nCutoffs are computed in JS, not SQL');
const cutoff = d.daysAgo(7, new Date('2026-06-15T00:00:00Z'));
check('daysAgo subtracts days', cutoff.toISOString().startsWith('2026-06-08'));
check('no interval syntax in the rendered literal', !lit(cutoff).includes('INTERVAL'));

console.log(`\n${pass} passed, ${fail} failed\n`);
process.exit(fail === 0 ? 0 : 1);
