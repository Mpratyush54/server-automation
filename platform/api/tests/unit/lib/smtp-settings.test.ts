/**
 * SMTP settings: credentials encrypted at rest with transparent reads of legacy plaintext
 * rows. Input validation for Settings > Email is in email-config.test.ts.
 */
import {
  decryptSmtpSecret, encryptLegacySmtpSecrets, encryptSmtpSecret, isEncryptedSmtpSecret, publicSmtpConfig, smtpSecretTransformer,
} from '../../../src/lib/smtp-secrets';

process.env.SECRETS_ENCRYPTION_KEY = 'test-key-for-smtp';

describe('SMTP credentials at rest', () => {
  it('encrypts with a marker prefix and decrypts back', () => {
    const enc = encryptSmtpSecret('hunter2-password')!;
    expect(isEncryptedSmtpSecret(enc)).toBe(true);
    expect(enc).not.toContain('hunter2');
    expect(decryptSmtpSecret(enc)).toBe('hunter2-password');
    expect(encryptSmtpSecret(enc)).toBe(enc); // idempotent
    expect(encryptSmtpSecret(null)).toBeNull();
    expect(encryptSmtpSecret('')).toBeNull();
  });

  it('legacy plaintext rows are still readable', () => {
    expect(decryptSmtpSecret('legacy-plain')).toBe('legacy-plain');
    expect(smtpSecretTransformer.from('legacy-plain')).toBe('legacy-plain');
    expect(smtpSecretTransformer.from(null)).toBeNull();
    expect(smtpSecretTransformer.from(smtpSecretTransformer.to('k3y')!)).toBe('k3y');
  });

  it('a value that cannot be decrypted (key changed) reads as null instead of throwing', () => {
    const enc = encryptSmtpSecret('x')!;
    const key = process.env.SECRETS_ENCRYPTION_KEY;
    process.env.SECRETS_ENCRYPTION_KEY = 'another-key';
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(decryptSmtpSecret(enc)).toBeNull();
    } finally {
      process.env.SECRETS_ENCRYPTION_KEY = key;
      warn.mockRestore();
    }
  });

  it('startup migration re-saves only plaintext values, encrypted', async () => {
    const calls: { sql: string; params?: any[] }[] = [];
    const ds = {
      query: async (sql: string, params?: any[]) => {
        calls.push({ sql, params });
        if (/^\s*SELECT/.test(sql)) return [{ id: 'a', password: 'plain-pass', api_key: null }, { id: 'b', password: encryptSmtpSecret('p2'), api_key: 'plain-key' }];
        return [];
      },
    };
    expect(await encryptLegacySmtpSecrets(ds as any)).toBe(2);
    const updates = calls.filter((c) => c.sql.startsWith('UPDATE'));
    expect(updates).toHaveLength(2);
    const [pa, ka, ida] = updates[0].params!;
    expect(ida).toBe('a');
    expect(isEncryptedSmtpSecret(pa)).toBe(true);
    expect(decryptSmtpSecret(pa)).toBe('plain-pass');
    expect(ka).toBeNull();
    const [pb, kb] = updates[1].params!;
    expect(decryptSmtpSecret(pb)).toBe('p2');
    expect(decryptSmtpSecret(kb)).toBe('plain-key');
    expect(JSON.stringify(updates.map((u) => u.params))).not.toContain('plain-pass');
  });

  it('migration is a no-op without an encryption key', async () => {
    const key = process.env.SECRETS_ENCRYPTION_KEY;
    delete process.env.SECRETS_ENCRYPTION_KEY;
    try {
      const ds = { query: jest.fn() };
      expect(await encryptLegacySmtpSecrets(ds as any)).toBe(0);
      expect(ds.query).not.toHaveBeenCalled();
    } finally {
      process.env.SECRETS_ENCRYPTION_KEY = key;
    }
  });

  it('API shape never contains the secret', () => {
    const out = publicSmtpConfig({ id: 'x', name: 'n', password: 'p@ss', apiKey: null });
    expect(out).toMatchObject({ password: '***', apiKey: null, hasPassword: true, hasApiKey: false });
    expect(JSON.stringify(out)).not.toContain('p@ss');
  });
});
