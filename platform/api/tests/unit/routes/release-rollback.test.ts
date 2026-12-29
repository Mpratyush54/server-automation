import express from 'express';
import request from 'supertest';
const mockRows: any[] = [];
const mockRepo = {
  findOne: jest.fn(async ({ where }: any) => mockRows.find(r => r.id === where.id) || null),
  find: jest.fn(async ({ where }: any) => mockRows.filter(r => r.projectId === where.projectId && r.environmentId === where.environmentId)),
  save: jest.fn(async (d: any) => ({ id: 'rollback', ...d })),
  update: jest.fn(async () => ({ affected: 1 })),
  create: jest.fn((d: any) => d),
};
const mockEnvRepo = { findOne: jest.fn(async () => ({ id: 'env', projectId: 'p', name: 'production', namespace: 'p-production' })), find: jest.fn(async () => []) };
jest.mock('../../../src/config/database', () => ({ getDb: async () => ({ getRepository: (e: any) => e.name === 'Deployment' ? mockRepo : mockEnvRepo }) }));
jest.mock('../../../src/middleware/auth', () => ({ expressAuthenticate: (req: any, _res: any, next: any) => { req.user = { id: 'user' }; next(); }, expressRequireRole: () => (_req: any, _res: any, next: any) => next(), logAudit: jest.fn() }));
jest.mock('../../../src/lib/project-access', () => ({ requireProjectAccess: jest.fn(async () => ({ ok: true })) }));
jest.mock('../../../src/lib/project-revision', () => ({ projectRevision: jest.fn() }));
jest.mock('../../../src/lib/k8s', () => ({ operateProjectWorkloads: jest.fn(async () => undefined) }));
jest.mock('../../../src/lib/deploy-op', () => ({ DEPLOY_OPERATION: 'deployment.deploy' }));
jest.mock('../../../src/lib/operations', () => ({ newOperationId: () => 'operation', createOperation: jest.fn(), runOperation: jest.fn(async () => ({})) }));
jest.mock('../../../src/lib/locks', () => ({ projectLockKey: () => 'lock', acquireLock: jest.fn(async () => ({ release: jest.fn() })), getLockHolder: jest.fn(), LockBusyError: class extends Error {} }));
jest.mock('../../../src/middleware/idempotency', () => ({ idempotency: () => (_req: any, _res: any, next: any) => next() }));
import router from '../../../src/routes/deployments';
import { createOperation } from '../../../src/lib/operations';
import { requireProjectAccess } from '../../../src/lib/project-access';
import { operateProjectWorkloads } from '../../../src/lib/k8s';
const app = express(); app.use(express.json(), router);

const sha = (c: string) => c.repeat(40);
const at = (minutes: number) => new Date(Date.UTC(2026, 11, 1, 10, minutes));
const row = (id: string, minutes: number, over: any = {}) => ({
  id, projectId: 'p', environmentId: 'env', status: 'deployed', version: id, branch: 'main', imageTag: `img:${id}`, commitSha: sha(id[0]),
  createdAt: at(minutes), deployedAt: at(minutes + 1), metadata: {}, ...over,
});
const seed = (...rows: any[]) => { mockRows.length = 0; mockRows.push(...rows); };
const rollback = (deploymentId: string) => request(app).post('/rollback').send({ deploymentId, reason: 'Latency regression' });

beforeEach(() => { jest.clearAllMocks(); (requireProjectAccess as jest.Mock).mockResolvedValue({ ok: true }); });

it('restores the previous image and SHA using the durable deploy operation', async () => {
  seed(row('a', 0, { status: 'superseded', metadata: { gitPath: 'k8s', grafanaAnnotationId: 123 } }), row('b', 10));
  const result = await rollback('b');
  expect(result.status).toBe(201);
  expect(mockRepo.create).toHaveBeenCalledWith(expect.objectContaining({ imageTag: 'img:a', commitSha: sha('a'), status: 'pending',
    metadata: expect.objectContaining({ rollbackFrom: 'b', rollbackTarget: 'a', rollbackReason: 'Latency regression', gitPath: 'k8s' }) }));
  expect(createOperation).toHaveBeenCalledWith('deployment.deploy', expect.objectContaining({ lockKey: 'lock', state: { deploymentId: 'rollback' } }));
  expect(mockRepo.create.mock.calls[0][0].metadata.grafanaAnnotationId).toBeUndefined();
});

it('rejects stale actions instead of rolling back a newer release', async () => {
  seed(row('a', 0, { status: 'superseded' }), row('b', 10), row('c', 20));
  expect((await rollback('b')).status).toBe(409);
  expect(createOperation).not.toHaveBeenCalled();
});

it('requires a recorded reason', async () => {
  seed(row('a', 0), row('b', 10));
  expect((await request(app).post('/rollback').send({ deploymentId: 'b' })).status).toBe(400);
});

it('enforces project access', async () => {
  seed(row('a', 0), row('b', 10));
  (requireProjectAccess as jest.Mock).mockResolvedValue({ ok: false, status: 403, error: 'Forbidden' });
  expect((await rollback('b')).status).toBe(403);
  expect(createOperation).not.toHaveBeenCalled();
});

it('does not create a deployment when there is no prior successful target', async () => {
  seed(row('b', 10));
  expect((await rollback('b')).status).toBe(409);
  expect(createOperation).not.toHaveBeenCalled();
});

it('A, B, rollback, rollback: the second rollback never returns to the rolled-back release B', async () => {
  // After the first rollback: C restored A, and B was marked rolled back.
  seed(
    row('a', 0, { status: 'superseded' }),
    row('b', 10, { status: 'rolled_back' }),
    row('c', 20, { imageTag: 'img:a', commitSha: sha('a'), metadata: { rollbackFrom: 'b', rollbackTarget: 'a' } }),
  );
  const result = await rollback('c');
  expect(result.status).toBe(409);
  expect(result.body.error).toBe('No earlier release to roll back to');
  expect(mockRepo.create).not.toHaveBeenCalled();
});

it('a second rollback goes further back than the release the first one restored', async () => {
  seed(
    row('z', -10, { status: 'superseded', commitSha: sha('d') }),
    row('a', 0, { status: 'superseded' }),
    row('b', 10, { status: 'rolled_back' }),
    row('c', 20, { imageTag: 'img:a', commitSha: sha('a'), metadata: { rollbackFrom: 'b', rollbackTarget: 'a' } }),
  );
  expect((await rollback('c')).status).toBe(201);
  expect(mockRepo.create).toHaveBeenCalledWith(expect.objectContaining({ imageTag: 'img:z', commitSha: sha('d') }));
});

it('skips earlier rows of the release that runs now', async () => {
  seed(row('a', 0, { status: 'superseded' }), row('b', 10, { status: 'superseded', imageTag: 'img:x', commitSha: sha('x') }), row('c', 20, { imageTag: 'img:x', commitSha: sha('x') }));
  expect((await rollback('c')).status).toBe(201);
  expect(mockRepo.create).toHaveBeenCalledWith(expect.objectContaining({ imageTag: 'img:a' }));
});

it('refuses to roll back to a release with no pinned commit', async () => {
  seed(row('a', 0, { status: 'superseded', commitSha: 'unknown' }), row('b', 10));
  const result = await rollback('b');
  expect(result.status).toBe(409);
  expect(result.body.code).toBe('rollback_target_unpinned');
  expect(createOperation).not.toHaveBeenCalled();
});

describe('restart', () => {
  it('restarts the current workload without changing any status, whichever row was clicked', async () => {
    seed(row('a', 0, { status: 'superseded' }), row('b', 10));
    const result = await request(app).post('/deployments/a/restart').send({});
    expect(result.status).toBe(200);
    expect(result.body.deployment.id).toBe('b');
    expect(operateProjectWorkloads).toHaveBeenCalledWith('p-production', 'p-production', 'restart', undefined);
    expect(mockRepo.save).not.toHaveBeenCalled();
    expect(mockRepo.update).toHaveBeenCalledWith('b', { metadata: expect.objectContaining({ lastRestartAt: expect.any(String) }) });
    expect(mockRepo.update.mock.calls.flat().some((p: any) => p && p.status)).toBe(false);
  });

  it('treats a successful row without a deploy time as older than any deployed one (NULLS LAST)', async () => {
    seed(row('b', 10), row('old', 30, { deployedAt: null }));
    const result = await request(app).post('/deployments/old/restart').send({});
    expect(result.body.deployment.id).toBe('b');
  });

  it('refuses when nothing runs in the environment', async () => {
    seed(row('a', 0, { status: 'failed', deployedAt: null }));
    expect((await request(app).post('/deployments/a/restart').send({})).status).toBe(409);
    expect(operateProjectWorkloads).not.toHaveBeenCalled();
  });
});
