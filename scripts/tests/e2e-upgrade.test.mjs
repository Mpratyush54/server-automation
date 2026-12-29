import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, chmodSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { planSource, selectSource } from '../e2e/upgrade-plan.mjs';

test('previous release includes rc, excludes target, drafts, invalid tags and newer releases', () => {
  const releases = ['v1.3.0-rc.2', 'v1.2.0', 'v1.3.0-rc.10', 'v1.3.0', 'v2.0.0', 'vnext'].map((tag_name) => ({ tag_name }));
  releases.push({ tag_name: 'v1.3.0-rc.11', draft: true });
  assert.equal(selectSource(releases, 'v1.3.0'), 'v1.3.0-rc.10');
  assert.equal(selectSource(releases, 'v1.3.0-rc.10'), 'v1.3.0-rc.2');
  assert.equal(selectSource(releases, 'v1.2.0'), '');
  assert.equal(selectSource(releases, 'v1.3.0', 'v1.2.0'), 'v1.2.0');
  for (const from of ['v1.3.0', 'v2.0.0', 'latest', 'v1.2.0;id']) {
    assert.throws(() => selectSource(releases, 'v1.3.0', from));
  }
});

test('a release whose images were never published is skipped as upgrade source', () => {
  const releases = ['v1.2.0', 'v1.3.0-rc.2', 'v1.3.0-rc.10'].map((tag_name) => ({ tag_name }));
  const checked = [];
  const hasImages = (tag) => { checked.push(tag); return tag !== 'v1.3.0-rc.10'; };
  assert.equal(selectSource(releases, 'v1.3.0', '', hasImages), 'v1.3.0-rc.2');
  assert.deepEqual(checked, ['v1.3.0-rc.10', 'v1.3.0-rc.2']);
  assert.equal(selectSource(releases, 'v1.3.0', '', () => false), '');
  // An explicit source is used as given.
  assert.equal(selectSource(releases, 'v1.3.0', 'v1.2.0', () => false), 'v1.2.0');
});

// GoReleaser publishes every tag as a pre-release; promote clears the flag.
const history = [
  { tag_name: 'v2.0.8' },
  { tag_name: 'v2.0.9-rc.3', prerelease: true },
  { tag_name: 'v2.0.9', prerelease: true }, // held back: never promoted
  { tag_name: 'v2.0.10-rc.3', prerelease: true },
  { tag_name: 'v2.0.11', draft: true },
];

test('latest stable source: newest non-prerelease below the target, alongside the previous release', () => {
  assert.deepEqual(planSource('previous', history, 'v2.0.10'), { source: 'v2.0.10-rc.3', reason: '' });
  assert.deepEqual(planSource('stable', history, 'v2.0.10'), { source: 'v2.0.8', reason: '' });
  assert.equal(planSource('stable', history, 'v2.0.10-rc.4').source, 'v2.0.8');
  // A non-prerelease whose tag carries a pre-release suffix is still not stable.
  assert.equal(planSource('stable', [...history, { tag_name: 'v2.0.10-rc.1' }], 'v2.0.10').source, 'v2.0.8');
});

test('latest stable source is skipped when it equals the previous release, is missing, or a source was given', () => {
  const promoted = history.map((r) => (r.tag_name === 'v2.0.10-rc.3' ? r : { ...r, prerelease: false }));
  // Every older tag promoted: for v2.0.10-rc.1 both jobs would pick v2.0.9.
  let r = planSource('stable', promoted, 'v2.0.10-rc.1');
  assert.equal(r.source, '');
  assert.match(r.reason, /also the previous release/);
  r = planSource('stable', [{ tag_name: 'v2.0.0-rc.1', prerelease: true }], 'v2.0.0');
  assert.equal(r.source, '');
  assert.match(r.reason, /no stable release/);
  r = planSource('stable', history, 'v2.0.10', 'v2.0.8');
  assert.equal(r.source, '');
  assert.match(r.reason, /explicit upgrade_from/);
  assert.throws(() => planSource('nightly', history, 'v2.0.10'));
});

test('latest stable source skips stable releases without images and checks each tag once', () => {
  const checked = [];
  const hasImages = (tag) => { checked.push(tag); return tag !== 'v2.0.8'; };
  const releases = [{ tag_name: 'v2.0.7' }, ...history];
  assert.equal(planSource('stable', releases, 'v2.0.10', '', hasImages).source, 'v2.0.7');
  assert.equal(new Set(checked).size, checked.length, 'no tag is checked twice');
});

function fixture(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'e2e-upgrade-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = path.join(dir, 'bin'); mkdirSync(bin);
  const put = (name, body) => { const f = path.join(bin, name); writeFileSync(f, body); chmodSync(f, 0o755); };
  const posix = (s) => s.replace(/\\/g, '/');
  const run = (command, env = {}) => spawnSync('bash', ['-c', 'PATH="$(cd "$1" && pwd):$PATH"; shift; "$@"', '_', posix(bin), ...command.map(posix)], {
    encoding: 'utf8', env: { ...process.env, GITHUB_OUTPUT: posix(path.join(dir, 'output')), GITHUB_STEP_SUMMARY: '', GITHUB_REPOSITORY: 'example/platform', E2E_WORK: posix(path.join(dir, 'work')), ...env },
  });
  return { dir, put, run };
}
const script = (name) => fileURLToPath(new URL(`../e2e/${name}`, import.meta.url));

test('planner uses paginated releases API, including pre-releases on later pages', (t) => {
  const f = fixture(t);
  f.put('gh', `#!/usr/bin/env bash
[[ "$*" == 'api --paginate --slurp repos/example/platform/releases?per_page=100' ]] || exit 9
echo '[[{"tag_name":"v1.3.0"}],[{"tag_name":"v1.3.0-rc.4","prerelease":true},{"tag_name":"v1.2.0"}]]'
`);
  // ghcr.io: token, then the manifest HEAD; both images exist only for 1.3.0-rc.4.
  f.put('curl', `#!/usr/bin/env bash
for a in "$@"; do case "$a" in *ghcr.io/token*) echo '{"token":"t"}'; exit 0 ;; *ghcr.io/v2/*/manifests/1.3.0-rc.4) exit 0 ;; *ghcr.io/v2/*) exit 22 ;; esac; done
exit 2
`);
  const r = f.run(['node', script('upgrade-plan.mjs')], { UPGRADE_TO: 'v1.3.0', IN_UPGRADE_FROM: '' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(readFileSync(path.join(f.dir, 'output'), 'utf8'), 'upgrade_from=v1.3.0-rc.4\n');
});

test('missing upgrade command skips; supported source runs; download and checksum failures fail', (t) => {
  const f = fixture(t);
  // Fake downloads produce a real archive and checksum entirely in the temp dir.
  f.put('gh', `#!/usr/bin/env bash
[[ "$FAKE_FAIL" != download ]] || exit 7
while [[ $# -gt 0 ]]; do if [[ "$1" == -D ]]; then dest=$2; shift; fi; shift; done
cd "$dest"
printf '#!/usr/bin/env bash\\nprintf "Commands:\\\\n  %s test command\\\\n"\\n' "$FAKE_COMMAND" > platformctl
tar -czf platformctl_1.2.0_linux_amd64.tar.gz platformctl
sha256sum platformctl_1.2.0_linux_amd64.tar.gz > checksums.txt
if [[ "$FAKE_FAIL" == checksum ]]; then echo bad > checksums.txt; fi
`);
  for (const [command, fail, expected] of [['provision', '', 'false'], ['upgrade', '', 'true'], ['upgrade', 'download', null], ['upgrade', 'checksum', null]]) {
    rmSync(path.join(f.dir, 'output'), { force: true });
    const r = f.run(['bash', script('upgrade-source.sh')], { UPGRADE_FROM: 'v1.2.0', FAKE_COMMAND: command, FAKE_FAIL: fail });
    if (expected === null) assert.notEqual(r.status, 0);
    else {
      assert.equal(r.status, 0, r.stderr + r.stdout);
      assert.equal(readFileSync(path.join(f.dir, 'output'), 'utf8'), `supported=${expected}\n`);
      if (expected === 'false') assert.match(r.stdout, /predates platformctl upgrade/);
    }
  }
});
