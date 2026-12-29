/**
 * Saved integration settings (Settings > Integrations) for code that uses them: tokens, the
 * GitLab address, default org/group/list. Saved values win; the environment the API started
 * with is the fallback. The API never writes saved values into process.env, so process.env
 * stays that boot environment and clearing a saved value really clears it.
 *
 * Read at use time with at most a short per-process cache (INTEGRATIONS_CACHE_TTL_MS, default
 * 10 s): every replica reads the same row and nothing depends on shared memory.
 *
 * A leaf module (database only), so the GitHub/GitLab helpers can import it without a cycle
 * through lib/integrations.ts.
 */
import { getDb } from '../config/database';
import { IntegrationSettings } from '../entities/IntegrationSettings';
import { withTimeout } from './with-timeout';

function pick(dbVal: string | null | undefined, envVal: string | undefined): string {
  return (dbVal && dbVal.trim()) || (envVal || '').trim();
}

function cacheTtlMs(): number {
  const raw = process.env.INTEGRATIONS_CACHE_TTL_MS;
  const v = raw === undefined || raw === '' ? NaN : Number(raw);
  return Number.isFinite(v) && v >= 0 ? v : 10_000;
}

let cached: { row: IntegrationSettings | null; at: number } | null = null;
let inflight: Promise<IntegrationSettings | null> | null = null;
let primed = false;

/** Record a row just read or saved (lib/integrations.ts). */
export function rememberIntegrationRow(row: IntegrationSettings | null): void {
  cached = { row, at: Date.now() };
}

/** Drop the cached row (after a save on this replica; others refresh within the TTL). */
export function invalidateIntegrationsCache(): void {
  cached = null;
}

/** The saved settings row (null when none), cached for at most INTEGRATIONS_CACHE_TTL_MS. */
export async function loadIntegrationRow(): Promise<IntegrationSettings | null> {
  const ttl = cacheTtlMs();
  if (cached && ttl > 0 && Date.now() - cached.at < ttl) return cached.row;
  if (!inflight) {
    inflight = (async () => {
      try {
        const ds = await getDb();
        const row = (await ds.getRepository(IntegrationSettings).find({ order: { createdAt: 'ASC' }, take: 1 }))[0] || null;
        rememberIntegrationRow(row);
        return row;
      } finally {
        inflight = null;
      }
    })();
  }
  return inflight;
}

/** Settings a non-sign-in feature reads, with the env var each falls back to. */
export const INTEGRATION_ENV = {
  githubToken: 'GITHUB_TOKEN',
  githubOrg: 'GITHUB_ORG',
  gitlabToken: 'GITLAB_TOKEN',
  gitlabGroup: 'GITLAB_GROUP',
  gitlabUrl: 'GITLAB_URL',
  clickupToken: 'CLICKUP_API_TOKEN',
  clickupListId: 'CLICKUP_LIST_ID',
} as const;
export type IntegrationField = keyof typeof INTEGRATION_ENV;

const ROW_READ_TIMEOUT_MS = 2000;

/**
 * Saved value of one setting, else the boot environment, else ''. Read at use time; never
 * throws (an unreachable database falls back to the environment).
 */
export async function integrationValue(field: IntegrationField): Promise<string> {
  const row = await withTimeout(loadIntegrationRow(), ROW_READ_TIMEOUT_MS, null);
  return pick(row?.[field], process.env[INTEGRATION_ENV[field]]);
}

/**
 * GitLab address for code that cannot wait for the database (URL parsing). Uses the last row
 * this process read, then GITLAB_URL. A stale row starts a background refresh, so a change in
 * Settings reaches every replica within about one cache period of use.
 */
export function configuredGitlabUrl(): string {
  const ttl = cacheTtlMs();
  const env = (process.env.GITLAB_URL || '').trim();
  if (ttl === 0 || !primed) return env || 'https://gitlab.com';
  if (!cached || Date.now() - cached.at >= ttl) void loadIntegrationRow().catch(() => null);
  return (cached?.row?.gitlabUrl || '').trim() || env || 'https://gitlab.com';
}

/** Server start: read the row once so URL parsing has the saved GitLab address. */
export async function primeIntegrations(): Promise<void> {
  try {
    await loadIntegrationRow();
  } finally {
    primed = true;
  }
}
