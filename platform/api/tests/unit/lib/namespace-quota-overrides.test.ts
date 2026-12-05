/**
 * Deploys, previews, Ingress writes, Argo CD syncs and SDK registration re-apply the namespace
 * baseline. They go through ensureNamespaceWithProjectSettings, so the project's ResourceQuota
 * overrides (Usage) stay in place instead of being reset to the operator defaults.
 */
jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('../../../src/lib/kube-config', () => ({ loadKubeConfig: jest.fn() }));

const mockEnsure = jest.fn(async (..._a: unknown[]) => ({}));
const mockSettings = jest.fn((_p: string, _e: string): any => ({ internetEgress: true, quota: { pods: '20', 'requests.cpu': '2' } }));
jest.mock('../../../src/lib/namespace-baseline', () => ({
  ensureProjectNamespace: (...a: unknown[]) => mockEnsure(...a),
  namespaceSettings: (p: string, e: string) => mockSettings(p, e),
}));

const mockQuotaRows: any[] = [];
jest.mock('../../../src/config/database', () => ({
  getDb: jest.fn(async () => ({
    getRepository: () => ({ findOne: async ({ where }: any) => mockQuotaRows.find((r) => r.projectId === where.projectId) || null }),
  })),
}));

import { ensureNamespaceWithProjectSettings } from '../../../src/lib/environment-baselines';

const PROJECT = '11111111-1111-4111-8111-111111111111';
const env = { name: 'staging', namespace: 'shop-staging-0123456789abcdef' };

beforeEach(() => {
  mockEnsure.mockClear();
  mockSettings.mockClear();
  mockQuotaRows.length = 0;
});

describe('ensureNamespaceWithProjectSettings', () => {
  it('applies the project ResourceQuota overrides on top of the operator settings', async () => {
    mockQuotaRows.push({ projectId: PROJECT, resourceQuota: { 'requests.cpu': '6', 'limits.memory': '12Gi' } });
    await ensureNamespaceWithProjectSettings(PROJECT, env);
    expect(mockSettings).toHaveBeenCalledWith(PROJECT, 'staging');
    expect(mockEnsure).toHaveBeenCalledWith(PROJECT, env, {
      settings: { internetEgress: true, quota: { pods: '20', 'requests.cpu': '6', 'limits.memory': '12Gi' } },
    });
  });

  it('uses the operator settings when the project has no overrides', async () => {
    await ensureNamespaceWithProjectSettings(PROJECT, env);
    expect(mockEnsure).toHaveBeenCalledWith(PROJECT, env, { settings: { internetEgress: true, quota: { pods: '20', 'requests.cpu': '2' } } });
  });

  it('falls back to the baseline defaults when the settings cannot be read', async () => {
    mockSettings.mockImplementationOnce(() => { throw new Error('bad settings file'); });
    await ensureNamespaceWithProjectSettings(PROJECT, env);
    expect(mockEnsure).toHaveBeenCalledWith(PROJECT, env);
  });

  it('passes baseline errors through', async () => {
    mockEnsure.mockRejectedValueOnce(new Error('Namespace belongs to another project'));
    await expect(ensureNamespaceWithProjectSettings(PROJECT, env)).rejects.toThrow(/another project/);
  });
});
