/**
 * Personal agent tokens (GET/POST/DELETE /agent-tokens/mine) and the approvals badge count.
 */
import { MemoryRepo } from '../helpers/memory-repo';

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
import agentTokenRoutes from '../../src/routes/agent-tokens';
import agentActionRoutes from '../../src/routes/agent-actions';

const JWT_SECRET = 'plat-super-secret-key';
const DEV = { id: '00000000-0000-4000-8000-000000000004', email: 'dev@example.test', name: 'Dee Dev', role: 'developer', roleId: null, isActive: true };
const OPS = { id: '00000000-0000-4000-8000-000000000002', email: 'ops@example.test', name: 'Olu Ops', role: 'devops', roleId: null, isActive: true };
const sign = (u: any, extra: Record<string, unknown> = {}) => jwt.sign({ id: u.id, email: u.email, name: u.name, role: u.role, ...extra }, JWT_SECRET, { expiresIn: '1h' });

let app: express.Express;

beforeAll(() => {
  process.env.JWT_SECRET = JWT_SECRET;
  app = express();
  app.use(express.json());
  app.use('/api', agentTokenRoutes, agentActionRoutes);
});

beforeEach(() => {
  for (const k of Object.keys(repos)) delete repos[k];
  repo('User').rows.push({ ...DEV }, { ...OPS });
});

describe('personal agent tokens', () => {
  it('any signed-in person creates a token that acts for them, capped by their role', async () => {
    const r = await request(app).post('/api/agent-tokens/mine').set('Authorization', `Bearer ${sign(DEV)}`).send({ name: 'laptop' });
    expect(r.status).toBe(201);
    expect(r.body.token).toMatch(/^plat_agent_/);
    expect(r.body.createdByUserId).toBe(DEV.id);
    expect(r.body.actingFor).toMatchObject({ id: DEV.id, name: 'Dee Dev' });
    expect(r.body.scopes).toEqual(['projects:read', 'logs:read']);
    const days = (new Date(r.body.expiresAt).getTime() - Date.now()) / 86_400_000;
    expect(Math.round(days)).toBe(90);

    // The new token identifies its owner.
    const me = await request(app).get('/api/agent-tokens/me').set('Authorization', `Bearer ${r.body.token}`);
    expect(me.body.actingFor).toMatchObject({ id: DEV.id });
  });

  it('refuses scopes the role cannot grant', async () => {
    const r = await request(app).post('/api/agent-tokens/mine').set('Authorization', `Bearer ${sign(DEV)}`)
      .send({ name: 'laptop', scopes: ['projects:read', 'commands:execute'] });
    expect(r.status).toBe(403);
    expect(r.body.refused).toEqual(['commands:execute']);
    const ok = await request(app).post('/api/agent-tokens/mine').set('Authorization', `Bearer ${sign(DEV)}`)
      .send({ name: 'laptop', scopes: ['projects:read', 'actions:deploy', 'actions:env'] });
    expect(ok.status).toBe(201);
  });

  it('asks people with two-factor sign-in to confirm it first', async () => {
    repo('UserMfa').rows.push({ id: 'm1', userId: DEV.id, enabledAt: new Date() });
    const r = await request(app).post('/api/agent-tokens/mine').set('Authorization', `Bearer ${sign(DEV)}`).send({ name: 'laptop' });
    expect(r.status).toBe(401);
    expect(r.body.error).toBe('step_up_required');
    const fresh = sign(DEV, { amr: ['pwd', 'otp', 'mfa'], auth_time: Math.floor(Date.now() / 1000) });
    expect((await request(app).post('/api/agent-tokens/mine').set('Authorization', `Bearer ${fresh}`).send({ name: 'laptop' })).status).toBe(201);
  });

  it('lists and revokes only your own tokens', async () => {
    const mine = await request(app).post('/api/agent-tokens/mine').set('Authorization', `Bearer ${sign(DEV)}`).send({ name: 'mine' });
    const theirs = await request(app).post('/api/agent-tokens/mine').set('Authorization', `Bearer ${sign(OPS)}`).send({ name: 'theirs' });
    const list = await request(app).get('/api/agent-tokens/mine').set('Authorization', `Bearer ${sign(DEV)}`);
    expect(list.body.tokens.map((t: any) => t.name)).toEqual(['mine']);
    expect(JSON.stringify(list.body)).not.toContain('tokenHash');
    expect(list.body.scopeOptions.map((s: any) => s.id)).toContain('actions:deploy');
    expect(list.body.scopeOptions.map((s: any) => s.id)).not.toContain('commands:execute');

    expect((await request(app).delete(`/api/agent-tokens/mine/${theirs.body.id}`).set('Authorization', `Bearer ${sign(DEV)}`)).status).toBe(404);
    expect((await request(app).delete(`/api/agent-tokens/mine/${mine.body.id}`).set('Authorization', `Bearer ${sign(DEV)}`)).status).toBe(200);
    expect((await request(app).get('/api/agent-tokens/me').set('Authorization', `Bearer ${mine.body.token}`)).status).toBe(401);
  });

  it('agent tokens cannot mint tokens', async () => {
    const mine = await request(app).post('/api/agent-tokens/mine').set('Authorization', `Bearer ${sign(DEV)}`).send({ name: 'mine' });
    const r = await request(app).post('/api/agent-tokens/mine').set('Authorization', `Bearer ${mine.body.token}`).send({ name: 'child' });
    expect(r.status).toBe(403);
  });
});

describe('pending count', () => {
  it('counts what the lists show, for reviewers only', async () => {
    const future = new Date(Date.now() + 60_000);
    const past = new Date(Date.now() - 60_000);
    repo('AgentCommandApproval').rows.push(
      { id: 'c1', kind: 'command', status: 'pending', approvalExpiresAt: future },
      // Older than an hour: still listed and still approvable, so it counts.
      { id: 'c2', kind: 'command', status: 'pending', approvalExpiresAt: past },
      { id: 'c3', kind: 'command', status: 'approved', approvalExpiresAt: future },
      { id: 'a1', kind: 'action', status: 'pending', projectId: 'p1', approvalExpiresAt: future },
      // Expired typed actions leave the list and cannot be approved.
      { id: 'a2', kind: 'action', status: 'pending', projectId: 'p1', approvalExpiresAt: past },
    );
    const r = await request(app).get('/api/agent/pending-count').set('Authorization', `Bearer ${sign(OPS)}`);
    expect(r.body).toEqual({ commands: 2, actions: 1, total: 3 });
    expect((await request(app).get('/api/agent/pending-count').set('Authorization', `Bearer ${sign(DEV)}`)).status).toBe(403);
  });
});
