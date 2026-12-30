// Runs scripts/bundle-image-cache.sh against a fake oras/cosign: the cache key
// changes exactly when the bundle's image tarball would, a verified entry is a
// hit, and a missing, unsigned or corrupt entry is a miss (never a failure).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../bundle-image-cache.sh', import.meta.url));
const buildBundle = fileURLToPath(new URL('../build-bundle.sh', import.meta.url));
const posix = (p) => p.replace(/\\/g, '/');

// Fake oras: a "registry" directory with one subdirectory per tag.
const FAKE_ORAS = String.raw`#!/usr/bin/env bash
set -euo pipefail
echo "oras $*" >> "$FAKE_LOG"
case "$1" in
  resolve)
    tag="\${2##*:}"
    [[ -d "$FAKE_REG/$tag" ]] || { echo "not found" >&2; exit 1; }
    printf 'sha256:%064d\n' 1 ;;
  pull)
    [[ "\${FAKE_PULL_FAIL:-0}" != 1 ]] || exit 1
    out="$4"; cp -R "$FAKE_REG/$(cat "$FAKE_REG/.last")"/. "$out"/ ;;
  push)
    tag="\${2##*:}"; shift 4
    mkdir -p "$FAKE_REG/$tag"; cp "$@" "$FAKE_REG/$tag/"; echo "$tag" > "$FAKE_REG/.last" ;;
  *) echo "unexpected oras call: $*" >&2; exit 1 ;;
esac
`;
const FAKE_COSIGN = String.raw`#!/usr/bin/env bash
echo "cosign $*" >> "$FAKE_LOG"
[[ "$1" != verify || "\${FAKE_UNSIGNED:-0}" != 1 ]]
`;

function setup() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'bundle-cache-'));
  const bin = path.join(dir, 'bin');
  const reg = path.join(dir, 'reg');
  mkdirSync(bin); mkdirSync(reg);
  for (const [name, body] of [['oras', FAKE_ORAS], ['cosign', FAKE_COSIGN]]) {
    writeFileSync(path.join(bin, name), body.replace(/\\\$\{/g, '${'));
    chmodSync(path.join(bin, name), 0o755);
  }
  const images = path.join(dir, 'images.txt');
  writeFileSync(images, '# header\nquay.io/b/b:1\ndocker.io/a/a:2\n');
  return { dir, bin, reg, images, log: path.join(dir, 'log') };
}

function run(ctx, args, extra = {}) {
  return spawnSync('bash', ['-c', 'PATH="$(cd "$1" && pwd):$PATH"; shift; exec bash "$@"', '_', posix(ctx.bin), posix(script), ...args], {
    encoding: 'utf8',
    env: { ...process.env, GITHUB_OUTPUT: '', IMAGES_TXT: posix(ctx.images), FAKE_LOG: posix(ctx.log), FAKE_REG: posix(ctx.reg), ...extra },
  });
}
const key = (ctx, arch, extra) => {
  const r = run(ctx, ['key', arch], extra);
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
};

test('key: stable across comments and order; changes with images, arch, zstd level and groups', () => {
  const ctx = setup();
  const base = key(ctx, 'amd64');
  assert.match(base, /^amd64-[a-f0-9]{24}$/);
  writeFileSync(ctx.images, '# other header\n\ndocker.io/a/a:2   \nquay.io/b/b:1\n');
  assert.equal(key(ctx, 'amd64'), base, 'comments, blank lines and order do not matter');
  assert.notEqual(key(ctx, 'arm64').slice(6), base.slice(6), 'arch is part of the key');
  assert.notEqual(key(ctx, 'amd64', { ZSTD_LEVEL: '10' }), base);
  assert.notEqual(key(ctx, 'amd64', { IMAGE_GROUPS: '8' }), base);
  assert.notEqual(key(ctx, 'amd64', { ALLOW_MISSING_ARCH: '1' }), base);
  writeFileSync(ctx.images, 'quay.io/b/b:1\ndocker.io/a/a:3\n');
  assert.notEqual(key(ctx, 'amd64'), base, 'an image bump changes the key');
  assert.equal(run(ctx, ['key', 'riscv64']).status, 1);
});

test('build-bundle.sh and the cache use the same default zstd level', () => {
  const level = (f) => /ZSTD_LEVEL="\$\{ZSTD_LEVEL:-(\d+)\}"/.exec(readFileSync(f, 'utf8'))?.[1];
  assert.equal(level(buildBundle), level(script));
  assert.equal(level(script), '4');
});

function exported(ctx) {
  const out = path.join(ctx.dir, 'export');
  mkdirSync(out, { recursive: true });
  writeFileSync(path.join(out, 'platform-images-amd64.tar.zst'), 'tarball');
  writeFileSync(path.join(out, 'images.list'), 'docker.io/a/a:2\nquay.io/b/b:1\n');
  return out;
}

test('save then restore is a verified hit; signs and verifies when cosign is configured', () => {
  const ctx = setup();
  const env = { BUNDLE_IMAGE_CACHE: 'ghcr.io/o/cache', COSIGN_IDENTITY_REGEXP: '^https://github.com/o/r/' };
  let r = run(ctx, ['save', 'amd64', posix(exported(ctx))], env);
  assert.equal(r.status, 0, r.stderr);
  const tag = key(ctx, 'amd64');
  assert.ok(existsSync(path.join(ctx.reg, tag, 'SHA256SUMS')));
  assert.match(readFileSync(ctx.log, 'utf8'), /cosign sign --yes ghcr.io\/o\/cache@sha256:/);
  const into = path.join(ctx.dir, 'restore');
  r = run(ctx, ['restore', 'amd64', posix(into)], env);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^hit=true$/m);
  assert.equal(readFileSync(path.join(into, 'platform-images-amd64.tar.zst'), 'utf8'), 'tarball');
  assert.match(readFileSync(ctx.log, 'utf8'), /cosign verify --certificate-identity-regexp/);
});

test('restore misses (exit 0) on no entry, no signature, a failed pull, a corrupt entry or no cache configured', () => {
  const ctx = setup();
  const env = { BUNDLE_IMAGE_CACHE: 'ghcr.io/o/cache' };
  const into = posix(path.join(ctx.dir, 'restore'));
  let r = run(ctx, ['restore', 'amd64', into], env);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^hit=false$/m, 'no entry');

  assert.equal(run(ctx, ['save', 'amd64', posix(exported(ctx))], env).status, 0);
  r = run(ctx, ['restore', 'amd64', into], { ...env, COSIGN_IDENTITY_REGEXP: 'x', FAKE_UNSIGNED: '1' });
  assert.match(r.stdout, /^hit=false$/m, 'unsigned');
  r = run(ctx, ['restore', 'amd64', into], { ...env, FAKE_PULL_FAIL: '1' });
  assert.match(r.stdout, /^hit=false$/m, 'pull failed');

  writeFileSync(path.join(ctx.reg, key(ctx, 'amd64'), 'platform-images-amd64.tar.zst'), 'tampered');
  r = run(ctx, ['restore', 'amd64', into], env);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /^hit=false$/m, 'checksum mismatch');
  assert.ok(!existsSync(path.join(ctx.dir, 'restore', 'platform-images-amd64.tar.zst')), 'a bad entry is removed');

  r = run(ctx, ['restore', 'amd64', into]);
  assert.match(r.stdout, /^hit=false$/m, 'no cache configured');
});

test('save refuses an export without images.list', () => {
  const ctx = setup();
  const out = exported(ctx);
  writeFileSync(path.join(out, 'images.list'), '');
  const r = run(ctx, ['save', 'amd64', posix(out)], { BUNDLE_IMAGE_CACHE: 'ghcr.io/o/cache' });
  assert.notEqual(r.status, 0);
});
