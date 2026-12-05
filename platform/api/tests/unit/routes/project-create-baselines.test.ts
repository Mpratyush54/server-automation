/**
 * Creating a project creates development, staging and production and asks for the namespace
 * baseline of every one of them right away, so staging no longer waits for its first deploy.
 */
import express from 'express';
import request from 'supertest';
const mockProjects: any[] = [];
const mockEnvs: any[] = [];
const mockProjectRepo = {
  findOne: jest.fn(async ({ where }: any) => mockProjects.find(p => Object.entries(where).every(([k, v]: any) => (v && typeof v === 'object' ? true : p[k] === v))) || null),
  create: (d: any) => ({ ...d }),
  save: jest.fn(async (p: any) => { mockProjects.push({ ...p }); return p; }),
};
const mockEnvRepo = { create: (d: any) => d, save: jest.fn(async (d: any) => { mockEnvs.push(d); return d; }), find: jest.fn(async () => []) };
jest.mock('../../../src/config/database', () => ({ getDb: async () => ({ getRepository: (e: any) => (e.name === 'Project' ? mockProjectRepo : mockEnvRepo) }) }));
jest.mock('../../../src/middleware/auth', () => ({
  expressAuthenticate: (req: any, _res: any, next: any) => { req.user = { id: 'u', role: 'devops' }; next(); },
  expressRequireRole: () => (_req: any, _res: any, next: any) => next(),
  requireRecentMfa: () => (_req: any, _res: any, next: any) => next(),
  logAudit: jest.fn(async () => undefined),
}));
jest.mock('../../../src/lib/project-access', () => ({
  requireProjectAccess: async () => ({ ok: true, membership: null }), ensureProjectOwner: jest.fn(), listAccessibleProjectIds: jest.fn(), isGlobalProjectAdmin: jest.fn(),
}));
jest.mock('@kubernetes/client-node', () => ({ KubeConfig: class {}, CustomObjectsApi: class {} }));
jest.mock('../../../src/lib/argocd', () => ({ mapArgoStatus: jest.fn() }));
jest.mock('../../../src/lib/project-revision', () => ({ explicitRevision: (v: any) => v, projectRevision: jest.fn() }));
jest.mock('../../../src/lib/k8s', () => ({ argoAppName: () => 'app' }));
jest.mock('../../../src/lib/kube-config', () => ({ loadKubeConfig: jest.fn() }));
jest.mock('../../../src/lib/telemetry-origins', () => ({ requestTelemetryOriginsSync: jest.fn() }));
jest.mock('../../../src/lib/namespace-baseline', () => ({ namespaceBaselineStatus: jest.fn(async (_p: string, env: any) => ({ namespace: env.namespace, policyApplied: true })) }));
const mockRequestBaselines = jest.fn();
const mockSettings = jest.fn(async () => ({ quota: { pods: '30' } }));
jest.mock('../../../src/lib/environment-baselines', () => ({
  requestProjectEnvironmentBaselines: (...a: any[]) => mockRequestBaselines(...a),
  baselineSettings: (...a: any[]) => (mockSettings as any)(...a),
}));
import router from '../../../src/routes/projects';
import { namespaceBaselineStatus } from '../../../src/lib/namespace-baseline';
const app = express(); app.use(express.json(), router);

beforeEach(() => { jest.clearAllMocks(); mockProjects.length = 0; mockEnvs.length = 0; });

it('creates every environment and requests their baselines at once', async () => {
  const res = await request(app).post('/projects').send({ name: 'shop', stack: 'nodejs' });
  expect(res.status).toBe(201);
  expect(mockEnvs.map(e => e.name)).toEqual(['development', 'staging', 'production']);
  const id = mockProjects[0].id;
  expect(mockRequestBaselines).toHaveBeenCalledWith(id);
});

it('reports baseline status with the settings the baseline is applied with', async () => {
  mockProjects.push({ id: 'p1', name: 'shop', isActive: true, environments: [{ id: 'e', name: 'staging', namespace: 'shop-staging-x' }], deployments: [] });
  const res = await request(app).get('/projects/p1');
  expect(res.status).toBe(200);
  expect(res.body.namespaceBaselines).toEqual([{ namespace: 'shop-staging-x', policyApplied: true }]);
  expect(namespaceBaselineStatus).toHaveBeenCalledWith('p1', expect.objectContaining({ name: 'staging' }), undefined, undefined, { quota: { pods: '30' } });
});
