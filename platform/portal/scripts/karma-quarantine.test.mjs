// Guard for karma-quarantine.txt: the list may only shrink.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { parseQuarantine, portalRoot, readQuarantine } from './karma-quarantine.mjs';

// Lower this when you take a spec out of quarantine. Never raise it: fix the spec instead.
const BASELINE = 2;

test('quarantine list does not grow past its baseline', () => {
  const specs = readQuarantine();
  assert.ok(specs.length <= BASELINE,
    `karma-quarantine.txt has ${specs.length} specs; the baseline is ${BASELINE}. Fix the new failing spec instead of quarantining it.`);
});

test('every quarantined spec exists and is listed once', () => {
  const specs = readQuarantine();
  assert.equal(new Set(specs).size, specs.length, 'duplicate entries in karma-quarantine.txt');
  for (const spec of specs) {
    assert.match(spec, /\.spec\.ts$/, `${spec} is not a spec file`);
    assert.ok(existsSync(join(portalRoot, spec)), `${spec} does not exist`);
  }
});

test('parser drops comments and blank lines', () => {
  assert.deepEqual(parseQuarantine('# head\n\nsrc/a.spec.ts  # why\r\n  src/b.spec.ts\n'), ['src/a.spec.ts', 'src/b.spec.ts']);
});
