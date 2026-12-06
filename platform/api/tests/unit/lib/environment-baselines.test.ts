/**
 * Every environment gets its namespace baseline when it exists, not on its first deploy
 * (lib/environment-baselines.ts). Before, staging (rarely deployed first) had no namespace, so the
 * project page showed its baseline as "not applied" and the registry credential could not be
 * written there. The Kubernetes side is a fake (BaselineDeps).
 */
jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('../../../src/lib/kube-config', () => ({ loadKubeConfig: jest.fn() }));

import { MemoryRepo } from '../../helpers/memory-repo';

const repos = new Map<string, MemoryRepo<any>>();
const repo = (name: string) => {
  if (!repos.has(name)) repos.set(name, new MemoryRepo<any>());
  return repos.get(name)!;
};
jest.mock('../../../src/config/database', () => ({
  getDb: jest.fn(async () => ({ getRepository: (e: any) => repo(typeof e === 'string' ? e : e.name) })),
}));

import {
  BaselineDeps,
  applyEnvironmentBaseline,
  baselineComplete,
  baselineSettings,
  clusterUnreachable,
  ensureProjectEnvironmentBaselines,
  reconcileEnvironmentBaselines,
} from '../../../src/lib/environment-baselines';

const PROJECT = { id: '11111111-1111-4111-8111-111111111111', name: 'shop' };
const ns = (env: string) => `shop-${env}-0123456789abcdef`;
const COMPLETE = { policyApplied: true, quotaApplied: true, limitsApplied: true };

function fakeDeps(overrides: Partial<BaselineDeps> = {}) {
  const applied: string[] = [];
  const secrets: string[] = [];
  const deps: BaselineDeps & { applied: string[]; secrets: string[] } = {
    applied, secrets,
    ensureNamespace: jest.fn(async (_p: string, env: { namespace: string }) => { applied.push(env.namespace); }),
    status: jest.fn(async () => ({ error: 'Baseline not applied', policyApplied: false })),
    settings: jest.fn(async () => ({ quota: { pods: '30' } })),
    isReserved: jest.fn(async (n: string) => n === 'preview'),
    ensureSecrets: jest.fn(async (_p: string, env: { namespace: string }) => { secrets.push(env.namespace); return { sdk: 'created', registry: 'created', serviceAccount: 'added', warnings: [] } as any; }),
    secretsDrift: jest.fn(async () => []),
    rollWorkloads: jest.fn(async () => []),
    ...overrides,
  };
  return deps;
}

function seed(envs = ['development', 'staging', 'production']) {
  repo('Project').rows.push({ ...PROJECT, isActive: true, deletedAt: null });
  for (const name of envs) repo('Environment').rows.push({ id: `env-${name}`, projectId: PROJECT.id, name, namespace: ns(name), isActive: true });
}

let logSpy: jest.SpyInstance;
let warnSpy: jest.SpyInstance;
beforeEach(() => {
  repos.clear();
  logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
  warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => { logSpy.mockRestore(); warnSpy.mockRestore(); });

describe('applyEnvironmentBaseline', () => {
  it('applies the baseline with the project settings, then writes the environment Secrets', async () => {
    const deps = fakeDeps();
    const r = await applyEnvironmentBaseline(PROJECT, { id: 'env-staging', name: 'staging', namespace: ns('staging') }, deps);
    expect(r).toMatchObject({ environment: 'staging', namespace: ns('staging'), baseline: 'applied', secrets: { registry: 'created' } });
    expect(deps.ensureNamespace).toHaveBeenCalledWith(PROJECT.id, { name: 'staging', namespace: ns('staging') }, { quota: { pods: '30' } });
    expect(deps.ensureSecrets).toHaveBeenCalledWith(PROJECT.id, { id: 'env-staging', name: 'staging', namespace: ns('staging'), projectName: 'shop' });
  });

  it('skips shared legacy namespaces and never throws', async () => {
    const deps = fakeDeps();
    expect((await applyEnvironmentBaseline(PROJECT, { id: 'p', name: 'preview', namespace: 'preview' }, deps)).baseline).toBe('skipped');
    expect(deps.ensureNamespace).not.toHaveBeenCalled();
    const failing = fakeDeps({ ensureNamespace: jest.fn(async () => { throw Object.assign(new Error('forbidden'), { code: 403 }); }) });
    const r = await applyEnvironmentBaseline(PROJECT, { id: 's', name: 'staging', namespace: ns('staging') }, failing);
    expect(r).toMatchObject({ baseline: 'error', reason: 'HTTP 403: forbidden' });
    expect(r.unreachable).toBeUndefined();
    expect(failing.ensureSecrets).not.toHaveBeenCalled();
  });

  it('keeps the baseline result when only the Secrets fail', async () => {
    const deps = fakeDeps({ ensureSecrets: jest.fn(async () => { throw new Error('boom'); }) });
    const r = await applyEnvironmentBaseline(PROJECT, { id: 's', name: 'staging', namespace: ns('staging') }, deps);
    expect(r.baseline).toBe('applied');
    expect(r.secrets?.warnings).toEqual(['boom']);
  });
});

describe('ensureProjectEnvironmentBaselines (project / environment creation)', () => {
  it('applies the baseline to every environment, staging included, before any deploy', async () => {
    seed();
    const deps = fakeDeps();
    const out = await ensureProjectEnvironmentBaselines(PROJECT.id, deps);
    expect(out.map((r) => [r.environment, r.baseline])).toEqual([['development', 'applied'], ['staging', 'applied'], ['production', 'applied']]);
    expect(deps.applied).toEqual([ns('development'), ns('staging'), ns('production')]);
    expect(deps.secrets).toEqual(deps.applied);
  });

  it('can be limited to some environments, skips inactive ones and deleted projects', async () => {
    seed();
    repo('Environment').rows.push({ id: 'env-old', projectId: PROJECT.id, name: 'preview', namespace: ns('preview'), isActive: false });
    const deps = fakeDeps();
    expect((await ensureProjectEnvironmentBaselines(PROJECT.id, deps, ['staging'])).map((r) => r.environment)).toEqual(['staging']);
    expect(deps.applied).toEqual([ns('staging')]);
    repo('Project').rows[0].deletedAt = new Date();
    expect(await ensureProjectEnvironmentBaselines(PROJECT.id, deps)).toEqual([]);
  });
});

describe('reconcileEnvironmentBaselines (existing installs)', () => {
  it('applies only where the baseline is missing or incomplete', async () => {
    seed();
    const status = jest.fn(async (_p: string, env: { name: string }) => {
      if (env.name === 'production') return COMPLETE;
      if (env.name === 'development') return { ...COMPLETE, quotaApplied: false };
      return { policyApplied: false, error: 'Baseline not applied' }; // staging: never deployed
    });
    const deps = fakeDeps({ status });
    const summary = await reconcileEnvironmentBaselines(deps);
    expect(summary).toEqual({ checked: 3, applied: 2, resynced: 0, failed: 0, skipped: 0 });
    expect(deps.applied.sort()).toEqual([ns('development'), ns('staging')].sort());
    expect(deps.secrets.sort()).toEqual(deps.applied.sort());
    // Status is compared with the settings the baseline is applied with (quota overrides).
    expect(status).toHaveBeenCalledWith(PROJECT.id, { name: 'staging', namespace: ns('staging') }, { quota: { pods: '30' } });
  });

  it('treats an unreadable status as not applied, skips inactive projects and stops when the cluster is unreachable', async () => {
    seed();
    repo('Project').rows.push({ id: 'gone', name: 'gone', isActive: false });
    repo('Environment').rows.push({ id: 'g', projectId: 'gone', name: 'staging', namespace: 'gone-staging-x', isActive: true });
    const deps = fakeDeps({ status: jest.fn(async () => { throw new Error('timeout'); }) });
    expect(await reconcileEnvironmentBaselines(deps)).toMatchObject({ checked: 3, applied: 3 });

    const down = fakeDeps({ ensureNamespace: jest.fn(async () => { throw Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:6443'), { code: 'ECONNREFUSED' }); }) });
    expect(await reconcileEnvironmentBaselines(down)).toEqual({ checked: 1, applied: 0, resynced: 0, failed: 1, skipped: 0 });
    expect(down.ensureNamespace).toHaveBeenCalledTimes(1);
  });

  it('re-syncs missing or stale environment Secrets where the baseline is complete, and rolls generated workloads after a cairn-env change', async () => {
    seed();
    // A variable changed but the debounced cairn-env sync failed (production), and cairn-sdk was
    // deleted by hand (staging); development is up to date.
    const drift: Record<string, string[]> = { production: ['cairn-env'], staging: ['cairn-sdk'], development: [] };
    const deps = fakeDeps({
      status: jest.fn(async () => COMPLETE),
      secretsDrift: jest.fn(async (_p: string, env: { name: string }) => drift[env.name]),
      ensureSecrets: jest.fn(async (_p: string, env: { name: string }) => (env.name === 'production'
        ? { sdk: 'unchanged', env: 'updated', envChecksum: 'abc123', registry: 'absent', warnings: [] }
        : { sdk: 'created', env: 'unchanged', envChecksum: 'def456', registry: 'absent', warnings: [] }) as any),
      rollWorkloads: jest.fn(async () => ['web']),
    });
    expect(await reconcileEnvironmentBaselines(deps)).toEqual({ checked: 3, applied: 0, resynced: 2, failed: 0, skipped: 0 });
    expect(deps.ensureNamespace).not.toHaveBeenCalled();
    expect(deps.secretsDrift).toHaveBeenCalledWith(PROJECT.id, { id: 'env-production', name: 'production', namespace: ns('production'), projectName: 'shop' });
    expect((deps.ensureSecrets as jest.Mock).mock.calls.map((c) => c[1].name).sort()).toEqual(['production', 'staging']);
    // Only the environment whose cairn-env content changed rolls its generated workloads.
    expect(deps.rollWorkloads).toHaveBeenCalledTimes(1);
    expect(deps.rollWorkloads).toHaveBeenCalledWith(ns('production'), 'abc123');
    expect(logSpy.mock.calls.flat().join('\n')).toContain(`${ns('production')}: re-synced cairn-env (missing or out of date)`);
  });

  it('leaves up-to-date Secrets alone and counts a failed drift check without stopping', async () => {
    seed(['staging', 'production']);
    const deps = fakeDeps({
      status: jest.fn(async () => COMPLETE),
      secretsDrift: jest.fn(async (_p: string, env: { name: string }) => { if (env.name === 'staging') throw Object.assign(new Error('forbidden'), { code: 403 }); return []; }),
    });
    expect(await reconcileEnvironmentBaselines(deps)).toEqual({ checked: 2, applied: 0, resynced: 0, failed: 1, skipped: 0 });
    expect(deps.ensureSecrets).not.toHaveBeenCalled();
    expect(deps.rollWorkloads).not.toHaveBeenCalled();
  });
});

describe('helpers', () => {
  it('baselineComplete needs policies, quota and limits applied and no error', () => {
    expect(baselineComplete(COMPLETE)).toBe(true);
    expect(baselineComplete({ ...COMPLETE, limitsApplied: false })).toBe(false);
    expect(baselineComplete({ ...COMPLETE, error: 'Baseline status unavailable' })).toBe(false);
    expect(baselineComplete(null)).toBe(false);
    // Extra NetworkPolicies are reported but re-applying the baseline would not remove them.
    expect(baselineComplete({ ...COMPLETE, policyApplied: false, baselinePoliciesApplied: true, additionalPolicies: ['allow-metrics'] })).toBe(true);
    expect(baselineComplete({ ...COMPLETE, policyApplied: false, baselinePoliciesApplied: false })).toBe(false);
  });

  it('clusterUnreachable recognises network failures only', () => {
    expect(clusterUnreachable({ code: 'ECONNREFUSED' })).toBe(true);
    expect(clusterUnreachable({ cause: { code: 'ENOTFOUND' } })).toBe(true);
    expect(clusterUnreachable(new Error('No active cluster!'))).toBe(true);
    expect(clusterUnreachable({ code: 403, message: 'forbidden' })).toBe(false);
  });

  it('baselineSettings adds the project ResourceQuota overrides to the operator settings', async () => {
    expect(await baselineSettings(PROJECT.id, 'staging')).toEqual({});
    repo('UsageQuota').rows.push({ id: 'q', projectId: PROJECT.id, resourceQuota: { 'requests.cpu': '3' } });
    expect(await baselineSettings(PROJECT.id, 'staging')).toEqual({ quota: { 'requests.cpu': '3' } });
  });
});
