/**
 * The one place Cairn sends e-mail from (docs/operations/email.md).
 *
 * - Settings come from lib/email-config.ts (env override, then Settings -> Email).
 * - A per-process queue sends one message at a time, limited to MAIL_RATE_PER_MINUTE
 *   (default 30) and MAIL_QUEUE_MAX queued messages (default 500).
 * - Retry: at most one, and only when the server cannot have accepted the message: a
 *   connection failure before the message body was sent, or a 4xx reply. Never after the
 *   server accepted it (no duplicates), never on 5xx or authentication errors, and never on
 *   an ambiguous timeout during the transfer.
 * - Logs carry the kind, recipient count and error code only: never addresses' contents,
 *   bodies, links, usernames or passwords.
 */
import { resolveEmailConfig, ResolvedEmailConfig } from './email-config';
import type { RenderedEmail } from './email-templates';

export interface MailMessage extends RenderedEmail {
  to: string[];
  /** What this is (test, invite, deploy_failed, alert, ...): for logs and status only. */
  kind: string;
}

export interface MailResult {
  ok: boolean;
  /** No mail settings: nothing was attempted. */
  skipped?: boolean;
  attempts: number;
  error?: string;
  retryable?: boolean;
}

export type MailTransport = (cfg: ResolvedEmailConfig, msg: MailMessage, timeoutMs: number) => Promise<unknown>;

const CONNECTION_CODES = new Set(['ECONNECTION', 'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EDNS', 'ENOTFOUND', 'EHOSTUNREACH', 'ENETUNREACH', 'ESOCKET', 'EAI_AGAIN']);
/** SMTP commands sent before the message body: a failure here means nothing was accepted. */
const BEFORE_BODY = /^(CONN|GREETING|EHLO|HELO|LHLO|STARTTLS|AUTH.*|MAIL FROM|RCPT TO)$/i;

/**
 * True when sending again cannot deliver a second copy and may succeed:
 *  - a 4xx reply (the server refused for now; a 4xx after DATA also means "not accepted"),
 *  - a connection error raised before the message body was handed over.
 * False for 5xx, authentication failures, the overall send deadline and anything that
 * happened during or after the body transfer.
 */
export function isRetryableMailError(err: any): boolean {
  if (!err) return false;
  if (err.name === 'SmtpTimeoutError') return false; // whole-send deadline: may have been accepted
  if (err.code === 'EAUTH') return false;
  const reply = Number(err.responseCode);
  if (Number.isFinite(reply) && reply > 0) return reply >= 400 && reply < 500;
  if (!CONNECTION_CODES.has(String(err.code))) return false;
  const command = err.command === undefined || err.command === null ? '' : String(err.command).trim();
  return command === '' || BEFORE_BODY.test(command);
}

/** Error text safe to log or store: no credentials, capped. */
export function safeMailError(err: any, cfg?: Pick<ResolvedEmailConfig, 'username' | 'password' | 'apiKey'> | null): string {
  let msg = String(err?.message || err || 'unknown error');
  for (const secret of [cfg?.password, cfg?.apiKey, cfg?.username]) {
    if (secret && secret.length >= 3) msg = msg.split(secret).join('***');
  }
  msg = msg.replace(/(AUTH\s+\S+\s+)\S+/gi, '$1***').replace(/[\r\n]+/g, ' ');
  return msg.slice(0, 300);
}

function intEnv(name: string, fallback: number, min: number, max: number): number {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n >= min && n <= max ? Math.floor(n) : fallback;
}

export function mailSettings() {
  return {
    ratePerMinute: intEnv('MAIL_RATE_PER_MINUTE', 30, 1, 6000),
    queueMax: intEnv('MAIL_QUEUE_MAX', 500, 1, 100_000),
    timeoutMs: intEnv('MAIL_TIMEOUT_MS', 15_000, 1_000, 120_000),
    retryDelayMs: intEnv('MAIL_RETRY_DELAY_MS', 5_000, 0, 600_000),
  };
}

const defaultTransport: MailTransport = async (cfg, msg, timeoutMs) => {
  const { sendMail } = await import('./smtp-service');
  return sendMail(cfg, msg.to, msg.subject, msg.html, { timeoutMs, text: msg.text });
};

interface Deps {
  transport: MailTransport;
  resolve: () => Promise<ResolvedEmailConfig | null>;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
}

const defaultDeps: Deps = {
  transport: defaultTransport,
  resolve: () => resolveEmailConfig(),
  sleep: (ms) => new Promise((r) => { const t = setTimeout(r, ms); t.unref?.(); }),
  now: () => Date.now(),
};
let deps: Deps = { ...defaultDeps };

/** Tests: swap the transport / config / clock. */
export function setMailDepsForTests(patch: Partial<Deps> | null): void {
  deps = patch ? { ...defaultDeps, ...patch } : { ...defaultDeps };
  resetMailQueueForTests();
}

// ---------------------------------------------------------------------------
// Status of the last send (env-configured mail has no row, so it lives here too)
// ---------------------------------------------------------------------------

export interface MailStatus { at: string; ok: boolean; error: string | null; kind: string }
let lastStatus: MailStatus | null = null;

export function lastMailStatus(): MailStatus | null {
  return lastStatus;
}

async function recordStatus(cfg: ResolvedEmailConfig, kind: string, ok: boolean, error: string | null): Promise<void> {
  lastStatus = { at: new Date(deps.now()).toISOString(), ok, error, kind };
  if (cfg.source !== 'database' || !cfg.id) return;
  try {
    const { getDb } = await import('../config/database');
    const { SmtpConfig } = await import('../entities/SmtpConfig');
    await (await getDb()).getRepository(SmtpConfig).update({ id: cfg.id }, {
      lastSendAt: new Date(deps.now()), lastSendOk: ok, lastSendError: error ? error.slice(0, 500) : null,
    });
  } catch { /* status is best effort */ }
}

// ---------------------------------------------------------------------------
// Sending
// ---------------------------------------------------------------------------

function cleanRecipients(to: string[]): string[] {
  const seen: string[] = [];
  for (const raw of to) {
    const a = String(raw || '').trim();
    if (!a || /[\r\n,;<>]/.test(a) || !a.includes('@')) continue;
    if (!seen.some((s) => s.toLowerCase() === a.toLowerCase())) seen.push(a);
  }
  return seen;
}

/** Send now (no queue): one attempt, plus one retry when {@link isRetryableMailError}. */
export async function deliverMail(msg: MailMessage, cfgOverride?: ResolvedEmailConfig | null): Promise<MailResult> {
  const to = cleanRecipients(msg.to);
  if (!to.length) return { ok: false, skipped: true, attempts: 0, error: 'no recipients' };
  const cfg = cfgOverride === undefined ? await deps.resolve() : cfgOverride;
  if (!cfg) return { ok: false, skipped: true, attempts: 0, error: 'e-mail is not set up' };
  const { timeoutMs, retryDelayMs } = mailSettings();
  const message = { ...msg, to };

  let attempts = 0;
  for (;;) {
    attempts++;
    try {
      await deps.transport(cfg, message, timeoutMs);
      console.log(`[mail] sent kind=${msg.kind} recipients=${to.length} attempts=${attempts}`);
      await recordStatus(cfg, msg.kind, true, null);
      return { ok: true, attempts };
    } catch (err: any) {
      const retryable = isRetryableMailError(err);
      const error = safeMailError(err, cfg);
      if (retryable && attempts < 2) {
        console.warn(`[mail] retrying kind=${msg.kind} code=${err?.code || '-'} reply=${err?.responseCode || '-'}`);
        await deps.sleep(retryDelayMs);
        continue;
      }
      console.warn(`[mail] failed kind=${msg.kind} recipients=${to.length} attempts=${attempts} code=${err?.code || '-'} reply=${err?.responseCode || '-'}`);
      await recordStatus(cfg, msg.kind, false, error);
      return { ok: false, attempts, error, retryable };
    }
  }
}

/** True when mail settings exist (env or Settings -> Email). */
export async function mailConfigured(): Promise<boolean> {
  try {
    return !!(await deps.resolve());
  } catch {
    return false;
  }
}

// Queue: one sender per process, token bucket for the rate limit.
interface Queued { msg: MailMessage; resolve: (r: MailResult) => void }
let queue: Queued[] = [];
let running = false;
let tokens = -1;
let refilledAt = 0;

export function resetMailQueueForTests(): void {
  queue = [];
  running = false;
  tokens = -1;
  refilledAt = 0;
  lastStatus = null;
}

export function queuedMailCount(): number {
  return queue.length;
}

async function takeToken(): Promise<void> {
  const { ratePerMinute } = mailSettings();
  for (;;) {
    const now = deps.now();
    if (tokens < 0) { tokens = ratePerMinute; refilledAt = now; }
    const refill = ((now - refilledAt) / 60_000) * ratePerMinute;
    if (refill > 0) { tokens = Math.min(ratePerMinute, tokens + refill); refilledAt = now; }
    if (tokens >= 1) { tokens -= 1; return; }
    await deps.sleep(Math.ceil(((1 - tokens) / ratePerMinute) * 60_000));
  }
}

async function drain(): Promise<void> {
  if (running) return;
  running = true;
  try {
    while (queue.length) {
      const item = queue.shift()!;
      await takeToken();
      let result: MailResult;
      try {
        result = await deliverMail(item.msg);
      } catch (err: any) {
        result = { ok: false, attempts: 0, error: safeMailError(err) };
      }
      item.resolve(result);
    }
  } finally {
    running = false;
  }
}

/**
 * Queue a message. Resolves with the result once it was sent (or given up); never rejects.
 * Callers that must not block (deploy hooks) can ignore the promise.
 */
export function sendMail(msg: MailMessage): Promise<MailResult> {
  if (queue.length >= mailSettings().queueMax) {
    console.warn(`[mail] queue full, dropped kind=${msg.kind}`);
    return Promise.resolve({ ok: false, attempts: 0, error: 'mail queue is full' });
  }
  return new Promise<MailResult>((resolve) => {
    queue.push({ msg, resolve });
    void drain();
  });
}
