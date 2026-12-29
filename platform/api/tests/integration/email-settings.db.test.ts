/**
 * Settings -> Email against real Postgres: whatever an admin saves is what the mail sender uses.
 * The sender reads the smtp_configs row marked is_default (lib/email-config.ts loadDefaultRow),
 * so these cases cover the rows older releases left behind. Same opt-in credentials as
 * migrations.db.test.ts (MIGRATION_TEST_PG_HOST).
 */
import express from 'express';
import request from 'supertest';
import { DataSource } from 'typeorm';
import { randomUUID } from 'crypto';
import * as database from '../../src/config/database';
import { SmtpConfig, SmtpProvider } from '../../src/entities/SmtpConfig';

jest.mock('../../src/middleware/auth', () => {
  const actual = jest.requireActual('../../src/middleware/auth');
  return {
    ...actual,
    expressAuthenticate: (req: any, _res: any, next: any) => {
      req.user = { id: 'admin-1', role: 'admin', roleId: null, email: 'admin@example.test', name: 'Ada' };
      req.humanJwt = true;
      const now = Math.floor(Date.now() / 1000);
      req.session = { amr: ['pwd', 'mfa'], authTime: now, mfaEnroll: false };
      next();
    },
    logAudit: jest.fn(async () => {}),
  };
});

import routes from '../../src/routes/email-settings';
import { setMailDepsForTests } from '../../src/lib/mail';
import { resolveEmailConfig } from '../../src/lib/email-config';

const enabled = process.env.MIGRATION_TEST_PG_HOST;
const SMTP_ENV = ['SMTP_HOST', 'SMTP_FROM_EMAIL', 'SMTP_PASS', 'SMTP_USER', 'SMTP_CONFIG_MODE', 'SMTP_PROVIDER', 'SMTP_PORT'];

(enabled ? describe : describe.skip)('email settings real Postgres', () => {
  let db: DataSource; let admin: DataSource;
  const schema = `email_test_${randomUUID().replace(/-/g, '')}`;
  const conn = {
    type: 'postgres' as const, host: enabled, port: Number(process.env.MIGRATION_TEST_PG_PORT || 5432),
    username: process.env.MIGRATION_TEST_PG_USER || 'postgres', password: process.env.MIGRATION_TEST_PG_PASSWORD || 'postgres',
    database: 'postgres',
  };
  const savedEnv: Record<string, string | undefined> = {};
  const sent: { host?: string; username?: string; password?: string; fromEmail: string }[] = [];

  const app = () => {
    const a = express();
    a.use(express.json());
    a.use('/api', routes);
    return a;
  };
  const body = (host: string, password = 'secret-1') => ({
    host, port: 587, tlsMode: 'starttls', username: `user@${host}`, password,
    fromEmail: 'noreply@example.test', fromName: 'Cairn', replyTo: null,
  });
  const repo = () => db.getRepository(SmtpConfig);
  const legacyRow = (host: string, isDefault: boolean) => repo().save(repo().create({
    name: host, provider: SmtpProvider.CUSTOM, host, port: 25, secure: false, username: `old@${host}`,
    password: 'old-secret', apiKey: null, fromEmail: `old@${host}`, fromName: null, isDefault,
  }));
  /** Sends one message through the real sender and returns the settings it used. */
  const sendOne = async () => {
    sent.length = 0;
    const { deliverMail } = await import('../../src/lib/mail');
    const result = await deliverMail({ to: ['someone@example.test'], subject: 's', html: 'h', kind: 'test' } as any);
    expect(result.ok).toBe(true);
    return sent[0];
  };

  beforeAll(async () => {
    for (const k of [...SMTP_ENV, 'SECRETS_ENCRYPTION_KEY']) savedEnv[k] = process.env[k];
    for (const k of SMTP_ENV) delete process.env[k];
    process.env.SECRETS_ENCRYPTION_KEY = 'email-settings-db-test-key';
    admin = await new DataSource(conn).initialize();
    await admin.query(`CREATE SCHEMA "${schema}"`);
    db = await new DataSource({
      ...conn, schema, entities: [SmtpConfig], synchronize: true,
      extra: { options: `-c search_path=${schema},public` },
    }).initialize();
    jest.spyOn(database, 'getDb').mockResolvedValue(db);
    setMailDepsForTests({
      transport: async (cfg: any, msg: any) => { sent.push({ host: cfg.host, username: cfg.username, password: cfg.password, fromEmail: cfg.fromEmail }); void msg; },
      sleep: async () => {},
    });
  }, 60_000);

  afterAll(async () => {
    setMailDepsForTests(null);
    jest.restoreAllMocks();
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
    if (db?.isInitialized) await db.destroy();
    if (admin?.isInitialized) { await admin.query(`DROP SCHEMA "${schema}" CASCADE`); await admin.destroy(); }
  });

  beforeEach(async () => {
    await repo().clear();
  });

  it('a first save becomes the default row and the sender uses it', async () => {
    const r = await request(app()).put('/api/settings/email').send(body('smtp.first.example'));
    expect(r.status).toBe(200);
    const rows = await repo().find();
    expect(rows).toHaveLength(1);
    expect(rows[0].isDefault).toBe(true);
    // The password is stored encrypted, and the sender gets it back in plain text.
    const raw = await db.query(`SELECT password FROM "${schema}".smtp_configs`);
    expect(raw[0].password).toMatch(/^enc:v1:/);
    expect(await sendOne()).toMatchObject({ host: 'smtp.first.example', username: 'user@smtp.first.example', password: 'secret-1' });
  });

  it('a later save updates the same row; the sender sees the change at once', async () => {
    await request(app()).put('/api/settings/email').send(body('smtp.first.example')).expect(200);
    await request(app()).put('/api/settings/email').send(body('smtp.second.example', 'secret-2')).expect(200);
    expect(await repo().count()).toBe(1);
    expect(await sendOne()).toMatchObject({ host: 'smtp.second.example', password: 'secret-2' });
    expect((await resolveEmailConfig())?.host).toBe('smtp.second.example');
  });

  it('adopts the only row an older release saved without is_default', async () => {
    const old = await legacyRow('smtp.legacy.example', false);
    expect(await sendOne()).toMatchObject({ host: 'smtp.legacy.example' });
    await request(app()).put('/api/settings/email').send(body('smtp.new.example')).expect(200);
    const rows = await repo().find();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: old.id, isDefault: true, host: 'smtp.new.example' });
    expect(await sendOne()).toMatchObject({ host: 'smtp.new.example' });
  });

  it('with several unmarked rows, the saved settings become the default', async () => {
    await legacyRow('smtp.a.example', false);
    await legacyRow('smtp.b.example', false);
    await request(app()).put('/api/settings/email').send(body('smtp.new.example')).expect(200);
    expect((await repo().find({ where: { isDefault: true } })).map((r) => r.host)).toEqual(['smtp.new.example']);
    expect(await sendOne()).toMatchObject({ host: 'smtp.new.example' });
  });

  it('with two rows marked default, saving leaves one default and the sender uses the saved settings', async () => {
    await legacyRow('smtp.a.example', true);
    await legacyRow('smtp.b.example', true);
    await request(app()).put('/api/settings/email').send(body('smtp.new.example')).expect(200);
    const defaults = await repo().find({ where: { isDefault: true } });
    expect(defaults.map((r) => r.host)).toEqual(['smtp.new.example']);
    // Several sends in a row: always the saved settings, never the other old row.
    for (let i = 0; i < 3; i++) expect(await sendOne()).toMatchObject({ host: 'smtp.new.example' });
    const get = await request(app()).get('/api/settings/email').expect(200);
    expect(get.body.config).toMatchObject({ host: 'smtp.new.example' });
  });

  it('removing the settings turns mail off', async () => {
    await request(app()).put('/api/settings/email').send(body('smtp.first.example')).expect(200);
    await request(app()).delete('/api/settings/email').expect(200);
    expect(await resolveEmailConfig()).toBeNull();
    const { deliverMail } = await import('../../src/lib/mail');
    expect((await deliverMail({ to: ['someone@example.test'], subject: 's', html: 'h', kind: 'test' } as any)).skipped).toBe(true);
  });
});
