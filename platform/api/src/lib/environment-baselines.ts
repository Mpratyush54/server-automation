/**
 * Every environment namespace gets its isolation baseline (labels, PSA, NetworkPolicies,
 * ResourceQuota, LimitRange and the platform-namespace-baseline RoleBinding; see
 * lib/namespace-baseline.ts) and its environment Secrets (cairn-sdk, cairn-registry; see
 * lib/env-secrets.ts) as soon as the environment exists, not on its first deploy.
 *
 * Before, the baseline was only applied by a deploy (or SDK registration) of that environment, so
 * an environment that had not been deployed yet, typically staging, had no namespace: the project
 * page showed its baseline as "not applied", and a saved registry credential could not be written
 * there because the API's rights inside a project namespace come from the RoleBinding the baseline
 * creates.
 *
 *  - project creation and SDK registration of a new environment call
 *    ensureProjectEnvironmentBaselines / applyEnvironmentBaseline (best effort, in the background);
 *  - the `namespace-baseline-reconcile` leader job fixes existing installs and anything that failed:
 *    every 30 minutes it applies the baseline to each active environment whose baseline is not
 *    fully applied, then writes its environment Secrets. Where the baseline is fine it still
 *    re-syncs cairn-env, cairn-sdk and cairn-registry when one is missing or out of date (a
 *    debounced cairn-env sync after a variable change failed, a Secret was deleted by hand), and
 *    rolls Cairn-generated workloads when cairn-env changed.
 *
 * Settings come from the operator file (NAMESPACE_BASELINE_SETTINGS_FILE) plus the project's
 * ResourceQuota overrides (usage quotas), the same as applyProjectResourceQuota.
 */
import { getDb } from '../config/database';
import { Environment } from '../entities/Environment';
import { Project } from '../entities/Project';
import { UsageQuota } from '../entities/UsageQuota';
import { ensureEnvironmentSecrets, environmentSecretsDrift, rollGeneratedWorkloads, describeError, type EnvironmentSecretsReport } from './env-secrets';
import { registerLeaderJob } from './scheduler';
import type { BaselineSettings } from './namespace-baseline';

export const BASELINE_RECONCILE_JOB = 'namespace-baseline-reconcile';

export interface BaselineEnv { id: string; name: string; namespace: string }
export interface BaselineProject { id: string; name: string }

export interface EnvironmentBaselineResult {
  environment: string;
  namespace: string;
  baseline: 'applied' | 'skipped' | 'error';
  reason?: string;
  /** The cluster could not be reached at all (no response): the reconcile stops this run. */
  unreachable?: boolean;
  secrets?: EnvironmentSecretsReport;
}

const NETWORK_ERRORS = new Set(['ECONNREFUSED', 'ENOTFOUND', 'ETIMEDOUT', 'EHOSTUNREACH', 'ECONNRESET', 'EAI_AGAIN']);
/** No HTTP response from the Kubernetes API (down, or no cluster configured, e.g. local development). */
export function clusterUnreachable(err: any): boolean {
  const code = err?.code ?? err?.cause?.code;
  return (typeof code === 'string' && NETWORK_ERRORS.has(code)) || /no active cluster|kubeconfig/i.test(String(err?.message || ''));
}

/** What this module needs from namespace-baseline and env-secrets (tests pass fakes). */
export interface BaselineDeps {
  ensureNamespace(projectId: string, env: { name: string; namespace: string }, settings: BaselineSettings): Promise<unknown>;
  status(projectId: string, env: { name: string; namespace: string }, settings: BaselineSettings): Promise<any>;
  settings(projectId: string, envName: string): Promise<BaselineSettings>;
  isReserved(namespace: string): Promise<boolean>;
  ensureSecrets(projectId: string, env: { id: string; name: string; namespace: string; projectName: string }): Promise<EnvironmentSecretsReport>;
  /** Names of the environment Secrets that are missing or out of date (reads only). */
  secretsDrift(projectId: string, env: { id: string; name: string; namespace: string; projectName: string }): Promise<string[]>;
  /** Roll Cairn-generated Deployments whose cairn-env checksum differs; returns their names. */
  rollWorkloads(namespace: string, checksum: string): Promise<string[]>;
}

/** namespace-baseline loads the ESM-only Kubernetes client: import it only when used. */
const baselineModule = () => import('./namespace-baseline');

export const defaultBaselineDeps: BaselineDeps = {
  async ensureNamespace(projectId, env, settings) {
    const { ensureProjectNamespace } = await baselineModule();
    return ensureProjectNamespace(projectId, env, { settings, enforceExisting: false });
  },
  async status(projectId, env, settings) {
    const { namespaceBaselineStatus } = await baselineModule();
    return namespaceBaselineStatus(projectId, env, undefined, undefined, settings);
  },
  async settings(projectId, envName) {
    return baselineSettings(projectId, envName);
  },
  async isReserved(namespace) {
    return (await baselineModule()).isReservedNamespace(namespace);
  },
  ensureSecrets(projectId, env) {
    return ensureEnvironmentSecrets(projectId, env);
  },
  secretsDrift(projectId, env) {
    return environmentSecretsDrift(projectId, env);
  },
  rollWorkloads(namespace, checksum) {
    return rollGeneratedWorkloads(namespace, checksum);
  },
};

/** Operator settings for the environment, with the project's ResourceQuota overrides on top. */
export async function baselineSettings(projectId: string, envName: string): Promise<BaselineSettings> {
  const { namespaceSettings } = await baselineModule();
  const base: BaselineSettings = namespaceSettings(projectId, envName);
  let overrides: Record<string, string> | null = null;
  try {
    const row = await (await getDb()).getRepository(UsageQuota).findOne({ where: { projectId } });
    overrides = row?.resourceQuota || null;
  } catch { /* no usage quota table/row: defaults */ }
  return overrides && Object.keys(overrides).length ? { ...base, quota: { ...(base.quota || {}), ...overrides } } : base;
}

/**
 * ensureProjectNamespace with the project's ResourceQuota overrides. Deploys, previews, Ingress
 * writes, Argo CD syncs and SDK registration re-apply the baseline; without the overrides each of
 * them would reset the quota an admin set under Usage. If the settings cannot be read, the
 * baseline's own defaults apply, as before.
 */
export async function ensureNamespaceWithProjectSettings(projectId: string, env: { name: string; namespace: string }): Promise<unknown> {
  const { ensureProjectNamespace } = await baselineModule();
  let settings: BaselineSettings | undefined;
  try { settings = await baselineSettings(projectId, String(env.name)); } catch { settings = undefined; }
  return settings ? ensureProjectNamespace(projectId, env, { settings }) : ensureProjectNamespace(projectId, env);
}

/**
 * A status from namespaceBaselineStatus that re-applying the baseline would not change. Extra
 * NetworkPolicies make `policyApplied` false but are never removed by the baseline, so only the
 * baseline's own policies count here (`baselinePoliciesApplied`).
 */
export function baselineComplete(status: any): boolean {
  if (!status || status.error) return false;
  const policies = typeof status.baselinePoliciesApplied === 'boolean' ? status.baselinePoliciesApplied : status.policyApplied;
  return policies === true && status.quotaApplied === true && status.limitsApplied === true;
}

/**
 * Apply the baseline of one environment, then write its environment Secrets (the RoleBinding the
 * baseline creates is what lets the API write them). Never throws.
 */
export async function applyEnvironmentBaseline(project: BaselineProject, env: BaselineEnv, deps: BaselineDeps = defaultBaselineDeps): Promise<EnvironmentBaselineResult> {
  const name = String(env.name);
  const base = { environment: name, namespace: env.namespace };
  try {
    if (!env.namespace) return { ...base, baseline: 'skipped', reason: 'no namespace assigned' };
    if (await deps.isReserved(env.namespace)) return { ...base, baseline: 'skipped', reason: 'shared legacy namespace; redeploy to migrate it' };
    const settings = await deps.settings(project.id, name);
    await deps.ensureNamespace(project.id, { name, namespace: env.namespace }, settings);
  } catch (err) {
    return { ...base, baseline: 'error', reason: describeError(err), ...(clusterUnreachable(err) ? { unreachable: true } : {}) };
  }
  let secrets: EnvironmentSecretsReport | undefined;
  try {
    secrets = await deps.ensureSecrets(project.id, { id: env.id, name, namespace: env.namespace, projectName: project.name });
  } catch (err) {
    secrets = { warnings: [describeError(err)] };
  }
  return { ...base, baseline: 'applied', secrets };
}

/** Apply the baseline to every active environment of a project. Never throws. */
export async function ensureProjectEnvironmentBaselines(projectId: string, deps: BaselineDeps = defaultBaselineDeps, onlyEnvironments?: string[]): Promise<EnvironmentBaselineResult[]> {
  try {
    const ds = await getDb();
    const project = await ds.getRepository(Project).findOne({ where: { id: projectId } });
    if (!project || project.isActive === false || project.deletedAt) return [];
    const envs = await ds.getRepository(Environment).find({ where: { projectId, isActive: true } });
    const out: EnvironmentBaselineResult[] = [];
    for (const env of envs) {
      if (onlyEnvironments && !onlyEnvironments.includes(String(env.name))) continue;
      out.push(await applyEnvironmentBaseline(project, env, deps));
    }
    for (const r of out) {
      if (r.baseline === 'error') console.warn(`[namespace-baseline] ${r.namespace}: baseline not applied (${r.reason}); the reconcile job retries`);
    }
    return out;
  } catch (err) {
    console.warn(`[namespace-baseline] baselines of project ${projectId} not applied: ${describeError(err)}`);
    return [];
  }
}

/** Fire-and-forget form for request handlers: the response does not wait for the cluster. */
export function requestProjectEnvironmentBaselines(projectId: string, onlyEnvironments?: string[]): void {
  void ensureProjectEnvironmentBaselines(projectId, defaultBaselineDeps, onlyEnvironments).catch(() => {});
}

export interface ReconcileSummary { checked: number; applied: number; resynced: number; failed: number; skipped: number }

/** After cairn-env was (re)written, roll the Cairn-generated workloads that load an older copy. Never throws. */
async function rollAfterEnvChange(namespace: string, secrets: EnvironmentSecretsReport | undefined, deps: BaselineDeps): Promise<void> {
  if (!secrets?.envChecksum || (secrets.env !== 'created' && secrets.env !== 'updated')) return;
  try {
    const rolled = await deps.rollWorkloads(namespace, secrets.envChecksum);
    if (rolled.length) console.log(`[namespace-baseline] ${namespace}: restarted ${rolled.join(', ')} for the new cairn-env`);
  } catch (err) {
    console.warn(`[namespace-baseline] ${namespace}: workloads not rolled after the cairn-env update: ${describeError(err)}`);
  }
}

/**
 * Apply the baseline (and environment Secrets) to every active environment of every active project
 * whose baseline is not fully applied: missing namespace, missing or changed policies, quota or
 * limits, or status unreadable because the RoleBinding is missing. Where the baseline is complete,
 * re-sync the environment Secrets when one is missing or out of date (`resynced`).
 */
export async function reconcileEnvironmentBaselines(deps: BaselineDeps = defaultBaselineDeps): Promise<ReconcileSummary> {
  const ds = await getDb();
  const projects = await ds.getRepository(Project).find({ where: { isActive: true } });
  const summary: ReconcileSummary = { checked: 0, applied: 0, resynced: 0, failed: 0, skipped: 0 };
  for (const project of projects) {
    if (project.deletedAt) continue;
    const envs = await ds.getRepository(Environment).find({ where: { projectId: project.id, isActive: true } });
    for (const env of envs) {
      summary.checked++;
      if (!env.namespace || (await deps.isReserved(env.namespace))) { summary.skipped++; continue; }
      let status: any = null;
      try {
        status = await deps.status(project.id, { name: String(env.name), namespace: env.namespace }, await deps.settings(project.id, String(env.name)));
      } catch { /* treated as not applied */ }
      if (baselineComplete(status)) {
        const ref = { id: env.id, name: String(env.name), namespace: env.namespace, projectName: project.name };
        let stale: string[];
        try {
          stale = await deps.secretsDrift(project.id, ref);
        } catch (err) {
          summary.failed++;
          console.warn(`[namespace-baseline] ${env.namespace}: environment Secrets not checked (${describeError(err)})`);
          if (clusterUnreachable(err)) return summary;
          continue;
        }
        if (!stale.length) continue;
        let secrets: EnvironmentSecretsReport;
        try {
          secrets = await deps.ensureSecrets(project.id, ref);
        } catch (err) {
          secrets = { warnings: [describeError(err)] };
        }
        await rollAfterEnvChange(env.namespace, secrets, deps);
        summary.resynced++;
        console.log(`[namespace-baseline] ${env.namespace}: re-synced ${stale.join(', ')} (missing or out of date)${secrets.warnings.length ? `; ${secrets.warnings.length} warning(s)` : ''}`);
        continue;
      }
      const r = await applyEnvironmentBaseline(project, env, deps);
      await rollAfterEnvChange(env.namespace, r.secrets, deps);
      if (r.baseline === 'applied') {
        summary.applied++;
        console.log(`[namespace-baseline] ${env.namespace}: baseline applied by reconcile${status?.error ? ` (was: ${status.error})` : ''}`);
      } else if (r.baseline === 'error') {
        summary.failed++;
        console.warn(`[namespace-baseline] ${env.namespace}: reconcile failed (${r.reason})`);
        if (r.unreachable) return summary; // no cluster: do not try (and log) every environment
      } else {
        summary.skipped++;
      }
    }
  }
  return summary;
}

export function startEnvironmentBaselineReconcile(): void {
  registerLeaderJob({
    name: BASELINE_RECONCILE_JOB,
    intervalMs: 30 * 60 * 1000,
    initialDelayMs: 60 * 1000,
    run: async () => { await reconcileEnvironmentBaselines(); },
  });
}
