/**
 * Typed agent actions (routes/agent-actions.ts): approval lifecycle, scopes, no self-approval,
 * four eyes for destructive actions, expiry, write-only values and audit attribution
 * ("agent X on behalf of person Y"). The executor is mocked; its request shape is asserted.
 */
import { MemoryRepo } from '../helpers/memory-repo';

jest.mock('../../src/lib/agent-action-exec', () => ({
  executeAgentAction: jest.fn(),
}));

const repos: Record<string, MemoryRepo<any>> = {};
function repo(name: string): MemoryRepo<any> {
  if (!repos[name]) repos[name] = new MemoryRepo<any>();
  return repos[name];
}

jest.mock('../../src/config/database', () => ({
  getDb: jest.fn().mockImplementation(async () => ({
    getRepository: (entity: any) => repo(typeof entity === 'string' ? entity : entity?.name),
  })),
}));

import express from 'express';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import agentActionRoutes from '../../src/routes/agent-actions';
import agentTokenRoutes from '../../src/routes/agent-tokens';
import agentCommandRoutes from '../../src/routes/agent-commands';
import { executeAgentAction } from '../../src/lib/agent-action-exec';
import { decryptValue } from '../../src/lib/secrets-encryption';

const execMock = executeAgentAction as jest.MockedFunction<typeof executeAgentAction>;
const JWT_SECRET = 'plat-super-secret-key';
const MASTER_KEY = 'test-master-key-for-agent-actions';

const USERS = {
  admin: { id: '00000000-0000-4000-8000-000000000001', email: 'admin@example.test', name: 'Ada Admin', role: 'admin', roleId: null, isActive: true },
  ops: { id: '00000000-0000-4000-8000-000000000002', email: 'ops@example.test', name: 'Olu Ops', role: 'devops', roleId: null, isActive: true },
  lead: { id: '00000000-0000-4000-8000-000000000003', email: 'lead@example.test', name: 'Lee Lead', role: 'tech_lead', roleId: null, isActive: true },
  dev: { id: '00000000-0000-4000-8000-000000000004', email: 'dev@example.test', name: 'Dee Dev', role: 'developer', roleId: null, isActive: true },
};
const PROJECT_ID = '10000000-0000-4000-8000-000000000001';
const STAGING_ID = '20000000-0000-4000-8000-000000000001';
const PROD_ID = '20000000-0000-4000-8000-000000000002';
const DEPLOYMENT_ID = '30000000-0000-4000-8000-000000000001';

const sign = (u: typeof USERS.admin) => jwt.sign({ id: u.id, email: u.email, name: u.name, role: u.role }, JWT_SECRET, { expiresIn: '1h' });

interface TokenSpec { name: string; owner: keyof typeof USERS | null; scopes: string[] }
const TOKENS: Record<string, TokenSpec> = {
  devToken: { name: 'dee-laptop', owner: 'dev', scopes: ['projects:read', 'actions:deploy', 'actions:env', 'actions:autoscaling'] },
  adminToken: { name: 'ada-cursor', owner: 'admin', scopes: ['actions:deploy', 'actions:rollback', 'actions:env', 'actions:autoscaling', 'actions:deploy-folder'] },
  orphanToken: { name: 'legacy-shared', owner: null, scopes: ['actions:deploy'] },
};
const RAW: Record<string, string> = {};

let app: express.Express;

beforeAll(() => {
  process.env.JWT_SECRET = JWT_SECRET;
  process.env.NODE_ENV = 'test';
  app = express();
  app.use(express.json());
  app.use('/api', agentTokenRoutes, agentCommandRoutes, agentActionRoutes);
});

beforeEach(() => {
  for (const k of Object.keys(repos)) delete repos[k];
  execMock.mockReset().mockResolvedValue({ ok: true, status: 201, body: { id: 'dep-1', status: 'pending' } });
  process.env.SECRETS_ENCRYPTION_KEY = MASTER_KEY;
  delete process.env.AGENT_APPROVAL_ALLOW_OWNER;

  for (const u of Object.values(USERS)) repo('User').rows.push({ ...u });
  repo('Project').rows.push({ id: PROJECT_ID, name: 'shop', isActive: true, deletedAt: null });
  repo('Environment').rows.push(
    { id: STAGING_ID, projectId: PROJECT_ID, name: 'staging', namespace: 'shop-staging' },
    { id: PROD_ID, projectId: PROJECT_ID, name: 'production', namespace: 'shop-production' },
  );
  // The tech lead is a project developer; the developer is a project developer too.
  repo('ProjectMember').rows.push(
    { id: 'm1', projectId: PROJECT_ID, userId: USERS.lead.id, role: 'developer' },
    { id: 'm2', projectId: PROJECT_ID, userId: USERS.dev.id, role: 'developer' },
  );
  let n = 0;
  for (const [key, spec] of Object.entries(TOKENS)) {
    n += 1;
    const raw = `plat_agent_${String(n).repeat(8)}${'ab'.repeat(20)}`;
    RAW[key] = raw;
    repo('AgentToken').rows.push({
      id: `a0000000-0000-4000-8000-00000000000${n}`,
      name: spec.name,
      tokenPrefix: raw.slice(0, 20),
      tokenHash: bcrypt.hashSync(raw, 4),
      scopes: spec.scopes,
      createdByUserId: spec.owner ? USERS[spec.owner].id : null,
      isActive: true,
      revokedAt: null,
      expiresAt: null,
    });
  }
});

const agent = (key: string) => `Bearer ${RAW[key]}`;
const human = (u: keyof typeof USERS) => `Bearer ${sign(USERS[u])}`;

async function submit(token: string, type: string, params: Record<string, unknown>, reason = 'ship the fix') {
  return request(app).post('/api/agent/actions').set('Authorization', agent(token)).send({ type, params, reason });
}

function audit(action: string) {
  return repo('AuditLog').rows.filter((r) => r.action === action);
}

describe('submitting typed actions', () => {
  it('creates a pending, expiring request that names the agent and the person it acts for', async () => {
    const r = await submit('devToken', 'deploy', { projectId: PROJECT_ID, environmentId: STAGING_ID, ref: 'main', deployFolder: 'deploy/k8s' });
    expect(r.status).toBe(202);
    expect(r.body).toMatchObject({
      kind: 'action',
      type: 'deploy',
      status: 'pending',
      destructive: false,
      onBehalfOf: { id: USERS.dev.id, name: 'Dee Dev' },
      requestedBy: { kind: 'agent_token', name: 'dee-laptop' },
      environmentName: 'staging',
    });
    expect(r.body.summary).toBe('Deploy ref main to staging from folder deploy/k8s');
    expect(new Date(r.body.expiresAt).getTime()).toBeGreaterThan(Date.now() + 50 * 60_000);
    expect(r.body.actor).toBe('agent "dee-laptop" on behalf of Dee Dev');

    const [entry] = audit('agent_action.request');
    expect(entry.userId).toBe(USERS.dev.id);
    expect(entry.metadata).toMatchObject({ agent: { name: 'dee-laptop' }, onBehalfOf: { id: USERS.dev.id }, actor: 'agent "dee-laptop" on behalf of Dee Dev' });
  });

  it('refuses an action whose scope the token lacks, with a hint', async () => {
    const r = await submit('devToken', 'rollback', { projectId: PROJECT_ID, deploymentId: DEPLOYMENT_ID });
    expect(r.status).toBe(403);
    expect(r.body.missing).toEqual(['actions:rollback']);
    expect(r.body.hint).toMatchObject({ scope: 'actions:rollback', tool: 'platform_request_rollback' });
  });

  it('refuses when the person behind the token lacks the role', async () => {
    const r = await submit('devToken', 'autoscaling.set', {
      projectId: PROJECT_ID, environmentId: STAGING_ID, settings: { enabled: true, minReplicas: 1, maxReplicas: 3, targetCpuPercent: 70 },
    });
    expect(r.status).toBe(403);
    expect(r.body.hint).toMatchObject({ id: 'role-missing' });
  });

  it('refuses tokens without an owner', async () => {
    const r = await submit('orphanToken', 'deploy', { projectId: PROJECT_ID, environmentId: STAGING_ID });
    expect(r.status).toBe(403);
    expect(r.body.hint.id).toBe('token-without-owner');
  });

  it('requires a reason and valid parameters', async () => {
    expect((await submit('devToken', 'deploy', { projectId: PROJECT_ID, environmentId: STAGING_ID }, '')).status).toBe(400);
    expect((await submit('devToken', 'deploy', { projectId: PROJECT_ID, environmentId: STAGING_ID, deployFolder: '../etc' })).status).toBe(400);
    expect((await submit('devToken', 'nuke', {})).status).toBe(400);
    expect((await submit('devToken', 'deploy', { projectId: PROJECT_ID, environmentId: '20000000-0000-4000-8000-0000000000ff' })).status).toBe(404);
  });

  it('only agents submit; people use the regular routes', async () => {
    const r = await request(app).post('/api/agent/actions').set('Authorization', human('admin')).send({ type: 'deploy', params: {}, reason: 'x' });
    expect(r.status).toBe(403);
  });
});

describe('approval lifecycle', () => {
  it('a person approves, then the API runs it as the person the agent acts for and audits both', async () => {
    const s = await submit('devToken', 'deploy', { projectId: PROJECT_ID, environmentId: STAGING_ID, imageTag: 'v2', deployFolder: 'k8s/app' });
    const pending = await request(app).get('/api/agent/actions/pending').set('Authorization', human('ops'));
    expect(pending.status).toBe(200);
    expect(pending.body.map((a: any) => a.id)).toContain(s.body.id);
    expect(pending.body[0].canApprove).toBe(true);

    const r = await request(app).post(`/api/agent/actions/${s.body.id}/approve`).set('Authorization', human('ops')).send({});
    expect(r.status).toBe(200);
    expect(r.body.status).toBe('executed');

    expect(execMock).toHaveBeenCalledTimes(1);
    const [req, grant, key] = execMock.mock.calls[0];
    expect(req).toMatchObject({ method: 'POST', path: '/deploy', body: { projectId: PROJECT_ID, environmentId: STAGING_ID, imageTag: 'v2', gitPath: 'k8s/app', deployFolder: 'k8s/app' } });
    expect(grant.userId).toBe(USERS.dev.id);
    expect(grant.audit).toMatchObject({ agent: { name: 'dee-laptop' }, onBehalfOf: { id: USERS.dev.id }, approvedBy: { id: USERS.ops.id }, actionId: s.body.id });
    expect(key).toBe(`agent-action:${s.body.id}`);

    const [approved] = audit('agent_action.approve');
    expect(approved.userId).toBe(USERS.ops.id);
    const [executed] = audit('agent_action.execute');
    expect(executed.userId).toBe(USERS.dev.id);
    expect(executed.metadata).toMatchObject({ actor: 'agent "dee-laptop" on behalf of Dee Dev', approvedBy: { id: USERS.ops.id }, ok: true });

    // Decided once only.
    const again = await request(app).post(`/api/agent/actions/${s.body.id}/approve`).set('Authorization', human('admin')).send({});
    expect(again.status).toBe(409);
    expect(execMock).toHaveBeenCalledTimes(1);

    // The agent can follow progress.
    const status = await request(app).get(`/api/agent/actions/${s.body.id}`).set('Authorization', agent('devToken'));
    expect(status.body).toMatchObject({ status: 'executed', result: { ok: true, status: 201 } });
  });

  it('a deploy named by environment runs against that environment id', async () => {
    const s = await submit('devToken', 'deploy', { projectId: PROJECT_ID, environmentName: 'staging', ref: 'main' });
    expect(s.status).toBe(202);
    expect(s.body.params).toMatchObject({ environmentId: STAGING_ID, environmentName: 'staging' });
    const r = await request(app).post(`/api/agent/actions/${s.body.id}/approve`).set('Authorization', human('ops')).send({});
    expect(r.body.status).toBe('executed');
    expect(execMock.mock.calls[0][0]).toMatchObject({ method: 'POST', path: '/deploy', body: { projectId: PROJECT_ID, environmentId: STAGING_ID } });

    const prod = await submit('adminToken', 'deploy', { projectId: PROJECT_ID, environmentName: 'production' });
    expect(prod.body).toMatchObject({ destructive: true, params: { environmentId: PROD_ID } });
    expect((await submit('devToken', 'deploy', { projectId: PROJECT_ID, environmentName: 'qa' })).status).toBe(404);
  });

  it('records a failed run when the API route refuses it', async () => {
    execMock.mockResolvedValue({ ok: false, status: 409, body: { error: 'Another deploy is running' } });
    const s = await submit('devToken', 'deploy', { projectId: PROJECT_ID, environmentId: STAGING_ID });
    const r = await request(app).post(`/api/agent/actions/${s.body.id}/approve`).set('Authorization', human('ops')).send({});
    expect(r.status).toBe(502);
    expect(r.body).toMatchObject({ status: 'failed', result: { ok: false, status: 409 } });
  });

  it('a person can reject; nothing runs', async () => {
    const s = await submit('devToken', 'deploy', { projectId: PROJECT_ID, environmentId: STAGING_ID });
    const r = await request(app).post(`/api/agent/actions/${s.body.id}/reject`).set('Authorization', human('ops')).send({ reason: 'not today' });
    expect(r.status).toBe(200);
    expect(r.body.status).toBe('rejected');
    expect(execMock).not.toHaveBeenCalled();
    expect(audit('agent_action.reject')).toHaveLength(1);
  });

  it('typed actions cannot be approved through the command approval route', async () => {
    const s = await submit('devToken', 'deploy', { projectId: PROJECT_ID, environmentId: STAGING_ID });
    const r = await request(app).post(`/api/agent/commands/${s.body.id}/approve`).set('Authorization', human('ops')).send({});
    expect(r.status).toBe(409);
    expect(execMock).not.toHaveBeenCalled();
  });
});

describe('no self-approval', () => {
  it('an agent token can never approve or reject', async () => {
    const s = await submit('adminToken', 'deploy', { projectId: PROJECT_ID, environmentId: STAGING_ID });
    for (const verb of ['approve', 'reject']) {
      const r = await request(app).post(`/api/agent/actions/${s.body.id}/${verb}`).set('Authorization', agent('adminToken')).send({});
      expect(r.status).toBe(403);
    }
    expect(execMock).not.toHaveBeenCalled();
  });

  it('destructive actions need someone other than the person the agent acts for', async () => {
    const s = await submit('adminToken', 'rollback', { projectId: PROJECT_ID, deploymentId: DEPLOYMENT_ID }, 'bad release');
    expect(s.body.destructive).toBe(true);

    const own = await request(app).post(`/api/agent/actions/${s.body.id}/approve`).set('Authorization', human('admin')).send({});
    expect(own.status).toBe(403);
    expect(own.body.code).toBe('four_eyes_required');
    expect(execMock).not.toHaveBeenCalled();

    const other = await request(app).post(`/api/agent/actions/${s.body.id}/approve`).set('Authorization', human('ops')).send({});
    expect(other.status).toBe(200);
    expect(execMock.mock.calls[0][0]).toEqual({ method: 'POST', path: '/rollback', body: { deploymentId: DEPLOYMENT_ID, reason: 'bad release' } });
    expect(execMock.mock.calls[0][1].userId).toBe(USERS.admin.id);
  });

  it('production deploys count as destructive', async () => {
    const s = await submit('adminToken', 'deploy', { projectId: PROJECT_ID, environmentId: PROD_ID, ref: 'main' });
    expect(s.body.destructive).toBe(true);
    const own = await request(app).post(`/api/agent/actions/${s.body.id}/approve`).set('Authorization', human('admin')).send({});
    expect(own.status).toBe(403);
  });

  it('the owner may approve their own non-destructive request', async () => {
    const s = await submit('adminToken', 'deploy', { projectId: PROJECT_ID, environmentId: STAGING_ID });
    const r = await request(app).post(`/api/agent/actions/${s.body.id}/approve`).set('Authorization', human('admin')).send({});
    expect(r.status).toBe(200);
  });

  it('AGENT_APPROVAL_ALLOW_OWNER=1 lifts four eyes for single-operator installs', async () => {
    process.env.AGENT_APPROVAL_ALLOW_OWNER = '1';
    const s = await submit('adminToken', 'rollback', { projectId: PROJECT_ID, deploymentId: DEPLOYMENT_ID });
    const r = await request(app).post(`/api/agent/actions/${s.body.id}/approve`).set('Authorization', human('admin')).send({});
    expect(r.status).toBe(200);
  });

  it('approvers need a reviewing role and project access', async () => {
    const s = await submit('devToken', 'deploy', { projectId: PROJECT_ID, environmentId: STAGING_ID });
    const dev = await request(app).post(`/api/agent/actions/${s.body.id}/approve`).set('Authorization', human('dev')).send({});
    expect(dev.status).toBe(403);
    // Tech lead is a project developer: enough for a deploy.
    const lead = await request(app).post(`/api/agent/actions/${s.body.id}/approve`).set('Authorization', human('lead')).send({});
    expect(lead.status).toBe(200);
  });

  it('rollback approval needs the devops project role', async () => {
    const s = await submit('adminToken', 'rollback', { projectId: PROJECT_ID, deploymentId: DEPLOYMENT_ID });
    const lead = await request(app).post(`/api/agent/actions/${s.body.id}/approve`).set('Authorization', human('lead')).send({});
    expect(lead.status).toBe(403);
    expect(execMock).not.toHaveBeenCalled();
  });
});

describe('expiry', () => {
  it('an expired request cannot be approved and shows as expired', async () => {
    const s = await submit('devToken', 'deploy', { projectId: PROJECT_ID, environmentId: STAGING_ID });
    await repo('AgentCommandApproval').update({ id: s.body.id }, { approvalExpiresAt: new Date(Date.now() - 1000) });

    const pending = await request(app).get('/api/agent/actions/pending').set('Authorization', human('ops'));
    expect(pending.body.map((a: any) => a.id)).not.toContain(s.body.id);

    const r = await request(app).post(`/api/agent/actions/${s.body.id}/approve`).set('Authorization', human('ops')).send({});
    expect(r.status).toBe(409);
    const row = await repo('AgentCommandApproval').findOne({ where: { id: s.body.id } });
    expect(row.status).toBe('expired');
    expect(execMock).not.toHaveBeenCalled();
  });

  it('expires on approve even before anyone listed it', async () => {
    const s = await submit('devToken', 'deploy', { projectId: PROJECT_ID, environmentId: STAGING_ID });
    await repo('AgentCommandApproval').update({ id: s.body.id }, { approvalExpiresAt: new Date(Date.now() - 1000) });
    const r = await request(app).post(`/api/agent/actions/${s.body.id}/approve`).set('Authorization', human('ops')).send({});
    expect(r.status).toBe(410);
    expect(r.body.status).toBe('expired');
  });
});

describe('write-only values', () => {
  it('never returns or stores the value in clear, passes it once to the route, then forgets it', async () => {
    const value = 'postgres://user:hunter2@db/app';
    const s = await submit('devToken', 'env.set', { projectId: PROJECT_ID, environmentId: STAGING_ID, key: 'DATABASE_URL', value, secret: true });
    expect(s.status).toBe(202);
    expect(JSON.stringify(s.body)).not.toContain('hunter2');
    expect(s.body.summary).toBe('Set secret DATABASE_URL in staging (value hidden)');

    const row = await repo('AgentCommandApproval').findOne({ where: { id: s.body.id } });
    expect(JSON.stringify(row.actionParams)).not.toContain('hunter2');
    expect(row.actionValueEnc).not.toContain('hunter2');
    expect(decryptValue(row.actionValueEnc, MASTER_KEY)).toBe(value);

    const pending = await request(app).get('/api/agent/actions/pending').set('Authorization', human('ops'));
    expect(JSON.stringify(pending.body)).not.toContain('hunter2');
    expect(JSON.stringify(pending.body)).not.toContain(row.actionValueEnc);

    await request(app).post(`/api/agent/actions/${s.body.id}/approve`).set('Authorization', human('ops')).send({}).expect(200);
    expect(execMock.mock.calls[0][0]).toEqual({
      method: 'PUT',
      path: `/projects/${PROJECT_ID}/environment/DATABASE_URL`,
      body: { secret: true, value, environmentId: STAGING_ID },
    });
    const after = await repo('AgentCommandApproval').findOne({ where: { id: s.body.id } });
    expect(after.actionValueEnc).toBeNull();
    for (const entry of repo('AuditLog').rows) expect(JSON.stringify(entry)).not.toContain('hunter2');
  });

  it('rejecting clears the stored value', async () => {
    const s = await submit('devToken', 'env.set', { projectId: PROJECT_ID, key: 'API_KEY', value: 'sk-123' });
    await request(app).post(`/api/agent/actions/${s.body.id}/reject`).set('Authorization', human('ops')).send({}).expect(200);
    const row = await repo('AgentCommandApproval').findOne({ where: { id: s.body.id } });
    expect(row.actionValueEnc).toBeNull();
  });

  it('builds the unset, deploy folder and autoscaling requests', async () => {
    const unset = await submit('adminToken', 'env.unset', { projectId: PROJECT_ID, key: 'OLD', type: 'plain', environmentId: STAGING_ID });
    const folder = await submit('adminToken', 'deploy_folder.set', { projectId: PROJECT_ID, environmentId: STAGING_ID, deployFolder: 'apps/web/k8s/' });
    const scale = await submit('adminToken', 'autoscaling.set', {
      projectId: PROJECT_ID, environmentId: STAGING_ID, settings: { enabled: true, minReplicas: 2, maxReplicas: 6, targetCpuPercent: 60 },
    });
    for (const s of [unset, folder, scale]) {
      expect(s.status).toBe(202);
      await request(app).post(`/api/agent/actions/${s.body.id}/approve`).set('Authorization', human('ops')).send({}).expect(200);
    }
    expect(execMock.mock.calls.map((c) => c[0])).toEqual([
      { method: 'DELETE', path: `/projects/${PROJECT_ID}/environment/OLD`, query: { type: 'plain', environmentId: STAGING_ID } },
      { method: 'PUT', path: `/projects/${PROJECT_ID}/environments/${STAGING_ID}/deploy-folder`, body: { deployFolder: 'apps/web/k8s' } },
      { method: 'PUT', path: `/projects/${PROJECT_ID}/environments/${STAGING_ID}/autoscaling`, body: { enabled: true, minReplicas: 2, maxReplicas: 6, targetCpuPercent: 60 } },
    ]);
  });
});

describe('identity', () => {
  it('GET /agent-tokens/me says which person the token acts for', async () => {
    const r = await request(app).get('/api/agent-tokens/me').set('Authorization', agent('devToken'));
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ type: 'agent_token', name: 'dee-laptop', actingFor: { id: USERS.dev.id, name: 'Dee Dev', email: USERS.dev.email } });
  });

  it('warns when a token has no owner', async () => {
    const r = await request(app).get('/api/agent-tokens/me').set('Authorization', agent('orphanToken'));
    expect(r.body.actingFor).toBeNull();
    expect(r.body.warning).toMatch(/no owner/);
  });

  it('a deactivated owner disables their tokens', async () => {
    await repo('User').update({ id: USERS.dev.id }, { isActive: false });
    const r = await request(app).get('/api/agent-tokens/me').set('Authorization', agent('devToken'));
    expect(r.status).toBe(401);
  });

  it('agents only see their own requests', async () => {
    const s = await submit('adminToken', 'deploy', { projectId: PROJECT_ID, environmentId: STAGING_ID });
    const other = await request(app).get(`/api/agent/actions/${s.body.id}`).set('Authorization', agent('devToken'));
    expect(other.status).toBe(404);
    const mine = await request(app).get('/api/agent/actions').set('Authorization', agent('adminToken'));
    expect(mine.body.map((a: any) => a.id)).toEqual([s.body.id]);
  });
});
