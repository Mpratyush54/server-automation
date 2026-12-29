// node --test scripts/tests/lint-banned-patterns.test.mjs
//
// The banned-pattern linter: what each rule matches, that the baseline only shrinks, and
// that the repository is within its baseline today.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  REPO, RULES, compare, countsOf, findMatches, growth, readBaseline, ruleAppliesTo, scan, shrink,
} from '../lint-banned-patterns.mjs';

const rule = (id) => RULES.find((r) => r.id === id);
const lines = (id, src) => findMatches(rule(id), src).map((m) => m.line);

test('math-random: flags made-up values, allows ids, keys, jitter and backoff', () => {
  assert.deepEqual(lines('math-random', 'const cpu = Math.random() * 100;'), [1]);
  assert.deepEqual(lines('math-random', 'value: Math.round(Math.random() * 10),'), [1]);
  assert.deepEqual(lines('math-random', 'const delay = base * 2 ** n + Math.random() * jitterMs;'), []);
  assert.deepEqual(lines('math-random', 'const backoffMs = Math.random() * 500;'), []);
  assert.deepEqual(lines('math-random', 'const requestId = `${Date.now()}-${Math.random()}`;'), []);
  assert.deepEqual(lines('math-random', 'const key = `x/${Math.random().toString(36)}`;'), []);
  assert.deepEqual(lines('math-random', '// never use Math.random() for data'), []);
});

test('empty-catch: flags empty blocks and no-op promise catches, allows commented ones', () => {
  assert.deepEqual(lines('empty-catch', 'try { a(); } catch {}'), [1]);
  assert.deepEqual(lines('empty-catch', 'try { a(); } catch (e) {\n}\n'), [1]);
  assert.deepEqual(lines('empty-catch', 'x();\nfetch(u).catch(() => {});'), [2]);
  assert.deepEqual(lines('empty-catch', 'p.catch((_) => {  })'), [1]);
  assert.deepEqual(lines('empty-catch', 'p.catch(err => {})'), [1]);
  assert.deepEqual(lines('empty-catch', 'try { a(); } catch { /* telemetry must never break the app */ }'), []);
  assert.deepEqual(lines('empty-catch', 'p.catch((e) => console.warn(e));'), []);
  assert.deepEqual(lines('empty-catch', 'try { a(); } catch (e) { log(e); }'), []);
});

test('env-write: flags assignments, not comparisons or reads', () => {
  assert.deepEqual(lines('env-write', "process.env.JWT_SECRET = next;"), [1]);
  assert.deepEqual(lines('env-write', "process.env['REDIS_PASSWORD'] = pw;"), [1]);
  assert.deepEqual(lines('env-write', "if (process.env.NODE_ENV === 'test') {}"), []);
  assert.deepEqual(lines('env-write', "const x = process.env.FOO == 'a';"), []);
  assert.deepEqual(lines('env-write', 'const secret = process.env.JWT_SECRET;'), []);
});

test('snapshot-params: flags snapshot params reads', () => {
  assert.deepEqual(lines('snapshot-params', "const id = this.route.snapshot.paramMap.get('id');"), [1]);
  assert.deepEqual(lines('snapshot-params', 'const { id } = this.route.snapshot.params;'), [1]);
  assert.deepEqual(lines('snapshot-params', "this.route.paramMap.subscribe(p => p.get('id'));"), []);
});

test('rule scopes: tests, config/ and the rotate/recover files are out of scope', () => {
  assert.equal(ruleAppliesTo(rule('math-random'), 'platform/api/src/routes/metrics.ts'), true);
  assert.equal(ruleAppliesTo(rule('math-random'), 'platform/portal/src/app/x/x.component.spec.ts'), false);
  assert.equal(ruleAppliesTo(rule('math-random'), 'platform/portal/src/main.ts'), false);
  assert.equal(ruleAppliesTo(rule('env-write'), 'platform/api/src/config/security-env.ts'), false);
  assert.equal(ruleAppliesTo(rule('env-write'), 'platform/api/src/lib/secret-rotate.ts'), false);
  assert.equal(ruleAppliesTo(rule('env-write'), 'platform/api/src/lib/credential-recover.ts'), false);
  assert.equal(ruleAppliesTo(rule('env-write'), 'platform/api/src/lib/other.ts'), true);
  assert.equal(ruleAppliesTo(rule('snapshot-params'), 'platform/portal/src/app/pages/a/a.component.ts'), true);
  assert.equal(ruleAppliesTo(rule('snapshot-params'), 'platform/portal/src/app/services/a.service.ts'), false);
  assert.equal(ruleAppliesTo(rule('empty-catch'), 'sdk-react/src/error-boundary.tsx'), true);
});

test('compare: a new match fails, fewer matches is an improvement', () => {
  const found = { 'empty-catch': { 'a.ts': [{ line: 1 }, { line: 2 }], 'b.ts': [{ line: 3 }] } };
  const { failures, improvements } = compare(found, { 'empty-catch': { 'a.ts': 2, 'b.ts': 2 } }, [rule('empty-catch')]);
  assert.deepEqual(failures, []);
  assert.deepEqual(improvements.map((i) => i.file), ['b.ts']);
  const over = compare(found, { 'empty-catch': { 'a.ts': 1 } }, [rule('empty-catch')]);
  assert.deepEqual(over.failures.map((f) => [f.file, f.count, f.baseline]), [['a.ts', 2, 1], ['b.ts', 1, 0]]);
});

test('the baseline can only shrink', () => {
  assert.deepEqual(shrink({ 'empty-catch': { 'a.ts': 3, 'gone.ts': 1 } }, { 'empty-catch': { 'a.ts': 5, 'new.ts': 2 } })['empty-catch'], { 'a.ts': 3 });
  assert.deepEqual(shrink({ 'empty-catch': { 'a.ts': 3 } }, { 'empty-catch': { 'a.ts': 1 } })['empty-catch'], { 'a.ts': 1 });
  assert.deepEqual(growth({ r: { 'a.ts': 2 } }, { r: { 'a.ts': 2, 'b.ts': 1 } }), [{ rule: 'r', file: 'b.ts', before: 0, after: 1 }]);
  assert.deepEqual(growth({ r: { 'a.ts': 2 } }, { r: { 'a.ts': 1 } }), []);
});

test('baseline file lists only known rules and existing files', () => {
  const baseline = readBaseline();
  const ids = new Set(RULES.map((r) => r.id));
  for (const [id, files] of Object.entries(baseline)) {
    assert.ok(ids.has(id), `unknown rule ${id} in the baseline`);
    for (const [file, count] of Object.entries(files)) {
      assert.ok(Number.isInteger(count) && count > 0, `${id}/${file}: count must be a positive integer`);
      assert.ok(existsSync(join(REPO, file)), `${id}/${file}: file does not exist; run --update`);
    }
  }
});

test('the repository is within its baseline', () => {
  const found = scan();
  const { failures } = compare(found, readBaseline());
  assert.deepEqual(failures.map((f) => `${f.rule} ${f.file}: ${f.count} > ${f.baseline}`), []);
  assert.ok(Object.keys(countsOf(found)).length === RULES.length);
});
