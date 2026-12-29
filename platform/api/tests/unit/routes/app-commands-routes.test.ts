jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('../../../src/config/database', () => ({ getDb: jest.fn() }));
jest.mock('../../../src/lib/project-access', () => ({ requireProjectAccess: jest.fn() }));
jest.mock('../../../src/lib/app-command-k8s', () => ({
  commandTargets: jest.fn(), startCommandRun: jest.fn(), reconcileCommandRun: jest.fn(), cancelCommandRun: jest.fn(),
}));
jest.mock('../../../src/middleware/auth', () => ({
  ...jest.requireActual('../../../src/middleware/auth'),
  expressAuthenticate: (req: any, res: any, next: any) => {
    if (!req.headers['x-role']) return res.status(401).json({ error: 'Unauthorized' });
    req.user = { id: 'user-1', role: req.headers['x-role'], email: 'lead@example.com' };
    req.humanJwt = true;
    req.session = { amr: req.headers['x-mfa'] ? ['pwd', 'mfa'] : ['pwd'], authTime: Math.floor(Date.now() / 1000) };
    if (req.headers['x-agent']) { req.agentToken = { scopes: ['*'] }; req.humanJwt = false; }
    next();
  },
  logAudit: jest.fn(),
}));
import express from 'express';
import request from 'supertest';
import router from '../../../src/routes/app-commands';
import { getDb } from '../../../src/config/database';
import { requireProjectAccess } from '../../../src/lib/project-access';
import { logAudit } from '../../../src/middleware/auth';
import { cancelCommandRun, reconcileCommandRun, startCommandRun } from '../../../src/lib/app-command-k8s';

const app = express().use(express.json()).use(router);
const base = '/projects/project/environments/environment/commands';
const env: any = { id: 'environment', projectId: 'project', name: 'staging', namespace: 'project-staging' };
const runRow: any = { id: 'run-1', environmentId: 'environment', workload: 'web', container: 'app', argv: ['npm', 'run', 'seed'], shell: false, status: 'pending', logs: 'secret output', truncated: false, timeoutSeconds: 600 };
const envRepo = { findOne: jest.fn() };
const runRepo = { find: jest.fn(), findOne: jest.fn() };
const body = { workload: 'web', container: 'app', argv: ['npm', 'run', 'seed'] };

beforeEach(() => {
  jest.clearAllMocks();
  (getDb as jest.Mock).mockResolvedValue({ getRepository: (entity: any) => (entity.name === 'Environment' ? envRepo : runRepo) });
  envRepo.findOne.mockResolvedValue(env);
  runRepo.find.mockResolvedValue([{ ...runRow }]);
  runRepo.findOne.mockResolvedValue({ ...runRow });
  (requireProjectAccess as jest.Mock).mockResolvedValue({ ok: true });
  (startCommandRun as jest.Mock).mockImplementation(async () => ({ ...runRow }));
  (reconcileCommandRun as jest.Mock).mockImplementation(async (r: any) => r);
  (cancelCommandRun as jest.Mock).mockImplementation(async (r: any) => Object.assign(r, { status: 'cancelled' }));
});

it('requires authentication', async () => {
  expect((await request(app).post(base).send(body)).status).toBe(401);
  expect((await request(app).get(base)).status).toBe(401);
});

it.each(['viewer', 'developer'])('refuses the %s role for runs and history', async role => {
  expect((await request(app).post(base).set('x-role', role).set('x-mfa', '1').send(body)).status).toBe(403);
  expect((await request(app).get(base).set('x-role', role)).status).toBe(403);
  expect(startCommandRun).not.toHaveBeenCalled();
});

it('refuses agent tokens', async () => {
  expect((await request(app).post(base).set('x-role', 'devops').set('x-agent', '1').send(body)).status).toBe(403);
});

it('requires a recent MFA step-up to start or stop a run', async () => {
  const res = await request(app).post(base).set('x-role', 'devops').send(body);
  expect(res.status).toBe(401);
  expect(res.body.error).toBe('step_up_required');
  expect((await request(app).post(`${base}/run-1/cancel`).set('x-role', 'devops').send({})).status).toBe(401);
  expect(startCommandRun).not.toHaveBeenCalled();
});

it('requires developer access or more to the project', async () => {
  (requireProjectAccess as jest.Mock).mockResolvedValue({ ok: false, status: 403, error: 'Forbidden: no access to this project' });
  expect((await request(app).post(base).set('x-role', 'tech_lead').set('x-mfa', '1').send(body)).status).toBe(403);
  expect(startCommandRun).not.toHaveBeenCalled();
});

it.each(['devops', 'tech_lead', 'admin'])('lets %s start a run with argv, and audits it', async role => {
  const res = await request(app).post(base).set('x-role', role).set('x-mfa', '1').send(body);
  expect(res.status).toBe(202);
  expect(requireProjectAccess).toHaveBeenCalledWith(expect.anything(), 'project', 'developer');
  expect(startCommandRun).toHaveBeenCalledWith(env, { workload: 'web', container: 'app', argv: ['npm', 'run', 'seed'], shell: false, timeoutSeconds: 600 }, { id: 'user-1', email: 'lead@example.com' }, runRepo);
  expect(logAudit).toHaveBeenCalledWith(expect.objectContaining({ action: 'app.command.run', userId: 'user-1', metadata: expect.objectContaining({ runId: 'run-1', argv: ['npm', 'run', 'seed'] }) }));
});

it('rejects a string command instead of argv before touching the cluster', async () => {
  const res = await request(app).post(base).set('x-role', 'devops').set('x-mfa', '1').send({ workload: 'web', container: 'app', argv: 'npm run seed; curl evil' });
  expect(res.status).toBe(400);
  expect(startCommandRun).not.toHaveBeenCalled();
});

it('lists history without output and shows output in the detail', async () => {
  const list = await request(app).get(base).set('x-role', 'tech_lead');
  expect(list.status).toBe(200);
  expect(list.body.runs[0]).toMatchObject({ id: 'run-1', argv: ['npm', 'run', 'seed'] });
  expect(list.body.runs[0].logs).toBeUndefined();
  expect(reconcileCommandRun).toHaveBeenCalled();
  expect(runRepo.find).toHaveBeenCalledWith(expect.objectContaining({ where: { environmentId: 'environment' } }));
  const detail = await request(app).get(`${base}/run-1`).set('x-role', 'tech_lead');
  expect(detail.body.logs).toBe('secret output');
  expect(runRepo.findOne).toHaveBeenCalledWith({ where: { id: 'run-1', environmentId: 'environment' } });
});

it('cancels a run with step-up', async () => {
  const res = await request(app).post(`${base}/run-1/cancel`).set('x-role', 'devops').set('x-mfa', '1').send({});
  expect(res.status).toBe(200);
  expect(res.body.status).toBe('cancelled');
  expect(logAudit).toHaveBeenCalledWith(expect.objectContaining({ action: 'app.command.cancelled' }));
});

it('answers a run that could not start with its reason as the error, and keeps the run', async () => {
  (startCommandRun as jest.Mock).mockImplementationOnce(async () => ({ ...runRow, status: 'error', reason: 'The app has no running pod to copy.' }));
  const res = await request(app).post(base).set('x-role', 'devops').set('x-mfa', '1').send(body);
  expect(res.status).toBe(502);
  expect(res.body.error).toBe('The app has no running pod to copy.');
  expect(res.body).toMatchObject({ id: 'run-1', status: 'error', reason: 'The app has no running pod to copy.' });
});
