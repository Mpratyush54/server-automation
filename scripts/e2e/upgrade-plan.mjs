// Select the upgrade source release for e2e-vm.yml's upgrade jobs.
//
//   UPGRADE_SOURCE=previous (default)  the highest published version below the
//     target, including rc releases
//   UPGRADE_SOURCE=stable  the highest non-prerelease below the target: the
//     Latest release most installs run (GoReleaser publishes every tag as a
//     pre-release; only a passing e2e run promotes it). Empty when it is the
//     same release as "previous" (that job already covers it) or when an
//     explicit upgrade_from was given.
//
// Either way only releases whose platform images were published qualify (a
// release whose image build failed cannot be installed, so it cannot be an
// upgrade source). gh paginates the releases API; /latest would omit pre-releases.
import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export function version(tag) {
  const m = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/.exec(tag);
  if (!m || m[4]?.split('.').some((p) => /^0\d+$/.test(p))) throw new Error('release tag must look like v1.2.3 or v1.2.3-rc.1');
  return [BigInt(m[1]), BigInt(m[2]), BigInt(m[3]), m[4]?.split('.')];
}
export function compare(a, b) {
  const x = version(a), y = version(b);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i] ? 1 : -1;
  if (!x[3] || !y[3]) return x[3] ? -1 : y[3] ? 1 : 0;
  for (let i = 0; i < Math.max(x[3].length, y[3].length); i++) {
    const p = x[3][i], q = y[3][i];
    if (p === q) continue;
    if (p === undefined || q === undefined) return p === undefined ? -1 : 1;
    const pn = /^\d+$/.test(p), qn = /^\d+$/.test(q);
    if (pn && qn) return BigInt(p) > BigInt(q) ? 1 : -1;
    if (pn !== qn) return pn ? -1 : 1;
    return p > q ? 1 : -1;
  }
  return 0;
}
export function selectSource(releases, target, explicit = '', hasImages = () => true, { stableOnly = false } = {}) {
  version(target);
  if (explicit) {
    version(explicit);
    if (compare(explicit, target) >= 0) throw new Error('upgrade_from must precede the target release');
    return explicit;
  }
  const older = releases.filter((r) => {
    if (r.draft || (stableOnly && r.prerelease)) return false;
    try { return compare(r.tag_name, target) < 0 && !(stableOnly && version(r.tag_name)[3]); } catch { return false; }
  }).map((r) => r.tag_name).sort(compare).reverse();
  for (const tag of older) {
    if (hasImages(tag)) return tag;
    console.log(`::notice title=Upgrade source skipped::${tag} has no published platform images.`);
  }
  return '';
}

/**
 * The source for one upgrade job. kind "previous": selectSource. kind "stable":
 * the newest stable release, or '' with a reason when there is nothing extra
 * to test (an explicit source was given, or it equals the previous release).
 */
export function planSource(kind, releases, target, explicit = '', hasImages = () => true) {
  if (kind === 'previous') return { source: selectSource(releases, target, explicit, hasImages), reason: '' };
  if (kind !== 'stable') throw new Error('UPGRADE_SOURCE must be previous or stable');
  version(target);
  if (explicit) return { source: '', reason: `an explicit upgrade_from (${explicit}) was given; the previous-release job tests it` };
  const seen = new Map();
  const cached = (tag) => { if (!seen.has(tag)) seen.set(tag, hasImages(tag)); return seen.get(tag); };
  const stable = selectSource(releases, target, '', cached, { stableOnly: true });
  if (!stable) return { source: '', reason: 'no stable release with published images precedes the target' };
  const previous = selectSource(releases, target, '', cached);
  if (stable === previous) return { source: '', reason: `the latest stable release (${stable}) is also the previous release, which the other upgrade job tests` };
  return { source: stable, reason: '' };
}

/** True when ghcr.io has platform-api and platform-portal for the release (tag without "v"). */
export function imagesPublished(tag) {
  const curl = (...args) => execFileSync('bash', ['-c', 'exec curl "$@"', '_', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  const accept = 'application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json, application/vnd.oci.image.manifest.v1+json';
  try {
    for (const img of ['platform-api', 'platform-portal']) {
      const { token } = JSON.parse(curl('-fsS', `https://ghcr.io/token?scope=repository:mpratyush54/${img}:pull`));
      curl('-fsSI', '-o', '/dev/null', '-H', `Authorization: Bearer ${token}`, '-H', `Accept: ${accept}`,
        `https://ghcr.io/v2/mpratyush54/${img}/manifests/${tag.replace(/^v/, '')}`);
    }
    return true;
  } catch { return false; }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const target = process.env.UPGRADE_TO;
    version(target);
    const explicit = process.env.IN_UPGRADE_FROM || '';
    const kind = process.env.UPGRADE_SOURCE || 'previous';
    const releases = explicit ? [] : JSON.parse(execFileSync('bash', ['-c', 'exec gh "$@"', '_', 'api', '--paginate', '--slurp',
      `repos/${process.env.GITHUB_REPOSITORY}/releases?per_page=100`], { encoding: 'utf8' })).flat();
    const { source, reason } = planSource(kind, releases, target, explicit, imagesPublished);
    const output = `upgrade_from=${source}\n`;
    if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, output);
    else process.stdout.write(output);
    if (!source) console.log(`::notice title=Upgrade skipped (${kind})::${reason || 'No published release precedes the target.'}`);
  } catch (e) { console.error(e.message); process.exitCode = 1; }
}
