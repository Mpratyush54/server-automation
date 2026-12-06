/**
 * lib/mail.ts: one retry only when the server cannot have accepted the message, rate limit,
 * queue bound, status recording and no credentials in logs or stored errors.
 */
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
  deliverMail, isRetryableMailError, lastMailStatus, safeMailError, sendMail, setMailDepsForTests, MailMessage,
} from '../../../src/lib/mail';
import type { ResolvedEmailConfig } from '../../../src/lib/email-config';

const CFG: ResolvedEmailConfig = {
  source: 'database', id: 'smtp-1', provider: 'custom', host: 'smtp.example.test', port: 587, tlsMode: 'starttls',
  username: 'AKIAUSERNAME', password: 'super-secret-pass', fromEmail: 'noreply@example.test',
};
const MSG: MailMessage = { to: ['a@example.test'], subject: 's', text: 't', html: '<p>h</p>', kind: 'test' };
const err = (o: Record<string, unknown>) => Object.assign(new Error(String(o.message || 'boom')), o);

let logs: string[];
beforeEach(() => {
  for (const k of Object.keys(mockRepos)) delete mockRepos[k];
  logs = [];
  jest.spyOn(console, 'log').mockImplementation((...a) => { logs.push(a.join(' ')); });
  jest.spyOn(console, 'warn').mockImplementation((...a) => { logs.push(a.join(' ')); });
});
afterEach(() => {
  jest.restoreAllMocks();
  setMailDepsForTests(null);
});

describe('isRetryableMailError', () => {
  it('retries connection failures before the body and 4xx replies', () => {
    expect(isRetryableMailError(err({ code: 'ECONNECTION', command: 'CONN' }))).toBe(true);
    expect(isRetryableMailError(err({ code: 'ECONNREFUSED' }))).toBe(true);
    expect(isRetryableMailError(err({ code: 'ETIMEDOUT', command: 'EHLO' }))).toBe(true);
    expect(isRetryableMailError(err({ code: 'ESOCKET', command: 'MAIL FROM' }))).toBe(true);
    expect(isRetryableMailError(err({ code: 'EENVELOPE', responseCode: 451, command: 'RCPT TO' }))).toBe(true);
    // 4xx at the end of DATA: the server refused the message for now, it did not accept it.
    expect(isRetryableMailError(err({ code: 'EMESSAGE', responseCode: 421, command: 'DATA' }))).toBe(true);
  });

  it('never retries after the body was handed over, on 5xx, auth errors or the overall deadline', () => {
    expect(isRetryableMailError(err({ code: 'ECONNECTION', command: 'DATA' }))).toBe(false);
    expect(isRetryableMailError(err({ code: 'ETIMEDOUT', command: 'DATA' }))).toBe(false);
    expect(isRetryableMailError(err({ code: 'ESOCKET', command: 'MESSAGE' }))).toBe(false);
    expect(isRetryableMailError(err({ responseCode: 550, command: 'RCPT TO' }))).toBe(false);
    expect(isRetryableMailError(err({ responseCode: 554, command: 'DATA' }))).toBe(false);
    expect(isRetryableMailError(err({ code: 'EAUTH', responseCode: 535 }))).toBe(false);
    expect(isRetryableMailError(Object.assign(new Error('SMTP send timed out'), { name: 'SmtpTimeoutError', code: 'ETIMEDOUT' }))).toBe(false);
    expect(isRetryableMailError(err({ code: 'EWHATEVER' }))).toBe(false);
    expect(isRetryableMailError(null)).toBe(false);
  });
});

describe('deliverMail', () => {
  it('sends once on success and records the status on the settings row', async () => {
    mockRepo('SmtpConfig').rows.push({ id: 'smtp-1', isDefault: true });
    const transport = jest.fn(async () => ({ accepted: ['a@example.test'] }));
    setMailDepsForTests({ transport, sleep: async () => {} });
    const r = await deliverMail(MSG, CFG);
    expect(r).toEqual({ ok: true, attempts: 1 });
    expect(transport).toHaveBeenCalledTimes(1);
    expect(mockRepo('SmtpConfig').rows[0]).toMatchObject({ lastSendOk: true, lastSendError: null });
    expect(lastMailStatus()).toMatchObject({ ok: true, kind: 'test' });
  });

  it('retries exactly once on a connection failure before the body', async () => {
    const transport = jest.fn()
      .mockRejectedValueOnce(err({ code: 'ECONNREFUSED', command: 'CONN' }))
      .mockRejectedValueOnce(err({ code: 'ECONNREFUSED', command: 'CONN' }))
      .mockResolvedValue({});
    const sleep = jest.fn(async () => {});
    setMailDepsForTests({ transport, sleep });
    const r = await deliverMail(MSG, CFG);
    expect(r).toMatchObject({ ok: false, attempts: 2, retryable: true });
    expect(transport).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledTimes(1);
  });

  it('a 4xx then success delivers on the second attempt', async () => {
    const transport = jest.fn().mockRejectedValueOnce(err({ responseCode: 451, command: 'RCPT TO' })).mockResolvedValue({});
    setMailDepsForTests({ transport, sleep: async () => {} });
    expect(await deliverMail(MSG, CFG)).toEqual({ ok: true, attempts: 2 });
  });

  it('does not retry once the message may have been accepted (no duplicates)', async () => {
    for (const e of [err({ code: 'ECONNECTION', command: 'DATA' }), Object.assign(new Error('timed out'), { name: 'SmtpTimeoutError', code: 'ETIMEDOUT' })]) {
      const transport = jest.fn().mockRejectedValue(e);
      setMailDepsForTests({ transport, sleep: async () => {} });
      expect(await deliverMail(MSG, CFG)).toMatchObject({ ok: false, attempts: 1, retryable: false });
      expect(transport).toHaveBeenCalledTimes(1);
    }
  });

  it('does not retry 5xx or auth failures', async () => {
    const transport = jest.fn().mockRejectedValue(err({ code: 'EAUTH', responseCode: 535, message: 'Invalid login' }));
    setMailDepsForTests({ transport, sleep: async () => {} });
    expect(await deliverMail(MSG, CFG)).toMatchObject({ ok: false, attempts: 1 });
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it('skips quietly when e-mail is not set up or there are no valid recipients', async () => {
    const transport = jest.fn();
    setMailDepsForTests({ transport, resolve: async () => null });
    expect(await deliverMail(MSG)).toMatchObject({ ok: false, skipped: true, attempts: 0 });
    expect(await deliverMail({ ...MSG, to: ['bad\r\nBcc: x@y.z', 'nope'] }, CFG)).toMatchObject({ skipped: true });
    expect(transport).not.toHaveBeenCalled();
  });

  it('never logs or stores the password, username or message content', async () => {
    mockRepo('SmtpConfig').rows.push({ id: 'smtp-1', isDefault: true });
    const transport = jest.fn().mockRejectedValue(err({ code: 'EAUTH', message: 'Invalid login: AKIAUSERNAME / super-secret-pass rejected' }));
    setMailDepsForTests({ transport, sleep: async () => {} });
    const r = await deliverMail({ ...MSG, text: 'reset token tok_123', html: 'tok_123' }, CFG);
    const stored = mockRepo('SmtpConfig').rows[0].lastSendError;
    for (const s of [r.error, stored, ...logs]) {
      expect(s).not.toContain('super-secret-pass');
      expect(s).not.toContain('AKIAUSERNAME');
      expect(s).not.toContain('tok_123');
    }
    expect(stored).toContain('Invalid login');
  });
});

describe('safeMailError', () => {
  it('redacts AUTH arguments and line breaks, caps length', () => {
    const s = safeMailError(new Error('AUTH PLAIN AGZvbwBiYXI=\r\n535 nope' + 'x'.repeat(500)));
    expect(s).not.toContain('AGZvbwBiYXI=');
    expect(s).not.toMatch(/[\r\n]/);
    expect(s.length).toBeLessThanOrEqual(300);
  });
});

describe('queue and rate limit', () => {
  it('sends in order and waits when the per-minute budget is used up', async () => {
    process.env.MAIL_RATE_PER_MINUTE = '2';
    let now = 1_000_000;
    const sent: string[] = [];
    const sleeps: number[] = [];
    setMailDepsForTests({
      resolve: async () => CFG,
      transport: async (_c, m) => { sent.push(m.subject); },
      now: () => now,
      sleep: async (ms) => { sleeps.push(ms); now += ms; },
    });
    try {
      const results = await Promise.all(['1', '2', '3'].map((s) => sendMail({ ...MSG, subject: s })));
      expect(results.every((r) => r.ok)).toBe(true);
      expect(sent).toEqual(['1', '2', '3']);
      expect(sleeps.length).toBeGreaterThanOrEqual(1);
      expect(sleeps[0]).toBeGreaterThanOrEqual(29_000); // 2/minute: the third waits ~30 s
    } finally {
      delete process.env.MAIL_RATE_PER_MINUTE;
    }
  });

  it('drops messages when the queue is full instead of growing without bound', async () => {
    process.env.MAIL_QUEUE_MAX = '1';
    let release!: () => void;
    setMailDepsForTests({
      resolve: async () => CFG,
      transport: () => new Promise<void>((r) => { release = r; }),
      sleep: async () => {},
    });
    try {
      const first = sendMail(MSG);       // taken by the worker at once
      await new Promise((r) => setImmediate(r));
      const second = sendMail(MSG);      // queued (1/1)
      const third = await sendMail(MSG); // full
      expect(third).toMatchObject({ ok: false, error: 'mail queue is full' });
      release();
      await first;
      await new Promise((r) => setImmediate(r));
      release();
      expect((await second).ok).toBe(true);
    } finally {
      delete process.env.MAIL_QUEUE_MAX;
    }
  });
});
