// scripts/kubectl-image-key.sh: the prebuilt kubectl image tag changes exactly
// when the kubectl-source stage of platform/api/Dockerfile changes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../kubectl-image-key.sh', import.meta.url));
const dockerfile = fileURLToPath(new URL('../../platform/api/Dockerfile', import.meta.url));
const posix = (p) => p.replace(/\\/g, '/');
const original = readFileSync(dockerfile, 'utf8').replace(/\r\n/g, '\n');

function key(text) {
  const f = path.join(mkdtempSync(path.join(os.tmpdir(), 'kubectl-key-')), 'Dockerfile');
  writeFileSync(f, text);
  const r = spawnSync('bash', [posix(script), posix(f)], { encoding: 'utf8' });
  return r.status === 0 ? r.stdout.trim() : null;
}

test('the API Dockerfile has a kubectl-source stage with a pinned version', () => {
  const k = key(original);
  const version = /^ARG KUBECTL_VERSION=(v\d+\.\d+\.\d+)\s*$/m.exec(original)[1];
  assert.match(k, new RegExp(`^${version.replace(/\./g, '\\.')}-[a-f0-9]{12}$`));
  assert.equal(key(original.replace(/\n/g, '\r\n')), k, 'line endings do not matter');
});

test('the tag changes with the kubectl-source stage only', () => {
  const k = key(original);
  assert.notEqual(key(original.replace(/^ARG GO_X_NET_VERSION=.*$/m, 'ARG GO_X_NET_VERSION=v9.9.9')), k);
  assert.notEqual(key(original.replace('golang:1.26.12 AS kubectl-source', 'golang:1.27.0 AS kubectl-source')), k);
  const bump = key(original.replace(/^ARG KUBECTL_VERSION=v\d+\.\d+\.\d+$/m, 'ARG KUBECTL_VERSION=v1.99.0'));
  assert.match(bump, /^v1\.99\.0-/);
  // Other stages do not change it.
  assert.equal(key(original.replace('apk add --no-cache postgresql18-client', 'apk add --no-cache postgresql19-client')), k);
  assert.equal(key(original.replace('RUN npm run build', 'RUN npm run build && true')), k);
});

test('the runtime copies kubectl from the selectable stage', () => {
  assert.match(original, /^ARG KUBECTL_SOURCE=source$/m);
  assert.match(original, /^FROM kubectl-\$\{KUBECTL_SOURCE\} AS kubectl$/m);
  assert.match(original, /^FROM \$\{KUBECTL_IMAGE\} AS kubectl-prebuilt$/m);
  assert.match(original, /^COPY --from=kubectl \/out\/kubectl \/usr\/local\/bin\/kubectl$/m);
  assert.match(original, /^FROM scratch AS kubectl-dist\nCOPY --from=kubectl-source \/out\/kubectl \/out\/kubectl$/m);
});

test('no kubectl-source stage or version is an error', () => {
  assert.equal(key(original.replace(' AS kubectl-source', ' AS other')), null);
  assert.equal(key(original.replace(/^ARG KUBECTL_VERSION=.*$/m, '')), null);
});
