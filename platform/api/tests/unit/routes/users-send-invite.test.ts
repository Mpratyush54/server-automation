/**
 * POST /api/users with `sendInvite`: the new person gets one sign-in e-mail with the portal
 * link and username, never the password; nothing is sent when not asked, when the account
 * cannot sign in, or when e-mail is off.
 */
import express from 'express';
import request from 'supertest';
import { MemoryRepo } from '../../helpers/memory-repo';

const repos: Record<string, MemoryRepo<any>> = {};
function repoFor(name: string) {
  if (!repos[name]) repos[name] = new MemoryRepo<any>();
  return repos[name];
}
jest.mock('../../../src/config/database', () => ({
  getDb: jest.fn(async () => ({ getRepository: (entity: any) => repoFor(typeof entity === 'string' ? entity : entity.name) })),
}));

const audit = jest.fn();
jest.mock('../../../src/middleware/auth', () => {
  const actual = jest.requireActual('../../../src/middleware/auth');
  const USERS: Record<string, any> = {
    admin: { id: 'admin-1', role: 'admin', roleId: null, email: 'admin@example.test', name: 'Ada' },
    dev: { id: 'dev-1', role: 'developer', roleId: null, email: 'dev@example.test', name: 'Dev' },
  };
  return {
    ...actual,
    expressAuthenticate: (req: any, res: any, next: any) => {
      const u = USERS[String(req.headers['x-test-user'] || '')];
      if (!u) return res.status(401).json({ error: 'Unauthorized' });
      req.user = u;
      req.humanJwt = true;
      next();
    },
    logAudit: (...args: any[]) => audit(...args),
  };
});

import authRoutes from '../../../src/routes/auth';
import { setMailDepsForTests } from '../../../src/lib/mail';
import type { ResolvedEmailConfig } from '../../../src/lib/email-config';

const CFG: ResolvedEmailConfig = { source: 'env', provider: 'custom', host: 'smtp.example.test', fromEmail: 'noreply@example.test' };
const PASSWORD = 'Initial-Passw0rd-123';

function app() {
  const a = express();
  a.use(express.json());
  a.use('/api', authRoutes);
  return a;
}
const body = (over: Record<string, unknown> = {}) => ({
  name: 'New Person', email: 'new@example.test', username: 'newbie', password: PASSWORD, role: 'developer', ...over,
});

let sent: { to: string[]; subject: string; text: string; html: string; kind: string }[];
async function settle() {
  await new Promise((r) => setTimeout(r, 20));
}

beforeEach(() => {
  for (const k of Object.keys(repos)) delete repos[k];
  audit.mockReset();
  sent = [];
  process.env.PORTAL_URL = 'https://cairn.example.test';
  setMailDepsForTests({
    resolve: async () => CFG,
    transport: async (_c, m) => { sent.push({ to: m.to, subject: m.subject, text: m.text, html: m.html, kind: m.kind }); },
    sleep: async () => {},
  });
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  jest.restoreAllMocks();
  setMailDepsForTests(null);
  delete process.env.PORTAL_URL;
});

describe('POST /api/users sendInvite', () => {
  it('queues one sign-in e-mail with the portal link and username, never the password', async () => {
    const r = await request(app()).post('/api/users').set('x-test-user', 'admin').send(body({ sendInvite: true }));
    expect(r.status).toBe(201);
    expect(r.body.inviteEmail).toBe('queued');
    expect(JSON.stringify(r.body)).not.toContain(PASSWORD);
    await settle();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ to: ['new@example.test'], kind: 'invite' });
    expect(sent[0].text).toContain('https://cairn.example.test/login');
    expect(sent[0].text).toContain('newbie');
    expect(sent[0].text).toContain('Ada added you');
    expect(sent[0].text).not.toContain(PASSWORD);
    expect(sent[0].html).not.toContain(PASSWORD);
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'user.created', metadata: { inviteEmail: true } }));
    expect(JSON.stringify(audit.mock.calls)).not.toContain(PASSWORD);
  });

  it('sends nothing when not asked', async () => {
    const r = await request(app()).post('/api/users').set('x-test-user', 'admin').send(body());
    expect(r.status).toBe(201);
    expect(r.body.inviteEmail).toBeNull();
    await settle();
    expect(sent).toHaveLength(0);
  });

  it('only a literal true counts', async () => {
    const r = await request(app()).post('/api/users').set('x-test-user', 'admin').send(body({ sendInvite: 'yes' }));
    expect(r.body.inviteEmail).toBeNull();
    await settle();
    expect(sent).toHaveLength(0);
  });

  it('sends nothing for an account that cannot sign in', async () => {
    const r = await request(app()).post('/api/users').set('x-test-user', 'admin').send(body({ sendInvite: true, isActive: false }));
    expect(r.status).toBe(201);
    expect(r.body.inviteEmail).toBeNull();
    await settle();
    expect(sent).toHaveLength(0);
  });

  it('reports not_configured when e-mail is off, and still creates the user', async () => {
    setMailDepsForTests({ resolve: async () => null });
    const r = await request(app()).post('/api/users').set('x-test-user', 'admin').send(body({ sendInvite: true }));
    expect(r.status).toBe(201);
    expect(r.body.inviteEmail).toBe('not_configured');
    expect(repoFor('User').rows).toHaveLength(1);
  });

  it('a failed validation sends nothing', async () => {
    const r = await request(app()).post('/api/users').set('x-test-user', 'admin').send(body({ sendInvite: true, password: 'short' }));
    expect(r.status).toBe(400);
    await settle();
    expect(sent).toHaveLength(0);
  });

  it('people who cannot create users get 403 and no e-mail', async () => {
    const r = await request(app()).post('/api/users').set('x-test-user', 'dev').send(body({ sendInvite: true }));
    expect(r.status).toBe(403);
    await settle();
    expect(sent).toHaveLength(0);
  });
});
