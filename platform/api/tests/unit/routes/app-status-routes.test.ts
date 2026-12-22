jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('../../../src/config/database', () => ({ getDb: jest.fn() }));
jest.mock('../../../src/lib/project-access', () => ({ requireProjectAccess: jest.fn() }));
jest.mock('../../../src/lib/app-status', () => ({
  ...jest.requireActual('../../../src/lib/app-status'),
  listEnvironmentPods: jest.fn(), listEnvironmentEvents: jest.fn(), readContainerLogs: jest.fn(), environmentVariableStatus: jest.fn(),
}));
jest.mock('../../../src/middleware/auth', () => ({
  ...jest.requireActual('../../../src/middleware/auth'),
  expressAuthenticate: (req: any, res: any, next: any) => {
    if (!req.headers['x-role']) return res.status(401).json({ error: 'Unauthorized' });
    req.user = { id: 'user', role: req.headers['x-role'] };
    if (req.headers['x-scopes']) req.agentToken = { scopes: String(req.headers['x-scopes']).split(',') };
    next();
  },
}));
import express from 'express';
import request from 'supertest';
import router from '../../../src/routes/app-status';
import { getDb } from '../../../src/config/database';
import { requireProjectAccess } from '../../../src/lib/project-access';
import { AppStatusError, environmentVariableStatus, listEnvironmentEvents, listEnvironmentPods, readContainerLogs } from '../../../src/lib/app-status';

const app = express().use(router);
const base = '/projects/project/environments/environment';
const env: any = { id: 'environment', projectId: 'project', namespace: 'project-production', name: 'production' };
const repo = { findOne: jest.fn(), find: jest.fn() };

beforeEach(() => {
  jest.clearAllMocks();
  (getDb as jest.Mock).mockResolvedValue({ getRepository: () => repo });
  repo.findOne.mockResolvedValue(env);
  repo.find.mockResolvedValue([]);
  (requireProjectAccess as jest.Mock).mockResolvedValue({ ok: true });
  (listEnvironmentPods as jest.Mock).mockResolvedValue({ pods: [] });
  (listEnvironmentEvents as jest.Mock).mockResolvedValue({ events: [] });
  (readContainerLogs as jest.Mock).mockResolvedValue({ logs: 'ok' });
  (environmentVariableStatus as jest.Mock).mockResolvedValue({ workloads: [] });
});

it('requires authentication', async () => {
  for (const path of ['pods', 'events', 'pods/web-1/logs', 'env-status']) expect((await request(app).get(`${base}/${path}`)).status).toBe(401);
});

it('lets project viewers read every view, scoped to the project', async () => {
  for (const path of ['pods', 'events', 'pods/web-1/logs', 'env-status']) expect((await request(app).get(`${base}/${path}`).set('x-role', 'viewer')).status).toBe(200);
  expect(requireProjectAccess).toHaveBeenCalledWith(expect.anything(), 'project', 'viewer');
  expect(repo.findOne).toHaveBeenCalledWith({ where: { id: 'environment', projectId: 'project' } });
});

it('refuses people without project access before reading the cluster', async () => {
  (requireProjectAccess as jest.Mock).mockResolvedValue({ ok: false, status: 403, error: 'Forbidden: no access to this project' });
  expect((await request(app).get(`${base}/pods`).set('x-role', 'developer')).status).toBe(403);
  expect(listEnvironmentPods).not.toHaveBeenCalled();
});

it('passes log options through and requires logs:read for agent tokens', async () => {
  await request(app).get(`${base}/pods/web-1/logs?container=app&previous=true&tailLines=50`).set('x-role', 'viewer');
  expect(readContainerLogs).toHaveBeenCalledWith(env, 'web-1', { container: 'app', previous: true, tailLines: 50 });
  expect((await request(app).get(`${base}/pods/web-1/logs`).set('x-role', 'viewer').set('x-scopes', 'projects:read')).status).toBe(403);
  expect((await request(app).get(`${base}/pods/web-1/logs`).set('x-role', 'viewer').set('x-scopes', 'projects:read,logs:read')).status).toBe(200);
  expect((await request(app).get(`${base}/pods`).set('x-role', 'viewer').set('x-scopes', 'projects:read')).status).toBe(200);
});

it('passes event filters and maps errors', async () => {
  await request(app).get(`${base}/events?object=web&type=Warning`).set('x-role', 'viewer');
  expect(listEnvironmentEvents).toHaveBeenCalledWith(env, { object: 'web', type: 'Warning' });
  (readContainerLogs as jest.Mock).mockRejectedValueOnce(new AppStatusError('Pod not found in this environment', 404));
  expect((await request(app).get(`${base}/pods/x/logs`).set('x-role', 'viewer')).status).toBe(404);
  (environmentVariableStatus as jest.Mock).mockRejectedValueOnce(new Error('connect ECONNREFUSED'));
  const res = await request(app).get(`${base}/env-status`).set('x-role', 'viewer');
  expect(res.status).toBe(503);
  expect(res.body.error).not.toContain('ECONNREFUSED');
  repo.findOne.mockResolvedValueOnce(null);
  expect((await request(app).get(`${base}/pods`).set('x-role', 'viewer')).status).toBe(404);
});

it('checks Cairn variables for overrides without values for viewers and agent tokens', async () => {
  repo.find.mockImplementation(async ({ where }: any) => (where.isActive
    ? [{ key: 'API_KEY', environmentId: null, encryptedValue: 'not-decrypted' }]
    : [{ key: 'EMAIL_PROVIDER', value: 'ses', environmentId: 'environment', isSecret: false }, { key: 'OTHER_ENV', value: 'x', environmentId: 'staging-id', isSecret: false }]));
  for (const scopes of [undefined, 'projects:read']) {
    (environmentVariableStatus as jest.Mock).mockClear();
    const req = request(app).get(`${base}/env-status`).set('x-role', 'viewer');
    expect((await (scopes ? req.set('x-scopes', scopes) : req)).status).toBe(200);
    expect(environmentVariableStatus).toHaveBeenCalledWith(env, undefined, {
      variables: [{ key: 'EMAIL_PROVIDER', type: 'plain' }, { key: 'API_KEY', type: 'secret' }],
      revealValues: false,
    });
  }
});
