/**
 * SDK register creates the environment's Ingress only when no other environment owns the host,
 * the same check deploys make (lib/host-conflicts.ts). On a clash the registration still
 * succeeds, without the Ingress, and the response does not name the other project.
 */
const mockCustom = { getNamespacedCustomObject: jest.fn(), createNamespacedCustomObject: jest.fn(), replaceNamespacedCustomObject: jest.fn() };
jest.mock('@kubernetes/client-node', () => {
  const CustomObjectsApi = function CustomObjectsApi() {};
  return {
    KubeConfig: jest.fn().mockImplementation(() => ({
      loadFromCluster: jest.fn(), loadFromDefault: jest.fn(), makeApiClient: (api: any) => (api === CustomObjectsApi ? mockCustom : {}),
    })),
    AppsV1Api: function AppsV1Api() {}, CoreV1Api: function CoreV1Api() {}, NetworkingV1Api: function NetworkingV1Api() {}, CustomObjectsApi,
  };
});
jest.mock('../../../src/lib/kube-config', () => ({ loadKubeConfig: jest.fn() }));
const mockEnsureNamespace = jest.fn(async (..._a: unknown[]) => {});
jest.mock('../../../src/lib/namespace-baseline', () => ({ ensureProjectNamespace: (...a: unknown[]) => mockEnsureNamespace(...a) }));
const mockIngress = jest.fn(async (opts: any) => ({ ok: true, host: opts.host }));
jest.mock('../../../src/lib/k8s', () => ({ ensureProjectIngress: (opts: any) => mockIngress(opts) }));
jest.mock('../../../src/lib/argocd-repo-creds', () => ({ syncProjectRepoCredential: jest.fn(async () => undefined) }));
const mockFindConflicts = jest.fn(async (..._a: unknown[]) => [] as any[]);
jest.mock('../../../src/lib/host-conflicts', () => {
  const actual = jest.requireActual('../../../src/lib/host-conflicts');
  return { ...actual, findHostConflicts: (...a: unknown[]) => mockFindConflicts(...a) };
});
jest.mock('../../../src/lib/project-revision', () => ({ projectRevision: jest.fn(async () => 'main') }));
jest.mock('../../../src/config/mongoose', () => ({ connectMongo: jest.fn(async () => true) }));
jest.mock('../../../src/schemas/SdkEvent', () => ({ SdkEventModel: { create: jest.fn(async () => ({})) } }));
jest.mock('../../../src/lib/telemetry-processors', () => ({
  processLogs: jest.fn(async () => {}), processApiMetrics: jest.fn(async () => {}), processTelemetryEvent: jest.fn(async () => {}),
}));

const PROJECT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const TOKEN = 'sdk_live_hostconflicttoken000000000000';
const mockEnv: any = { id: 'env-staging', name: 'staging', namespace: 'shop-staging-abc', domain: 'shop-staging-abc.sslip.io', projectId: PROJECT, deployFolder: null };
const mockRepos: Record<string, any> = {
  SdkCredential: { findOne: jest.fn(async ({ where }: any) => (where.token === TOKEN ? { id: 's', token: TOKEN, projectId: PROJECT, status: 'active', kind: 'server' } : null)) },
  Project: {
    findOne: jest.fn(async ({ where }: any) => ({ id: where.id, name: 'shop', stack: 'nodejs', repositoryUrl: 'https://github.com/acme/shop', isActive: true, deletedAt: null })),
    save: jest.fn(async (p: any) => p),
  },
  Environment: { findOne: jest.fn(async () => ({ ...mockEnv })), create: jest.fn((e: any) => e), save: jest.fn(async (e: any) => e) },
  ServiceRegistration: { findOne: jest.fn(async () => null), create: jest.fn((r: any) => r), save: jest.fn(async (r: any) => ({ id: 'reg-1', ...r })) },
};
jest.mock('../../../src/config/database', () => ({
  getDb: jest.fn().mockImplementation(async () => ({
    getRepository: (e: any) => mockRepos[typeof e === 'string' ? e : e.name] || { findOne: jest.fn(async () => null) },
  })),
}));

import express from 'express';
import request from 'supertest';
import sdkRouter from '../../../src/routes/sdk';
import { setRedisClientForTests } from '../../../src/lib/redis';

let app: express.Express;
let warnSpy: jest.SpyInstance;
beforeAll(() => {
  setRedisClientForTests(null);
  app = express();
  app.use(express.json());
  app.use('/api', sdkRouter);
});
beforeEach(() => {
  mockIngress.mockClear();
  mockFindConflicts.mockReset();
  mockFindConflicts.mockResolvedValue([]);
  warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => warnSpy.mockRestore());

const register = () => request(app).post('/api/sdk/register').set({ Authorization: `Bearer ${TOKEN}` })
  .send({ projectName: 'shop', environmentName: 'staging', serviceName: 'api' });

it('checks the host and creates the Ingress when nobody else owns it', async () => {
  const res = await register();
  expect(res.status).toBe(201);
  expect(mockFindConflicts).toHaveBeenCalledWith({ projectId: PROJECT, environmentId: 'env-staging', hosts: ['shop-staging-abc.sslip.io'] });
  expect(mockIngress).toHaveBeenCalledWith(expect.objectContaining({ host: 'shop-staging-abc.sslip.io', namespace: 'shop-staging-abc' }));
  expect(res.body.gitops).toMatchObject({ ingressHost: 'shop-staging-abc.sslip.io', tls: true });
  expect(res.body.gitops.ingressError).toBeUndefined();
});

it('does not create the Ingress when another project owns the host, and does not name that project', async () => {
  mockFindConflicts.mockResolvedValue([{ host: 'shop-staging-abc.sslip.io', source: 'cairn', projectId: 'other-project', projectName: 'secret-launch', environmentId: 'env-x', environmentName: 'production', namespace: 'secret-launch-prod' }]);
  const res = await register();
  expect(res.status).toBe(201);
  expect(mockIngress).not.toHaveBeenCalled();
  expect(res.body.gitops).toMatchObject({ tls: false, ingressError: { code: 'host_conflict' } });
  expect(res.body.gitops.ingressError.message).toContain('another environment');
  expect(JSON.stringify(res.body)).not.toContain('secret-launch');
  // The Argo CD Application is still written: only the Ingress is skipped.
  expect(res.body.gitops.argoApplication).toBe('shop-staging-abc');
  expect(res.body.gitops.error).toBeUndefined();
});

it('says when the host belongs to another environment of the same project', async () => {
  mockFindConflicts.mockResolvedValue([{ host: 'shop-staging-abc.sslip.io', source: 'cairn', projectId: PROJECT, projectName: 'shop', environmentId: 'env-prod', environmentName: 'production', namespace: 'shop-prod' }]);
  const res = await register();
  expect(mockIngress).not.toHaveBeenCalled();
  expect(res.body.gitops.ingressError.message).toContain('another environment of this project');
});
