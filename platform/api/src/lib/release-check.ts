/**
 * Which Cairn release is the promoted one (#7): GitHub's "Latest" release
 * (GET /repos/<owner>/<repo>/releases/latest). It is never a draft or pre-release, and a release
 * that has been published but not yet promoted is not offered. This is also what
 * `platformctl upgrade` installs when no --to is given.
 *
 * Runs with no outbound internet access: a failed lookup answers null (the portal then shows no
 * banner) and is cached briefly, so an offline server does not wait on GitHub for every request.
 */
import axios from 'axios';

export const RELEASES_API = 'https://api.github.com/repos/Mpratyush54/server-automation/releases/latest';
export const RELEASES_PAGE = 'https://github.com/Mpratyush54/server-automation/releases';

export interface PromotedRelease {
  tag: string;
  name: string;
  url: string;
  publishedAt: string | null;
}

export interface Version { major: number; minor: number; patch: number; pre: string }

/** Parse v1.2.3 / 1.2.3 / 1.2.3-rc.1; null otherwise. */
export function parseVersion(v: unknown): Version | null {
  const m = /^v?(\d{1,4})\.(\d{1,4})\.(\d{1,4})(?:-([0-9A-Za-z.-]{1,40}))?$/.exec(String(v ?? '').trim());
  return m ? { major: +m[1], minor: +m[2], patch: +m[3], pre: m[4] || '' } : null;
}

/** <0, 0, >0 like a comparator; a pre-release sorts before its release. */
export function compareVersions(a: Version, b: Version): number {
  return a.major - b.major || a.minor - b.minor || a.patch - b.patch
    || (a.pre === b.pre ? 0 : a.pre === '' ? 1 : b.pre === '' ? -1 : a.pre < b.pre ? -1 : 1);
}

/** "v" + X.Y.Z for a stable version string, else null. */
export function stableTag(v: unknown): string | null {
  const p = parseVersion(v);
  return p && !p.pre ? `v${p.major}.${p.minor}.${p.patch}` : null;
}

/** True when `latest` is a stable release newer than `current`. */
export function isNewer(current: unknown, latest: unknown): boolean {
  const c = parseVersion(current);
  const l = parseVersion(latest);
  return !!c && !!l && !l.pre && compareVersions(l, c) > 0;
}

export type ReleaseFetcher = () => Promise<any>;

const githubFetcher: ReleaseFetcher = async () => {
  const headers: Record<string, string> = { Accept: 'application/vnd.github+json', 'User-Agent': 'cairn-platform-api' };
  const token = process.env.GITHUB_TOKEN;
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await axios.get(RELEASES_API, { headers, timeout: 5000, maxRedirects: 2 });
  return res.data;
};

const OK_TTL_MS = 60 * 60_000;
const FAIL_TTL_MS = 10 * 60_000;
let cache: { at: number; ttl: number; value: PromotedRelease | null } | null = null;
let fetcher: ReleaseFetcher = githubFetcher;

export function setReleaseFetcherForTests(f: ReleaseFetcher | null): void {
  fetcher = f || githubFetcher;
  cache = null;
}

/** The promoted release, or null when unknown (offline, rate-limited, turned off). */
export async function promotedRelease(now = Date.now()): Promise<PromotedRelease | null> {
  if (String(process.env.PLATFORM_UPDATE_CHECK || '').toLowerCase() === 'off') return null;
  if (cache && now - cache.at < cache.ttl) return cache.value;
  let value: PromotedRelease | null = null;
  try {
    const r = await fetcher();
    const tag = stableTag(r?.tag_name);
    if (tag && !r?.draft && !r?.prerelease) {
      const url = typeof r.html_url === 'string' && r.html_url.startsWith(`${RELEASES_PAGE}/`) ? r.html_url : `${RELEASES_PAGE}/tag/${tag}`;
      value = { tag, name: String(r.name || tag).slice(0, 120), url, publishedAt: typeof r.published_at === 'string' ? r.published_at : null };
    }
  } catch {
    value = null;
  }
  cache = { at: now, ttl: value ? OK_TTL_MS : FAIL_TTL_MS, value };
  return value;
}
