jest.mock('../../../src/config/database', () => ({ getDb: jest.fn() }));
jest.mock('../../../src/lib/app-resources-k8s', () => ({ applyEnvironmentResources: jest.fn(), readEnvironmentResources: jest.fn() }));
jest.mock('../../../src/lib/project-access', () => ({ requireProjectAccess: jest.fn() }));
jest.mock('../../../src/lib/locks', () => ({
  ...jest.requireActual('../../../src/lib/locks'), acquireLock: jest.fn(), getLockHolder: jest.fn(),
}));
jest.mock('../../../src/middleware/auth', () => ({
  ...jest.requireActual('../../../src/middleware/auth'),
  expressAuthenticate: (req: any, res: any, next: any) => {
    if (!req.headers['x-role']) return res.status(401).json({ error: 'Unauthorized' });
    req.user = { id: 'user', role: req.headers['x-role'] };
    if (req.headers['x-agent']) req.agentToken = { scopes: ['*'] };
    next();
  }, logAudit: jest.fn(),
}));
import express from 'express';
import request from 'supertest';
import router from '../../../src/routes/app-resources';
import { getDb } from '../../../src/config/database';
import { requireProjectAccess } from '../../../src/lib/project-access';
import { acquireLock } from '../../../src/lib/locks';
import { logAudit } from '../../../src/middleware/auth';
import { applyEnvironmentResources, readEnvironmentResources } from '../../../src/lib/app-resources-k8s';
import { ResourceSettingsError } from '../../../src/lib/app-resources';

const app = express().use(express.json()).use(router);
const path = '/projects/project/environments/environment/resources';
const body = { requests: { cpu: '200m', memory: '256Mi' }, limits: { cpu: '1', memory: '1Gi' } };
const env: any = { id: 'environment', projectId: 'project', namespace: 'project-staging', name: 'staging', resources: null };
const repo = { findOne: jest.fn(), find: jest.fn(), save: jest.fn() };
const release = jest.fn();

beforeEach(() => {
  jest.clearAllMocks();
  env.resources = null;
  (getDb as jest.Mock).mockResolvedValue({ getRepository: () => repo });
  repo.findOne.mockResolvedValue(env); repo.find.mockResolvedValue([env]); repo.save.mockResolvedValue(env);
  (requireProjectAccess as jest.Mock).mockResolvedValue({ ok: true });
  (acquireLock as jest.Mock).mockResolvedValue({ release });
  (applyEnvironmentResources as jest.Mock).mockResolvedValue({ updated: 1, validated: true });
  (readEnvironmentResources as jest.Mock).mockResolvedValue({ settings: null, workloads: [] });
});

it('requires authentication', async () => {
  expect((await request(app).get(path)).status).toBe(401);
  expect((await request(app).put(path).send(body)).status).toBe(401);
});

it.each(['viewer', 'developer', 'tech_lead'])('forbids writes by %s', async role => {
  expect((await request(app).put(path).set('x-role', role).send(body)).status).toBe(403);
  expect((await request(app).delete(path).set('x-role', role)).status).toBe(403);
  expect(applyEnvironmentResources).not.toHaveBeenCalled();
});

it('forbids agent tokens on writes', async () => {
  expect((await request(app).put(path).set('x-role', 'devops').set('x-agent', '1').send(body)).status).toBe(403);
});

it('lets project viewers read, scoped to the project', async () => {
  expect((await request(app).get(path).set('x-role', 'viewer')).status).toBe(200);
  expect(requireProjectAccess).toHaveBeenCalledWith(expect.anything(), 'project', 'viewer');
  expect(repo.findOne).toHaveBeenCalledWith({ where: { id: 'environment', projectId: 'project' } });
});

it('validates, applies under the deploy lock, stores and audits', async () => {
  const res = await request(app).put(path).set('x-role', 'devops').send(body);
  expect(res.status).toBe(200);
  expect(res.body.updatedWorkloads).toBe(1);
  expect(requireProjectAccess).toHaveBeenCalledWith(expect.anything(), 'project', 'devops');
  expect(acquireLock).toHaveBeenCalledWith('lock:project:project:deploy:environment', expect.anything());
  expect(applyEnvironmentResources).toHaveBeenCalledWith(env, body);
  expect(env.resources).toEqual(body);
  expect(logAudit).toHaveBeenCalledWith(expect.objectContaining({ action: 'environment.resources.updated', targetId: 'environment' }));
  expect(release).toHaveBeenCalled();
});

it('resets to the built-in values', async () => {
  env.resources = body;
  expect((await request(app).delete(path).set('x-role', 'admin')).status).toBe(200);
  expect(applyEnvironmentResources).toHaveBeenCalledWith(env, null);
  expect(env.resources).toBeNull();
});

it('returns the quota message and keeps the stored values when the cluster refuses', async () => {
  (applyEnvironmentResources as jest.Mock).mockRejectedValueOnce(new ResourceSettingsError('Memory limit 2Gi × 2 pods needs 4Gi', 409));
  const res = await request(app).put(path).set('x-role', 'devops').send(body);
  expect(res.status).toBe(409);
  expect(res.body.error).toContain('needs 4Gi');
  expect(repo.save).not.toHaveBeenCalled();
  expect(release).toHaveBeenCalled();
});

it('rejects invalid values before taking the lock', async () => {
  const res = await request(app).put(path).set('x-role', 'devops').send({ requests: { cpu: '2', memory: '256Mi' }, limits: { cpu: '1', memory: '1Gi' } });
  expect(res.status).toBe(400);
  expect(acquireLock).not.toHaveBeenCalled();
});
