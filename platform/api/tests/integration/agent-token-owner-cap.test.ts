/**
 * An agent token (`plat_agent_*`) never does more than its owner's current role allows: every
 * request uses the lower of the token's scopes and the owner's role (lib/mcp-scopes.ts
 * agentTokenScopesFor), sees only the projects the owner can see, and stops working when the
 * owner is removed or deactivated. Role changes apply on the next request.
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
import bcrypt from 'bcryptjs';
import agentTokenRoutes from '../../src/routes/agent-tokens';
import {
  AuthenticatedRequest,
  expressAuthenticate,
  requireAgentScope,
  requireAgentScopeOrRole,
} from '../../src/middleware/auth';
import { UserRole } from '../../src/entities/User';
import { listAccessibleProjectIds, requireProjectAccess } from '../../src/lib/project-access';
import { agentTokenScopesFor } from '../../src/lib/mcp-scopes';

const USERS = {
  admin: { id: '00000000-0000-4000-8000-000000000001', email: 'admin@example.test', name: 'Ada Admin', role: 'admin', roleId: null, isActive: true },
  ops: { id: '00000000-0000-4000-8000-000000000002', email: 'ops@example.test', name: 'Olu Ops', role: 'devops', roleId: null, isActive: true },
  lead: { id: '00000000-0000-4000-8000-000000000003', email: 'lead@example.test', name: 'Lee Lead', role: 'tech_lead', roleId: null, isActive: true },
  dev: { id: '00000000-0000-4000-8000-000000000004', email: 'dev@example.test', name: 'Dee Dev', role: 'developer', roleId: null, isActive: true },
};
const SHOP = '10000000-0000-4000-8000-000000000001';
const BILLING = '10000000-0000-4000-8000-000000000002';

const ALL_READ = ['projects:read', 'logs:read', 'audit:read', 'cluster:read', 'bootstrap:read'];
const TOKENS: Record<string, { owner: keyof typeof USERS | null; scopes: string[] }> = {
  leadStar: { owner: 'lead', scopes: ['*'] },
  opsRead: { owner: 'ops', scopes: ALL_READ },
  devRead: { owner: 'dev', scopes: ALL_READ },
  adminStar: { owner: 'admin', scopes: ['*'] },
  orphan: { owner: null, scopes: ['projects:read'] },
};
const RAW: Record<string, string> = {};

let app: express.Express;

beforeAll(() => {
  process.env.JWT_SECRET = 'plat-super-secret-key';
  process.env.NODE_ENV = 'test';
  const probe = express.Router();
  probe.get('/probe/scopes', expressAuthenticate, (req, res) => res.json({ scopes: (req as AuthenticatedRequest).agentToken?.scopes }));
  probe.get('/probe/cluster', expressAuthenticate, requireAgentScope('cluster:read'), (_req, res) => res.json({ ok: true }));
  probe.get('/probe/audit', expressAuthenticate, requireAgentScopeOrRole(['audit:read'], [UserRole.ADMIN, UserRole.DEVOPS, UserRole.TECH_LEAD]), (_req, res) => res.json({ ok: true }));
  probe.get('/probe/projects', expressAuthenticate, async (req, res) => {
    const auth = req as AuthenticatedRequest;
    res.json({ ids: await listAccessibleProjectIds(auth.user, auth.agentToken) });
  });
  probe.get('/probe/projects/:id', expressAuthenticate, async (req, res) => {
    const access = await requireProjectAccess(req as AuthenticatedRequest, req.params.id);
    if (access.ok === false) return res.status(access.status).json({ error: access.error });
    return res.json({ ok: true });
  });
  app = express();
  app.use(express.json());
  app.use('/api', agentTokenRoutes, probe);
});

beforeEach(() => {
  for (const k of Object.keys(repos)) delete repos[k];
  for (const u of Object.values(USERS)) repo('User').rows.push({ ...u });
  repo('ProjectMember').rows.push(
    { id: 'm1', projectId: SHOP, userId: USERS.lead.id, role: 'developer' },
    { id: 'm2', projectId: SHOP, userId: USERS.dev.id, role: 'viewer' },
  );
  let n = 0;
  for (const [key, spec] of Object.entries(TOKENS)) {
    n += 1;
    const raw = `plat_agent_${String(n).repeat(8)}${'cd'.repeat(20)}`;
    RAW[key] = raw;
    repo('AgentToken').rows.push({
      id: `a0000000-0000-4000-8000-00000000000${n}`,
      name: key,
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

const get = (path: string, token: string) => request(app).get(`/api${path}`).set('Authorization', `Bearer ${RAW[token]}`);
const setUser = (key: keyof typeof USERS, patch: Record<string, unknown>) => {
  const row = repo('User').rows.find((u) => u.id === USERS[key].id);
  Object.assign(row, patch);
};

describe('agentTokenScopesFor', () => {
  it('keeps the token scopes the role allows and drops the rest', () => {
    expect(agentTokenScopesFor(ALL_READ, 'developer')).toEqual(['projects:read', 'logs:read']);
    expect(agentTokenScopesFor(['commands:execute', 'actions:deploy'], 'tech_lead')).toEqual(['actions:deploy']);
  });

  it('expands * to what the role allows, and leaves admin tokens as stored', () => {
    expect(agentTokenScopesFor(['*'], 'viewer')).toEqual(['projects:read', 'logs:read']);
    expect(agentTokenScopesFor(['*'], 'admin')).toEqual(['*']);
  });

  it('keeps scopes outside the MCP list for known roles, and gives an unknown role nothing', () => {
    expect(agentTokenScopesFor(['replays:read', `errors:sourcemaps:${SHOP}`], 'developer')).toEqual(['replays:read', `errors:sourcemaps:${SHOP}`]);
    expect(agentTokenScopesFor(['projects:read'], 'intern')).toEqual([]);
    expect(agentTokenScopesFor(null, 'developer')).toEqual([]);
  });
});

describe('every request uses the lower of the token scopes and the owner role', () => {
  it('a tech lead token with * gets the tech lead scopes only', async () => {
    const r = await get('/probe/scopes', 'leadStar');
    expect(r.status).toBe(200);
    expect(r.body.scopes).toEqual(expect.arrayContaining(['projects:read', 'logs:read', 'audit:read', 'commands:validate', 'actions:deploy']));
    expect(r.body.scopes).not.toContain('*');
    expect(r.body.scopes).not.toContain('cluster:read');
    expect(r.body.scopes).not.toContain('commands:execute');
  });

  it('refuses a scope the owner role does not allow, with a role hint', async () => {
    const r = await get('/probe/cluster', 'leadStar');
    expect(r.status).toBe(403);
    expect(r.body.hint).toMatchObject({ id: 'role-missing' });
    expect(r.body.error).toMatch(/Lee Lead/);
    expect((await get('/probe/cluster', 'opsRead')).status).toBe(200);
  });

  it('a developer token holding audit:read cannot read the audit log', async () => {
    const r = await get('/probe/audit', 'devRead');
    expect(r.status).toBe(403);
    expect(r.body.hint).toMatchObject({ id: 'role-missing' });
    expect((await get('/probe/audit', 'leadStar')).status).toBe(200);
  });

  it('admin tokens keep their scopes', async () => {
    expect((await get('/probe/scopes', 'adminStar')).body.scopes).toEqual(['*']);
    expect((await get('/probe/cluster', 'adminStar')).status).toBe(200);
  });

  it('a role downgrade applies on the next request', async () => {
    expect((await get('/probe/cluster', 'opsRead')).status).toBe(200);
    setUser('ops', { role: 'developer' });
    expect((await get('/probe/cluster', 'opsRead')).status).toBe(403);
    expect((await get('/probe/scopes', 'opsRead')).body.scopes).toEqual(['projects:read', 'logs:read']);
  });

  it('GET /agent-tokens/me shows the stored and the effective scopes', async () => {
    const r = await get('/agent-tokens/me', 'devRead');
    expect(r.status).toBe(200);
    expect(r.body.scopes).toEqual(ALL_READ);
    expect(r.body.effectiveScopes).toEqual(['projects:read', 'logs:read']);
  });
});

describe('the token sees only the projects its owner can see', () => {
  it('lists the owner projects for non-admin owners, every project for global admins', async () => {
    expect((await get('/probe/projects', 'devRead')).body.ids).toEqual([SHOP]);
    expect((await get('/probe/projects', 'leadStar')).body.ids).toEqual([SHOP]);
    expect((await get('/probe/projects', 'opsRead')).body.ids).toBeNull();
    expect((await get('/probe/projects', 'adminStar')).body.ids).toBeNull();
  });

  it('refuses a project the owner is not a member of', async () => {
    expect((await get(`/probe/projects/${SHOP}`, 'devRead')).status).toBe(200);
    expect((await get(`/probe/projects/${BILLING}`, 'devRead')).status).toBe(403);
    expect((await get(`/probe/projects/${BILLING}`, 'opsRead')).status).toBe(200);
  });

  it('losing project membership applies on the next request', async () => {
    repo('ProjectMember').rows.splice(0, repo('ProjectMember').rows.length);
    expect((await get(`/probe/projects/${SHOP}`, 'devRead')).status).toBe(403);
    expect((await get('/probe/projects', 'devRead')).body.ids).toEqual([]);
  });

  it('tokens created before ownership was recorded keep their old behaviour', async () => {
    expect((await get(`/probe/projects/${BILLING}`, 'orphan')).status).toBe(200);
    expect((await get('/probe/projects', 'orphan')).body.ids).toBeNull();
  });
});

describe('a removed or deactivated owner makes the token unusable', () => {
  it('deactivated owner', async () => {
    setUser('dev', { isActive: false });
    const r = await get('/probe/scopes', 'devRead');
    expect(r.status).toBe(401);
    expect(r.body.error).toMatch(/deactivated/);
  });

  it('removed owner', async () => {
    const users = repo('User').rows;
    users.splice(users.findIndex((u) => u.id === USERS.dev.id), 1);
    const r = await get('/probe/scopes', 'devRead');
    expect(r.status).toBe(401);
    expect(r.body.error).toMatch(/no longer exists/);
  });
});
