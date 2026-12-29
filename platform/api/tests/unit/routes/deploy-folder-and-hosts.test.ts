/**
 * POST /deploy keeps the folder per environment and refuses hosts other environments own;
 * the deploy form's validation call and the per-environment folder setting.
 */
import express from 'express';
import request from 'supertest';

const env: any = { id: 'env-dev', name: 'development', namespace: 'shop-dev', domain: 'shop-dev.example.com', projectId: 'shop', isActive: true, deployFolder: null };
const project: any = { id: 'shop', name: 'shop', repositoryUrl: 'https://github.com/acme/shop', domain: 'example.com', isActive: true, deletedAt: null, defaultBranch: 'main' };
const mockEnvRepo = {
  findOne: jest.fn(async () => env),
  find: jest.fn(async () => [env]),
  save: jest.fn(async (e: any) => e),
};
const mockProjectRepo = { findOne: jest.fn(async () => project), update: jest.fn() };
const mockDeploymentRepo = { create: jest.fn((d: any) => d), save: jest.fn(async (d: any) => ({ ...d, id: 'dep-1' })) };
jest.mock('../../../src/config/database', () => ({
  getDb: async () => ({ getRepository: (e: any) => ({ Environment: mockEnvRepo, Project: mockProjectRepo, Deployment: mockDeploymentRepo } as any)[e.name] }),
}));
const mockAudit = jest.fn(async (..._a: any[]) => undefined);
jest.mock('../../../src/middleware/auth', () => ({
  expressAuthenticate: (req: any, _res: any, next: any) => {
    req.user = { id: 'u1', role: 'devops' };
    if (req.headers['x-test-agent']) req.agentToken = { kind: 'agent_token', name: 'github-actions' };
    else req.humanJwt = true;
    next();
  },
  expressRequireRole: () => (_req: any, _res: any, next: any) => next(),
  logAudit: (...a: any[]) => mockAudit(...a),
}));
jest.mock('../../../src/middleware/idempotency', () => ({ idempotency: () => (_req: any, _res: any, next: any) => next() }));
const mockAccess = jest.fn(async (..._a: any[]) => ({ ok: true }));
jest.mock('../../../src/lib/project-access', () => ({ requireProjectAccess: (...a: any[]) => mockAccess(...a) }));
jest.mock('../../../src/lib/k8s', () => ({
  argoAppName: () => 'shop-dev', previewNamespace: (id: string) => `preview-${id}`, previewResourceName: () => 'preview',
  operateProjectWorkloads: jest.fn(), terminateK8sPreview: jest.fn(),
}));
const mockCreateOperation = jest.fn(async (..._a: any[]) => ({}));
jest.mock('../../../src/lib/operations', () => ({
  createOperation: (...a: any[]) => mockCreateOperation(...a), newOperationId: () => 'op-1', runOperation: jest.fn(async () => undefined),
}));
jest.mock('../../../src/lib/deploy-op', () => ({ DEPLOY_OPERATION: 'deployment.deploy' }));
const mockDeployFit = jest.fn(async (..._a: any[]) => null as any);
jest.mock('../../../src/lib/capacity-fit', () => ({ deployFitCheck: (...a: any[]) => mockDeployFit(...a) }));
const mockFindConflicts = jest.fn(async (..._a: any[]) => [] as any[]);
jest.mock('../../../src/lib/host-conflicts', () => {
  const actual = jest.requireActual('../../../src/lib/host-conflicts');
  return {
    ...actual,
    findHostConflicts: (...a: any[]) => mockFindConflicts(...a),
    assertHostsFree: async (opts: any) => {
      const conflicts = await mockFindConflicts(opts);
      if (conflicts.length) throw new actual.HostConflictError(conflicts, opts.projectId);
    },
  };
});
const mockSetPath = jest.fn(async (..._a: any[]) => true);
jest.mock('../../../src/lib/argocd', () => ({ argoClient: () => ({}), setArgoSourcePath: (...a: any[]) => mockSetPath(...a) }));

import deploymentRoutes from '../../../src/routes/deployments';
import environmentDeployRoutes from '../../../src/routes/environment-deploy';
import { rollbackMetadata } from '../../../src/routes/deployments';
import { setCoordinationRedisForTests } from '../../../src/lib/coord-redis';
import { resetMemoryLocksForTests } from '../../../src/lib/locks';

const app = express();
app.use(express.json(), deploymentRoutes, environmentDeployRoutes);

const prodConflict = { host: 'shop-dev.example.com', source: 'cairn', projectId: 'shop', projectName: 'shop', environmentId: 'env-prod', environmentName: 'production' };

beforeEach(() => {
  jest.clearAllMocks();
  env.deployFolder = null;
  mockFindConflicts.mockResolvedValue([]);
  setCoordinationRedisForTests(null);
  resetMemoryLocksForTests();
});

describe('POST /deploy', () => {
  const body = { projectId: 'shop', environmentId: 'env-dev', branch: 'develop', gitPath: 'k8s-preview' };

  it('saves the folder the form gave on the environment and passes it to the deploy', async () => {
    const res = await request(app).post('/deploy').send(body);
    expect(res.status).toBe(201);
    expect(mockEnvRepo.save).toHaveBeenCalledWith(expect.objectContaining({ id: 'env-dev', deployFolder: 'k8s-preview' }));
    expect(mockDeploymentRepo.create.mock.calls[0][0].metadata.gitPath).toBe('k8s-preview');
    expect(mockCreateOperation.mock.calls[0][1].input).toEqual(expect.objectContaining({ gitPath: 'k8s-preview' }));
    expect(mockAudit).toHaveBeenCalledWith(expect.objectContaining({ action: 'environment.deploy_folder_changed', metadata: expect.objectContaining({ from: null, to: 'k8s-preview' }) }));
  });

  it('keeps the stored folder when the form sends none', async () => {
    env.deployFolder = 'k8s-preview';
    const res = await request(app).post('/deploy').send({ ...body, gitPath: undefined });
    expect(res.status).toBe(201);
    expect(mockEnvRepo.save).not.toHaveBeenCalled();
    expect(mockDeploymentRepo.create.mock.calls[0][0].metadata.gitPath).toBe('k8s-preview');
  });

  it('a person\'s deploy is not labelled CI even when the body claims it', async () => {
    const res = await request(app).post('/deploy').send({ ...body, source: 'ci' });
    expect(res.status).toBe(201);
    expect(mockDeploymentRepo.create.mock.calls[0][0].metadata.trigger).toBeUndefined();
  });

  it('an agent token deploy is labelled CI', async () => {
    const res = await request(app).post('/deploy').set('x-test-agent', '1').send(body);
    expect(res.status).toBe(201);
    expect(mockDeploymentRepo.create.mock.calls[0][0].metadata).toMatchObject({ trigger: 'ci', triggeredVia: 'github-actions' });
  });

  it('refuses folders outside the repository', async () => {
    const res = await request(app).post('/deploy').send({ ...body, gitPath: '../secrets' });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('invalid_deploy_folder');
    expect(mockDeploymentRepo.save).not.toHaveBeenCalled();
  });

  it('refuses a host another environment owns with 409 naming it', async () => {
    mockFindConflicts.mockResolvedValue([prodConflict]);
    const res = await request(app).post('/deploy').send(body);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('host_conflict');
    expect(res.body.error).toContain('the production environment of this project');
    expect(mockFindConflicts).toHaveBeenCalledWith(expect.objectContaining({ projectId: 'shop', environmentId: 'env-dev', hosts: ['shop-dev.example.com'] }));
    expect(mockDeploymentRepo.save).not.toHaveBeenCalled();
    expect(mockEnvRepo.save).not.toHaveBeenCalled();
  });
});

describe('POST /projects/:projectId/deploy/validate', () => {
  it('reports the folder and host checks before submit', async () => {
    mockFindConflicts.mockResolvedValue([prodConflict]);
    const res = await request(app).post('/projects/shop/deploy/validate').send({ environmentId: 'env-dev', gitPath: '/abs' });
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(false);
    expect(res.body.folderError).toContain('relative');
    expect(res.body.host).toBe('shop-dev.example.com');
    expect(res.body.conflicts[0].message).toContain('production');
    expect(mockAccess.mock.calls[0][2]).toBe('developer');
  });

  it('is ok for a valid folder and a free host', async () => {
    env.deployFolder = 'k8s-preview';
    const res = await request(app).post('/projects/shop/deploy/validate').send({ environmentId: 'env-dev' });
    expect(res.body).toEqual(expect.objectContaining({ ok: true, deployFolder: 'k8s-preview', savedDeployFolder: 'k8s-preview', folderError: null, conflicts: [] }));
  });

  it('returns a capacity warning without blocking the deploy', async () => {
    env.deployFolder = 'k8s-preview';
    mockDeployFit.mockResolvedValueOnce({ fits: false, message: "Won't fit: needs 1 CPU more, 0.5 CPU free." });
    const res = await request(app).post('/projects/shop/deploy/validate').send({ environmentId: 'env-dev' });
    expect(res.body.ok).toBe(true);
    expect(res.body.capacity).toEqual(expect.objectContaining({ fits: false, message: expect.stringContaining("Won't fit") }));
  });
});

describe('PUT /projects/:projectId/environments/:environmentId/deploy-folder', () => {
  it('saves the folder, points the existing Application at it and needs devops access', async () => {
    const res = await request(app).put('/projects/shop/environments/env-dev/deploy-folder').send({ deployFolder: 'k8s-preview/' });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ id: 'env-dev', deployFolder: 'k8s-preview', applied: 'updated' });
    expect(mockEnvRepo.save).toHaveBeenCalledWith(expect.objectContaining({ deployFolder: 'k8s-preview' }));
    expect(mockSetPath).toHaveBeenCalledWith(expect.anything(), 'shop-dev', 'k8s-preview');
    expect(mockAccess.mock.calls[0][2]).toBe('devops');
  });

  it('clears the folder without touching the Application, and refuses invalid paths', async () => {
    const cleared = await request(app).put('/projects/shop/environments/env-dev/deploy-folder').send({ deployFolder: '' });
    expect(cleared.body).toEqual({ id: 'env-dev', deployFolder: null, applied: 'kept' });
    expect(mockSetPath).not.toHaveBeenCalled();
    const bad = await request(app).put('/projects/shop/environments/env-dev/deploy-folder').send({ deployFolder: 'a/../../b' });
    expect(bad.status).toBe(400);
  });

  it('denies other projects', async () => {
    mockAccess.mockResolvedValueOnce({ ok: false, status: 403, error: 'Forbidden' } as any);
    const res = await request(app).put('/projects/other/environments/env-dev/deploy-folder').send({ deployFolder: 'k8s' });
    expect(res.status).toBe(403);
    expect(mockEnvRepo.save).not.toHaveBeenCalled();
  });
});

it('a rollback does not copy the markers of a recorded Argo CD sync', () => {
  expect(rollbackMetadata({ gitPath: 'k8s-preview', source: 'argocd-sync', argoSyncKey: 'k', error: 'x', failureReasons: ['x'], operationId: 'o' }))
    .toEqual({ gitPath: 'k8s-preview' });
});
