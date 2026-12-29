// Executes scripts/e2e/remote/platformctl-status.sh with a fake platformctl: the check passes only
// when `platformctl status` exits 0 and nothing the profile does not install shows as unhealthy.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../e2e/remote/platformctl-status.sh', import.meta.url));
const runChecks = fileURLToPath(new URL('../e2e/run-checks.sh', import.meta.url));
const posix = (p) => p.replace(/\\/g, '/');
const ESC = '\x1b';

function run(profile, output, code) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'e2e-status-'));
  const bin = path.join(dir, 'bin');
  mkdirSync(bin);
  writeFileSync(path.join(dir, 'out.txt'), output);
  const fake = `#!/usr/bin/env bash\n[ "$1" = status ] || { echo "unexpected: $*" >&2; exit 2; }\ncat "${posix(path.join(dir, 'out.txt'))}"\nexit ${code}\n`;
  writeFileSync(path.join(bin, 'platformctl'), fake);
  chmodSync(path.join(bin, 'platformctl'), 0o755);
  return spawnSync('bash', ['-c', 'PATH="$(cd "$1" && pwd):$PATH"; exec bash "$2" "$3"', '_', posix(bin), posix(script), profile], { encoding: 'utf8' });
}

const green = (s) => `${ESC}[32m  ✓ ${s}${ESC}[0m`;
const red = (s) => `${ESC}[31m  ✗ ${s}${ESC}[0m`;
const header = '\n  ■ Platform Health Check\n';

test('passes when every component is healthy', () => {
  const r = run('minimal', [header, green('K3s nodes'), green('Platform API'), green('Platform Portal'), green('Ingress NGINX'), '  · ArgoCD: not installed'].join('\n'), 0);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /OK: every installed component is healthy \(profile minimal\)/);
});

test('fails clearly when a component the minimal profile does not install shows as unhealthy', () => {
  const r = run('minimal', [header, green('K3s nodes'), green('Platform API'), red('ArgoCD'), 'Error: health check failed: unhealthy components: ArgoCD'].join('\n'), 1);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /'ArgoCD' shows as unhealthy, but the minimal profile does not install it/);
  assert.match(r.stdout, /platformctl status exited 1/);
});

test('on the full profile an unhealthy Argo CD is an installed component', () => {
  const r = run('full', [header, green('Platform API'), red('ArgoCD')].join('\n'), 1);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /'ArgoCD' is installed and unhealthy/);
});

test('fails when an installed component is unhealthy', () => {
  const r = run('minimal', [header, red('Platform API'), green('Platform Portal')].join('\n'), 1);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /'Platform API' is installed and unhealthy/);
});

test('fails on a non-zero exit even without a component line', () => {
  const r = run('minimal', [header, 'Error: cannot read the platform config'].join('\n'), 1);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /platformctl status exited 1/);
});

test('run-checks.sh gates the check behind PLATFORMCTL_STATUS_CHECK', () => {
  const src = readFileSync(runChecks, 'utf8');
  assert.match(src, /PLATFORMCTL_STATUS_CHECK/);
  assert.match(src, /check platformctl-status\s+bash -c .*remote\/platformctl-status\.sh/);
  assert.match(src, /skip platformctl-status /);
});
