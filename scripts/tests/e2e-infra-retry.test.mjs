// Infrastructure-failure retry of the e2e provision step: the classification in
// scripts/e2e/lib.sh, and scripts/e2e/provision.sh against a fake ssh/scp/aws
// (a dropped SSH session or a rate limit is retried once; a real provision
// failure is not; a spot interruption replaces the VM). No VM or AWS access.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const lib = fileURLToPath(new URL('../e2e/lib.sh', import.meta.url));
const provision = fileURLToPath(new URL('../e2e/provision.sh', import.meta.url));
const posix = (p) => p.replace(/\\/g, '/');

function classify(rc, logText, state = '') {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'e2e-infra-'));
  const log = path.join(dir, 'attempt.log');
  writeFileSync(log, logText);
  const r = spawnSync('bash', ['-c', 'source "$1"; infra_failure "$2" "$3" "$4"', '_', posix(lib), String(rc), posix(log), state], {
    encoding: 'utf8', env: { ...process.env, E2E_WORK: posix(path.join(dir, 'work')), GITHUB_ACTIONS: '' },
  });
  return r.status === 0 ? r.stdout.trim() : null;
}

test('infra_failure: SSH drops, rate limits and spot interruptions are infrastructure', () => {
  assert.equal(classify(255, 'Connection to 203.0.113.9 closed by remote host.\n'), 'ssh');
  assert.equal(classify(255, 'client_loop: send disconnect: Broken pipe\n'), 'ssh');
  assert.equal(classify(255, 'ssh: connect to host 203.0.113.9 port 22: Connection refused\n'), 'ssh');
  assert.equal(classify(1, 'pull ecr-public.aws.com/docker/library/redis: toomanyrequests: Data limit exceeded\n'), 'rate-limit');
  assert.equal(classify(255, 'anything', 'terminated'), 'spot-reclaim');
  assert.equal(classify(255, 'anything', 'shutting-down'), 'spot-reclaim');
});

test('infra_failure: real failures are not retried', () => {
  assert.equal(classify(1, 'Error: platform: exit status 1 (see /var/log/platformctl/platform.log)\n'), null);
  assert.equal(classify(1, 'Connection to host closed by remote host.\n'), null, 'only ssh exit 255 counts as an SSH drop');
  assert.equal(classify(255, 'Permission denied (publickey).\n'), null);
  assert.equal(classify(255, 'Host key verification failed.\n', 'running'), null);
  assert.equal(classify(0, 'closed by remote host'), null);
});

// Fake ssh: the provision command fails according to FAKE_PLAN (one entry per
// attempt: "drop", "fail", "ratelimit" or "ok"); every other command succeeds.
const FAKE_SSH = String.raw`#!/usr/bin/env bash
cmd="\${@: -1}"
if [[ "$cmd" == *"platformctl provision --auto"* ]]; then
  n=$(cat "$FAKE_DIR/attempts" 2>/dev/null || echo 0); n=$((n + 1)); echo "$n" > "$FAKE_DIR/attempts"
  echo "$cmd" >> "$FAKE_DIR/provision-calls"
  what=$(echo "$FAKE_PLAN" | cut -d, -f"$n")
  case "$what" in
    drop) echo "Connection to 203.0.113.9 closed by remote host." >&2; exit 255 ;;
    fail) echo "Error: platform: exit status 1" ; exit 1 ;;
    ratelimit) echo "toomanyrequests: Data limit exceeded"; exit 1 ;;
    *) echo "provision ok"; exit 0 ;;
  esac
fi
[[ "$cmd" == *"cat > /root/platform-e2e.env"* ]] && cat > /dev/null
[[ "$cmd" == *"platformctl version"* ]] && echo "platformctl e2e"
exit 0
`;
const FAKE_AWS = String.raw`#!/usr/bin/env bash
echo "aws $*" >> "$FAKE_DIR/aws-calls"
case "$*" in
  *"State.Name"*) echo "\${FAKE_STATE:-running}" ;;
  "ec2 terminate-instances"*) echo '{}' ;;
  "ec2 run-instances"*) echo i-0fedcba987654321f ;;
  "ec2 wait"*) ;;
  *"PublicIpAddress"*) echo 203.0.113.77 ;;
  *) echo "unexpected aws call: $*" >&2; exit 1 ;;
esac
`;

function setupProvision() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'e2e-prov-'));
  const bin = path.join(dir, 'bin');
  const work = path.join(dir, 'work');
  mkdirSync(bin); mkdirSync(work);
  for (const [name, body] of [['ssh', FAKE_SSH], ['scp', '#!/usr/bin/env bash\nexit 0\n'], ['aws', FAKE_AWS], ['sleep', '#!/usr/bin/env bash\nexit 0\n']]) {
    writeFileSync(path.join(bin, name), body.replace(/\\\$\{/g, '${'));
    chmodSync(path.join(bin, name), 0o755);
  }
  writeFileSync(path.join(work, 'state.env'), 'VM_IP=203.0.113.9\nDOMAIN=203.0.113.9.sslip.io\nINSTANCE_ID=i-0123456789abcdef0\nSG_ID=sg-0123abcd\nAMI_ID=ami-0123456789abcdef0\nSUBNET_ID=\n');
  writeFileSync(path.join(work, 'admin-password'), 'secret-pass\n');
  writeFileSync(path.join(work, 'user-data.yaml'), '#cloud-config\n');
  writeFileSync(path.join(dir, 'platformctl'), 'bin');
  return { dir, bin, work };
}

function runProvision(ctx, plan, extra = {}) {
  const r = spawnSync('bash', ['-c', 'PATH="$(cd "$1" && pwd):$PATH"; exec bash "$2"', '_', posix(ctx.bin), posix(provision)], {
    encoding: 'utf8',
    env: {
      ...process.env, GITHUB_ACTIONS: '', GITHUB_OUTPUT: '', E2E_WORK: posix(ctx.work), E2E_ARTIFACTS: posix(path.join(ctx.dir, 'artifacts')),
      PLATFORMCTL_BIN: posix(path.join(ctx.dir, 'platformctl')), E2E_PROFILE: 'minimal', E2E_IMAGE_TAG: '2.0.10', E2E_SDK_PREBUILD: '0',
      E2E_RUN_ID: '123-1', AWS_REGION: 'eu-central-1', FAKE_DIR: posix(ctx.dir), FAKE_PLAN: plan, ...extra,
    },
  });
  let attempts = 0;
  try { attempts = Number(readFileSync(path.join(ctx.dir, 'attempts'), 'utf8')); } catch { /* none */ }
  return { ...r, attempts };
}

test('provision: a dropped SSH session is retried once and then passes', () => {
  const ctx = setupProvision();
  const r = runProvision(ctx, 'drop,ok');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(r.attempts, 2);
  assert.match(r.stdout, /infrastructure retry::provision hit a ssh failure/);
  const phases = readFileSync(path.join(ctx.dir, 'artifacts', 'phases.jsonl'), 'utf8');
  assert.match(phases, /"phase":"provision-retry-ssh"/);
  assert.match(phases, /"phase":"provision","status":"ok"/);
});

test('provision: a real failure fails at once, without a retry', () => {
  const ctx = setupProvision();
  const r = runProvision(ctx, 'fail,ok');
  assert.equal(r.status, 1);
  assert.equal(r.attempts, 1);
  assert.match(readFileSync(path.join(ctx.dir, 'artifacts', 'phases.jsonl'), 'utf8'), /"phase":"provision","status":"failed"/);
});

test('provision: the retry is bounded (two drops fail; E2E_INFRA_RETRIES=0 disables it)', () => {
  let ctx = setupProvision();
  let r = runProvision(ctx, 'drop,drop,ok');
  assert.equal(r.status, 1);
  assert.equal(r.attempts, 2);
  ctx = setupProvision();
  r = runProvision(ctx, 'drop,ok', { E2E_INFRA_RETRIES: '0' });
  assert.equal(r.status, 1);
  assert.equal(r.attempts, 1);
});

test('provision: a registry rate limit is retried once', () => {
  const ctx = setupProvision();
  const r = runProvision(ctx, 'ratelimit,ok');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(r.attempts, 2);
});

test('provision: a spot interruption replaces the VM on demand and provisions it', () => {
  const ctx = setupProvision();
  const r = runProvision(ctx, 'drop,ok', { FAKE_STATE: 'terminated' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(r.attempts, 2);
  const aws = readFileSync(path.join(ctx.dir, 'aws-calls'), 'utf8');
  assert.match(aws, /ec2 terminate-instances --instance-ids i-0123456789abcdef0/);
  assert.match(aws, /ec2 run-instances/);
  assert.doesNotMatch(aws, /MarketType/, 'the replacement is on-demand');
  assert.match(readFileSync(path.join(ctx.work, 'state.env'), 'utf8'), /^DOMAIN=203\.0\.113\.77\.sslip\.io$/m);
});
