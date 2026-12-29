/**
 * Settings -> Email routes: admin only, MFA step-up and audit on changes, the password never
 * returned or audited, env override locks the page, the test e-mail goes to the signed-in
 * admin through a mocked transport, and notification preferences are per user.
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
  getDb: jest.fn(async () => ({ getRepository: (entity: any) => repoFor(entity.name) })),
}));

const audit = jest.fn();
jest.mock('../../../src/middleware/auth', () => {
  const actual = jest.requireActual('../../../src/middleware/auth');
  const USERS: Record<string, any> = {
    admin: { id: 'admin-1', role: 'admin', roleId: null, email: 'admin@example.test', name: 'Ada' },
    devops: { id: 'devops-1', role: 'devops', roleId: null, email: 'devops@example.test' },
    dev: { id: 'dev-1', role: 'developer', roleId: null, email: 'dev@example.test' },
  };
  return {
    ...actual,
    expressAuthenticate: (req: any, res: any, next: any) => {
      const u = USERS[String(req.headers['x-test-user'] || '')];
      if (!u) return res.status(401).json({ error: 'Unauthorized' });
      req.user = u;
      if (req.headers['x-test-agent']) req.agentToken = { id: 'a1' };
      else req.humanJwt = true;
      const now = Math.floor(Date.now() / 1000);
      req.session = { amr: req.headers['x-test-mfa'] ? ['pwd', 'mfa'] : ['pwd'], authTime: now, mfaEnroll: false };
      next();
    },
    logAudit: (...args: any[]) => audit(...args),
  };
});

import routes from '../../../src/routes/email-settings';
import { setMailDepsForTests } from '../../../src/lib/mail';

function app() {
  const a = express();
  a.use(express.json());
  a.use('/api', routes);
  return a;
}
const as = (user: string, mfa = false) => {
  const h: Record<string, string> = { 'x-test-user': user };
  if (mfa) h['x-test-mfa'] = '1';
  return h;
};
const BODY = {
  host: '', region: 'us-east-1', port: 587, tlsMode: 'starttls', username: 'AKIASESUSER',
  password: 'ses-smtp-secret-123', fromEmail: 'noreply@example.test', fromName: 'Cairn', replyTo: 'ops@example.test',
};

const ENV_KEYS = ['SMTP_HOST', 'SMTP_FROM_EMAIL', 'SMTP_PASS', 'SMTP_CONFIG_MODE', 'SMTP_PROVIDER'];
beforeEach(() => {
  for (const k of Object.keys(repos)) delete repos[k];
  for (const k of ENV_KEYS) delete process.env[k];
  audit.mockReset();
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  jest.restoreAllMocks();
  setMailDepsForTests(null);
});

describe('roles and step-up', () => {
  it('only admins can read the settings', async () => {
    expect((await request(app()).get('/api/settings/email').set(as('dev'))).status).toBe(403);
    expect((await request(app()).get('/api/settings/email').set(as('devops'))).status).toBe(403);
    expect((await request(app()).get('/api/settings/email')).status).toBe(401);
    const r = await request(app()).get('/api/settings/email').set(as('admin'));
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ configured: false, source: 'none', editable: true });
    expect(r.body.presets.find((p: any) => p.id === 'ses')).toBeTruthy();
  });

  it('saving needs an admin with a recent MFA step-up', async () => {
    expect((await request(app()).put('/api/settings/email').set(as('devops', true)).send(BODY)).status).toBe(403);
    const noMfa = await request(app()).put('/api/settings/email').set(as('admin')).send(BODY);
    expect(noMfa.status).toBe(401);
    expect(noMfa.body.error).toBe('step_up_required');
    expect(repoFor('SmtpConfig').rows).toHaveLength(0);
    const agent = await request(app()).put('/api/settings/email').set({ ...as('admin', true), 'x-test-agent': '1' }).send(BODY);
    expect(agent.status).toBe(403);
  });

  it('removing needs a step-up too', async () => {
    expect((await request(app()).delete('/api/settings/email').set(as('admin'))).status).toBe(401);
    expect((await request(app()).delete('/api/settings/email').set(as('admin', true))).body).toEqual({ removed: false });
  });
});

describe('saving', () => {
  it('stores the SES endpoint, never returns or audits the password', async () => {
    const r = await request(app()).put('/api/settings/email').set(as('admin', true)).send(BODY);
    expect(r.status).toBe(200);
    expect(JSON.stringify(r.body)).not.toContain('ses-smtp-secret-123');
    expect(r.body.config).toMatchObject({ host: 'email-smtp.us-east-1.amazonaws.com', port: 587, tlsMode: 'starttls', hasPassword: true, replyTo: 'ops@example.test' });
    expect(r.body.dnsRecords.some((d: any) => d.type === 'MX' && d.value.includes('feedback-smtp.us-east-1.amazonses.com'))).toBe(true);

    const row = repoFor('SmtpConfig').rows[0];
    expect(row).toMatchObject({ isDefault: true, provider: 'custom', tlsMode: 'starttls', secure: false, password: 'ses-smtp-secret-123' });

    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'settings.email.created', userId: 'admin-1' }));
    expect(JSON.stringify(audit.mock.calls)).not.toContain('ses-smtp-secret-123');
    expect(audit.mock.calls[0][0].metadata).toMatchObject({ passwordChanged: true });

    const get = await request(app()).get('/api/settings/email').set(as('admin'));
    expect(get.body).toMatchObject({ configured: true, source: 'database' });
    expect(JSON.stringify(get.body)).not.toContain('ses-smtp-secret-123');
  });

  it('a blank password keeps the stored one; the update is audited', async () => {
    await request(app()).put('/api/settings/email').set(as('admin', true)).send(BODY);
    const r = await request(app()).put('/api/settings/email').set(as('admin', true)).send({ ...BODY, password: '', fromName: 'Ops' });
    expect(r.status).toBe(200);
    expect(repoFor('SmtpConfig').rows).toHaveLength(1);
    expect(repoFor('SmtpConfig').rows[0]).toMatchObject({ password: 'ses-smtp-secret-123', fromName: 'Ops' });
    expect(audit.mock.calls[1][0]).toMatchObject({ action: 'settings.email.updated', metadata: expect.objectContaining({ passwordChanged: false }) });
  });

  it('an upgraded install whose only row is not marked default shows it and saves over it', async () => {
    repoFor('SmtpConfig').rows.push({
      id: 'legacy', name: 'Email', provider: 'custom', host: 'smtp.legacy.test', port: 587, tlsMode: 'starttls',
      username: 'AKIASESUSER', password: 'legacy-secret', fromEmail: 'noreply@example.test', isDefault: false,
    });
    const get = await request(app()).get('/api/settings/email').set(as('admin'));
    expect(get.body).toMatchObject({ configured: true, source: 'database', config: { host: 'smtp.legacy.test', hasPassword: true } });
    const put = await request(app()).put('/api/settings/email').set(as('admin', true))
      .send({ ...BODY, region: undefined, host: 'smtp.legacy.test', password: '', fromName: 'Ops' });
    expect(put.status).toBe(200);
    expect(repoFor('SmtpConfig').rows).toHaveLength(1);
    expect(repoFor('SmtpConfig').rows[0]).toMatchObject({ id: 'legacy', isDefault: true, password: 'legacy-secret', fromName: 'Ops' });
  });

  it('changing the host, port or username needs the password again', async () => {
    await request(app()).put('/api/settings/email').set(as('admin', true)).send(BODY);
    for (const change of [{ region: undefined, host: 'smtp.elsewhere.test' }, { port: 2525 }, { username: 'someone-else' }]) {
      const r = await request(app()).put('/api/settings/email').set(as('admin', true)).send({ ...BODY, password: '', ...change });
      expect(r.status).toBe(400);
      expect(r.body.code).toBe('smtp_password_required');
      expect(r.body.error).toMatch(/password again/);
    }
    expect(repoFor('SmtpConfig').rows[0]).toMatchObject({ host: 'email-smtp.us-east-1.amazonaws.com', port: 587, username: 'AKIASESUSER' });
    // Same server, different host letter case: the stored password is kept.
    const sameHost = await request(app()).put('/api/settings/email').set(as('admin', true))
      .send({ ...BODY, region: undefined, host: 'EMAIL-SMTP.us-east-1.amazonaws.com', password: '' });
    expect(sameHost.status).toBe(200);
    // With the password typed again the change saves.
    const ok = await request(app()).put('/api/settings/email').set(as('admin', true))
      .send({ ...BODY, region: undefined, host: 'smtp.elsewhere.test', password: 'new-secret' });
    expect(ok.status).toBe(200);
    expect(repoFor('SmtpConfig').rows[0]).toMatchObject({ host: 'smtp.elsewhere.test', password: 'new-secret' });
  });

  it('a server without a stored password can change host without one', async () => {
    await request(app()).put('/api/settings/email').set(as('admin', true)).send({ ...BODY, password: undefined, username: null });
    const r = await request(app()).put('/api/settings/email').set(as('admin', true))
      .send({ ...BODY, region: undefined, host: 'relay.internal.test', password: '', username: null, tlsMode: 'none', port: 25 });
    expect(r.status).toBe(200);
  });

  it('invalid input is a 400 with a plain message', async () => {
    const r = await request(app()).put('/api/settings/email').set(as('admin', true)).send({ ...BODY, fromEmail: 'nope' });
    expect(r.status).toBe(400);
    expect(r.body.error).toMatch(/from address/);
  });

  it('env vars (override mode) lock the page', async () => {
    process.env.SMTP_HOST = 'smtp.env.test';
    process.env.SMTP_FROM_EMAIL = 'env@example.test';
    process.env.SMTP_PASS = 'env-secret-pass';
    const get = await request(app()).get('/api/settings/email').set(as('admin'));
    expect(get.body).toMatchObject({ source: 'env', editable: false, envMode: 'override' });
    expect(get.body.envVars).toEqual(expect.arrayContaining(['SMTP_HOST', 'SMTP_PASS']));
    expect(JSON.stringify(get.body)).not.toContain('env-secret-pass');
    const put = await request(app()).put('/api/settings/email').set(as('admin', true)).send(BODY);
    expect(put.status).toBe(409);
  });

  it('seed mode keeps the page editable', async () => {
    process.env.SMTP_HOST = 'smtp.env.test';
    process.env.SMTP_FROM_EMAIL = 'env@example.test';
    process.env.SMTP_CONFIG_MODE = 'seed';
    expect((await request(app()).put('/api/settings/email').set(as('admin', true)).send(BODY)).status).toBe(200);
  });
});

describe('test e-mail', () => {
  it('goes to the signed-in admin through the transport and records the status', async () => {
    await request(app()).put('/api/settings/email').set(as('admin', true)).send(BODY);
    const transport = jest.fn(async () => ({}));
    setMailDepsForTests({ transport, sleep: async () => {} });
    const r = await request(app()).post('/api/settings/email/test').set(as('admin')).send({ to: 'someone-else@example.test' });
    expect(r.body).toMatchObject({ ok: true, to: 'admin@example.test', attempts: 1 });
    const [cfg, msg] = (transport.mock.calls[0] as any[]);
    expect(msg.to).toEqual(['admin@example.test']);
    expect(msg.text).toContain('admin@example.test');
    expect(cfg.host).toBe('email-smtp.us-east-1.amazonaws.com');
    expect(repoFor('SmtpConfig').rows[0]).toMatchObject({ lastSendOk: true });
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'settings.email.test' }));

    const get = await request(app()).get('/api/settings/email').set(as('admin'));
    expect(get.body.status).toMatchObject({ ok: true, error: null });
  });

  it('reports a failure without the password', async () => {
    await request(app()).put('/api/settings/email').set(as('admin', true)).send(BODY);
    setMailDepsForTests({
      transport: async () => { throw Object.assign(new Error('535 Authentication failed for AKIASESUSER ses-smtp-secret-123'), { code: 'EAUTH', responseCode: 535 }); },
      sleep: async () => {},
    });
    const r = await request(app()).post('/api/settings/email/test').set(as('admin'));
    expect(r.body.ok).toBe(false);
    expect(r.body.error).toMatch(/Authentication failed/);
    expect(JSON.stringify(r.body)).not.toContain('ses-smtp-secret-123');
    const get = await request(app()).get('/api/settings/email').set(as('admin'));
    expect(get.body.status.ok).toBe(false);
    expect(JSON.stringify(get.body)).not.toContain('ses-smtp-secret-123');
  });

  it('is admin only and needs settings first', async () => {
    expect((await request(app()).post('/api/settings/email/test').set(as('devops'))).status).toBe(403);
    expect((await request(app()).post('/api/settings/email/test').set(as('admin'))).status).toBe(400);
  });
});

describe('notification preferences', () => {
  it('each person reads and changes only their own', async () => {
    const get = await request(app()).get('/api/users/me/notification-prefs').set(as('dev'));
    expect(get.status).toBe(200);
    expect(get.body.prefs).toMatchObject({ deployFailedMine: true, alerts: true, deploySucceeded: false });
    const put = await request(app()).put('/api/users/me/notification-prefs').set(as('dev')).send({ alerts: false });
    expect(put.body.prefs.alerts).toBe(false);
    expect((await request(app()).get('/api/users/me/notification-prefs').set(as('admin'))).body.prefs.alerts).toBe(true);
    expect((await request(app()).put('/api/users/me/notification-prefs').set(as('dev')).send({ alerts: 'nah' })).status).toBe(400);
    expect((await request(app()).put('/api/users/me/notification-prefs').set({ ...as('dev'), 'x-test-agent': '1' }).send({ alerts: true })).status).toBe(403);
  });
});
