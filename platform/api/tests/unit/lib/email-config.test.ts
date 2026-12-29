/**
 * lib/email-config.ts: Settings -> Email validation, SES preset, env precedence (override vs
 * seed), the API view never containing the password, and encryption of the password at rest.
 */
import { getMetadataArgsStorage } from 'typeorm';
import { MemoryRepo } from '../../helpers/memory-repo';

const mockRepos: Record<string, MemoryRepo<any>> = {};
function mockRepo(name: string): MemoryRepo<any> {
  if (!mockRepos[name]) mockRepos[name] = new MemoryRepo();
  return mockRepos[name];
}
jest.mock('../../../src/config/database', () => ({
  getDb: async () => ({ getRepository: (entity: any) => mockRepo(typeof entity === 'string' ? entity : entity?.name) }),
}));

import {
  EMAIL_PRESETS, envEmailConfig, envMode, envVarsSet, parseEmailSettingsInput, portalUrl, publicEmailConfig,
  loadDefaultRow, resolveEmailConfig, seedEmailFromEnv, sesSmtpHost, sesRegionOf,
} from '../../../src/lib/email-config';
import { SmtpConfig } from '../../../src/entities/SmtpConfig';
import { smtpSecretTransformer, isEncryptedSmtpSecret } from '../../../src/lib/smtp-secrets';
import { transportOptions } from '../../../src/lib/smtp-service';

process.env.SECRETS_ENCRYPTION_KEY = 'test-key-for-email-config';

const VALID = { host: 'smtp.example.test', port: 587, tlsMode: 'starttls', username: 'u', password: 'p', fromEmail: 'noreply@example.test' };

beforeEach(() => {
  for (const k of Object.keys(mockRepos)) delete mockRepos[k];
});

describe('parseEmailSettingsInput', () => {
  it('accepts a valid SMTP server and reads only known fields', () => {
    const r = parseEmailSettingsInput({ ...VALID, fromName: 'Cairn', replyTo: 'ops@example.test', id: 'x', isDefault: false, apiKey: 'k' });
    expect(r).toEqual({
      host: 'smtp.example.test', port: 587, tlsMode: 'starttls', username: 'u', password: 'p',
      fromEmail: 'noreply@example.test', fromName: 'Cairn', replyTo: 'ops@example.test',
    });
  });

  it('builds the SES SMTP endpoint from a region', () => {
    const r = parseEmailSettingsInput({ region: 'eu-west-1', fromEmail: 'a@example.test' });
    expect(r.host).toBe('email-smtp.eu-west-1.amazonaws.com');
    expect(r.port).toBe(587);
    expect(r.tlsMode).toBe('starttls');
    expect(sesSmtpHost('ap-south-1')).toBe('email-smtp.ap-south-1.amazonaws.com');
    expect(sesRegionOf('email-smtp.ap-south-1.amazonaws.com')).toBe('ap-south-1');
    expect(() => parseEmailSettingsInput({ region: 'mars-1', fromEmail: 'a@example.test' })).toThrow(/region/);
  });

  it('defaults the port from the TLS mode', () => {
    expect(parseEmailSettingsInput({ ...VALID, port: undefined, tlsMode: 'tls' }).port).toBe(465);
    expect(parseEmailSettingsInput({ ...VALID, port: '', tlsMode: 'starttls' }).port).toBe(587);
  });

  it('a blank password keeps the stored one; clearPassword removes it', () => {
    expect(parseEmailSettingsInput({ ...VALID, password: '' }).password).toBeUndefined();
    expect(parseEmailSettingsInput({ ...VALID, password: undefined }).password).toBeUndefined();
    expect(parseEmailSettingsInput({ ...VALID, password: '', clearPassword: true }).password).toBeNull();
  });

  it.each([
    [{ ...VALID, host: '' }, /host/],
    [{ ...VALID, host: 'bad host!' }, /host/],
    [{ ...VALID, host: 'smtp.example.test\r\nX: y' }, /host/],
    [{ ...VALID, port: 70000 }, /port/],
    [{ ...VALID, port: 'abc' }, /port/],
    [{ ...VALID, tlsMode: 'ssl3' }, /tlsMode/],
    [{ ...VALID, fromEmail: '' }, /from address/],
    [{ ...VALID, fromEmail: 'not-an-email' }, /from address/],
    [{ ...VALID, fromName: 'Evil" <x@y.z>' }, /from name/],
    [{ ...VALID, replyTo: 'nope' }, /reply-to/],
    [{ ...VALID, password: 42 }, /password/],
    [{ ...VALID, password: 'x'.repeat(1025) }, /password/],
    ['string', /object/],
  ])('rejects %j', (body, msg) => {
    expect(() => parseEmailSettingsInput(body)).toThrow(msg as RegExp);
  });

  it('presets include SES on port 587 with STARTTLS', () => {
    const ses = EMAIL_PRESETS.find((p) => p.id === 'ses')!;
    expect(ses).toMatchObject({ port: 587, tlsMode: 'starttls', region: true });
    expect(EMAIL_PRESETS.every((p) => p.port > 0 && p.host)).toBe(true);
  });
});

describe('TLS modes reach nodemailer', () => {
  it('starttls requires the upgrade, tls is implicit TLS', () => {
    expect(transportOptions({ provider: 'custom', host: 'h', port: 587, tlsMode: 'starttls', fromEmail: 'a@b.c' })).toMatchObject({ secure: false, requireTLS: true, port: 587 });
    expect(transportOptions({ provider: 'custom', host: 'h', tlsMode: 'tls', fromEmail: 'a@b.c' })).toMatchObject({ secure: true, port: 465 });
    expect(transportOptions({ provider: 'custom', host: 'h', tlsMode: 'none', fromEmail: 'a@b.c' }).requireTLS).toBeUndefined();
    // Legacy rows without tls_mode keep using `secure`.
    expect(transportOptions({ provider: 'custom', host: 'h', secure: true, fromEmail: 'a@b.c' })).toMatchObject({ secure: true });
  });
});

describe('environment precedence', () => {
  const ENV = { SMTP_HOST: 'smtp.env.test', SMTP_PORT: '2525', SMTP_USER: 'envuser', SMTP_PASS: 'envpass', SMTP_FROM_EMAIL: 'env@example.test' };

  it('reads SMTP_* and needs a host and a from address', () => {
    expect(envEmailConfig({})).toBeNull();
    expect(envEmailConfig({ SMTP_HOST: 'h' })).toBeNull();
    expect(envEmailConfig(ENV)).toMatchObject({ source: 'env', host: 'smtp.env.test', port: 2525, tlsMode: 'starttls', username: 'envuser' });
    expect(envEmailConfig({ SMTP_PROVIDER: 'ses', SMTP_AWS_REGION: 'eu-central-1', SMTP_FROM_EMAIL: 'a@example.test' })!.host).toBe('email-smtp.eu-central-1.amazonaws.com');
    expect(envEmailConfig({ ...ENV, SMTP_PORT: '465' })!.tlsMode).toBe('tls');
    expect(envVarsSet(ENV)).toEqual(['SMTP_HOST', 'SMTP_PORT', 'SMTP_USER', 'SMTP_PASS', 'SMTP_FROM_EMAIL']);
  });

  it('override (default): env wins over the database row', async () => {
    mockRepo('SmtpConfig').rows.push({ id: 'db', isDefault: true, provider: 'custom', host: 'smtp.db.test', fromEmail: 'db@example.test' });
    expect(envMode(ENV)).toBe('override');
    expect((await resolveEmailConfig(ENV))!.host).toBe('smtp.env.test');
    expect((await resolveEmailConfig({}))!).toMatchObject({ source: 'database', host: 'smtp.db.test', id: 'db' });
  });

  it('seed: database wins; env is written once when there is no row', async () => {
    const env = { ...ENV, SMTP_CONFIG_MODE: 'seed' };
    expect(await seedEmailFromEnv(ENV)).toBe(false); // override mode never seeds
    expect(await seedEmailFromEnv(env)).toBe(true);
    expect(mockRepo('SmtpConfig').rows).toHaveLength(1);
    expect(mockRepo('SmtpConfig').rows[0]).toMatchObject({ isDefault: true, host: 'smtp.env.test', port: 2525, tlsMode: 'starttls', password: 'envpass' });
    expect(await seedEmailFromEnv(env)).toBe(false); // only once
    mockRepo('SmtpConfig').rows[0].host = 'smtp.changed-in-portal.test';
    expect((await resolveEmailConfig(env))!.host).toBe('smtp.changed-in-portal.test');
  });

  it('nothing configured: null', async () => {
    expect(await resolveEmailConfig({})).toBeNull();
  });

  it('portal links come from PORTAL_URL or DOMAIN', () => {
    expect(portalUrl({ PORTAL_URL: 'https://cairn.example.test/' })).toBe('https://cairn.example.test');
    expect(portalUrl({ DOMAIN: 'example.test' })).toBe('https://example.test');
    expect(portalUrl({})).toBeNull();
  });
});

describe('loadDefaultRow (rows saved by older releases)', () => {
  const row = (id: string, isDefault: boolean) => ({ id, isDefault, provider: 'custom', host: `${id}.example.test`, port: 587, fromEmail: 'a@example.test' });

  it('prefers the row marked default', async () => {
    mockRepo('SmtpConfig').rows.push(row('other', false), row('marked', true));
    expect((await loadDefaultRow())!.id).toBe('marked');
  });

  it('falls back to the single row when none is marked default', async () => {
    mockRepo('SmtpConfig').rows.push(row('only', false));
    expect((await loadDefaultRow())!.id).toBe('only');
    expect((await resolveEmailConfig({}))!.host).toBe('only.example.test');
  });

  it('does not guess between several unmarked rows', async () => {
    mockRepo('SmtpConfig').rows.push(row('a', false), row('b', false));
    expect(await loadDefaultRow()).toBeNull();
  });

  it('seed mode does not add a second row next to an unmarked one', async () => {
    mockRepo('SmtpConfig').rows.push(row('only', false));
    expect(await seedEmailFromEnv({ SMTP_HOST: 'smtp.env.test', SMTP_FROM_EMAIL: 'env@example.test', SMTP_CONFIG_MODE: 'seed' })).toBe(false);
    expect(mockRepo('SmtpConfig').rows).toHaveLength(1);
  });
});

describe('secrets', () => {
  it('the API view never contains the password', () => {
    const out = publicEmailConfig({ source: 'env', provider: 'custom', host: 'h', username: 'u', password: 'p4ss-w0rd', fromEmail: 'a@b.c' });
    expect(JSON.stringify(out)).not.toContain('p4ss-w0rd');
    expect(out).toMatchObject({ hasPassword: true, tlsMode: 'starttls' });
  });

  it('the password column is encrypted at rest', () => {
    const col = getMetadataArgsStorage().columns.find((c) => c.target === SmtpConfig && c.propertyName === 'password');
    expect(col?.options.transformer).toBe(smtpSecretTransformer);
    const stored = smtpSecretTransformer.to('ses-smtp-password')!;
    expect(isEncryptedSmtpSecret(stored)).toBe(true);
    expect(stored).not.toContain('ses-smtp-password');
    expect(smtpSecretTransformer.from(stored)).toBe('ses-smtp-password');
  });
});
