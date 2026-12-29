// API response contracts (platform/api/src/contracts) and the portal's use of them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkTypeOnly, expectedFiles, HEADER } from '../sync-contracts.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const baseline = JSON.parse(readFileSync(join(root, 'scripts/tests/api-service-any.baseline.json'), 'utf8'));

/** `Observable<any>` return types in a source text (comments included: keep them out of comments). */
export function countObservableAny(text) {
  return (text.match(/Observable<any>/g) || []).length;
}

test('countObservableAny counts each occurrence', () => {
  assert.equal(countObservableAny('a(): Observable<any> {} b(): Observable<Foo> {} c(): Observable<any>'), 2);
  assert.equal(countObservableAny('Observable<any[]>'), 0);
});

test('api.service.ts never gains Observable<any> methods (ratchet)', () => {
  const count = countObservableAny(readFileSync(join(root, baseline.file), 'utf8'));
  assert.ok(count <= baseline.observableAny,
    `${baseline.file} has ${count} Observable<any>, above the baseline of ${baseline.observableAny}. ` +
    'Return a contract type (src/app/contracts) from the new method instead.');
  if (count < baseline.observableAny) {
    console.log(`api.service.ts is down to ${count} Observable<any>: lower observableAny in scripts/tests/api-service-any.baseline.json to ${count}.`);
  }
});

test('contract files are type-only and import only each other', () => {
  for (const [name, text] of expectedFiles()) {
    assert.deepEqual(checkTypeOnly(name, text.slice(HEADER.length)), [], name);
  }
});

test('checkTypeOnly rejects runtime code and outside imports', () => {
  assert.equal(checkTypeOnly('a.ts', "import type { X } from './b';\nexport interface A { x: X }").length, 0);
  assert.ok(checkTypeOnly('a.ts', "import { X } from './b';").length > 0, 'value import');
  assert.ok(checkTypeOnly('a.ts', "import type { E } from '../entities/E';").length > 0, 'outside import');
  assert.ok(checkTypeOnly('a.ts', 'export const x = 1;').length > 0, 'runtime value');
  assert.ok(checkTypeOnly('a.ts', 'export enum S { A = "a" }').length > 0, 'enum');
});

test('the portal copy of the contracts is up to date (node scripts/sync-contracts.mjs)', () => {
  const dir = join(root, 'platform/portal/src/app/contracts');
  const expected = expectedFiles();
  const present = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith('.ts')).sort() : [];
  assert.deepEqual(present, [...expected.keys()]);
  for (const [name, text] of expected) {
    assert.equal(readFileSync(join(dir, name), 'utf8').replace(/\r\n/g, '\n'), text, `${name} differs: run node scripts/sync-contracts.mjs`);
  }
});
