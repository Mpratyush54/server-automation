/**
 * Where Cairn's outgoing e-mail settings come from (docs/operations/email.md).
 *
 * Precedence:
 *   1. Environment (SMTP_HOST or SMTP_PROVIDER=ses, plus SMTP_FROM_EMAIL) with
 *      SMTP_CONFIG_MODE=override (the default): the env settings are used and the
 *      Settings -> Email page is read-only.
 *   2. The default row in smtp_configs (Settings -> Email).
 *   3. Nothing: e-mail is off and senders skip quietly.
 *
 * With SMTP_CONFIG_MODE=seed the env settings are written to the database once at
 * startup, only when no default row exists, and the page stays editable.
 */
import { SmtpConfig, SmtpProvider } from '../entities/SmtpConfig';
import type { SmtpOptions } from './smtp-service';

export type TlsMode = 'starttls' | 'tls' | 'none';
export const TLS_MODES: TlsMode[] = ['starttls', 'tls', 'none'];

export interface ResolvedEmailConfig extends SmtpOptions {
  source: 'env' | 'database';
  /** smtp_configs row id when source is database. */
  id?: string;
}

export interface EmailPreset {
  id: string;
  label: string;
  host: string;
  port: number;
  tlsMode: TlsMode;
  /** Hint for the username field. */
  usernameHint?: string;
  /** Needs a region (SES). */
  region?: boolean;
}

/** SES SMTP endpoint for a region: email-smtp.<region>.amazonaws.com, port 587 with STARTTLS. */
export function sesSmtpHost(region: string): string {
  return `email-smtp.${region}.amazonaws.com`;
}

export const AWS_REGION = /^[a-z]{2}(?:-[a-z]+)+-\d$/;

export const EMAIL_PRESETS: EmailPreset[] = [
  { id: 'ses', label: 'Amazon SES', host: sesSmtpHost('us-east-1'), port: 587, tlsMode: 'starttls', usernameHint: 'SES SMTP username', region: true },
  { id: 'sendgrid', label: 'SendGrid', host: 'smtp.sendgrid.net', port: 587, tlsMode: 'starttls', usernameHint: 'apikey' },
  { id: 'mailgun', label: 'Mailgun', host: 'smtp.mailgun.org', port: 587, tlsMode: 'starttls', usernameHint: 'postmaster@your-domain' },
  { id: 'postmark', label: 'Postmark', host: 'smtp.postmarkapp.com', port: 587, tlsMode: 'starttls', usernameHint: 'Server API token' },
  { id: 'resend', label: 'Resend', host: 'smtp.resend.com', port: 587, tlsMode: 'starttls', usernameHint: 'resend' },
  { id: 'google', label: 'Google Workspace', host: 'smtp.gmail.com', port: 587, tlsMode: 'starttls', usernameHint: 'you@your-domain' },
  { id: 'microsoft', label: 'Microsoft 365', host: 'smtp.office365.com', port: 587, tlsMode: 'starttls', usernameHint: 'you@your-domain' },
];

const HOSTNAME = /^(?=.{1,253}$)(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)(?:\.(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?))*$/;
const IPV4 = /^(?:\d{1,3}\.){3}\d{1,3}$/;
export const EMAIL_ADDRESS = /^[^\s@"<>,;:\\()[\]]{1,64}@[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?\.[A-Za-z]{2,}$/;

export class EmailConfigError extends Error {}

/** Body of PUT /settings/email after validation. `password: undefined` keeps the stored one. */
export interface EmailSettingsInput {
  host: string;
  port: number;
  tlsMode: TlsMode;
  username: string | null;
  password: string | null | undefined;
  fromEmail: string;
  fromName: string | null;
  replyTo: string | null;
}

function str(v: unknown, field: string, max: number): string | null {
  if (v === undefined || v === null) return null;
  if (typeof v !== 'string') throw new EmailConfigError(`${field} must be text`);
  const t = v.trim();
  if (t.length > max) throw new EmailConfigError(`${field} must be at most ${max} characters`);
  return t || null;
}

/** Validate the Settings -> Email form. Only these fields are read. */
export function parseEmailSettingsInput(body: unknown): EmailSettingsInput {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new EmailConfigError('body must be an object');
  const b = body as Record<string, unknown>;

  let host = str(b.host, 'host', 253);
  const region = str(b.region, 'region', 32);
  if (!host && region) {
    if (!AWS_REGION.test(region)) throw new EmailConfigError('region must be an AWS region, for example us-east-1');
    host = sesSmtpHost(region);
  }
  if (!host) throw new EmailConfigError('Enter the mail server host');
  if (!HOSTNAME.test(host) && !IPV4.test(host)) throw new EmailConfigError('host must be a host name or IPv4 address');

  const tlsMode = (b.tlsMode ?? 'starttls') as TlsMode;
  if (!TLS_MODES.includes(tlsMode)) throw new EmailConfigError(`tlsMode must be one of ${TLS_MODES.join(', ')}`);

  let port = tlsMode === 'tls' ? 465 : 587;
  if (b.port !== undefined && b.port !== null && b.port !== '') {
    const n = Number(b.port);
    if (!Number.isInteger(n) || n < 1 || n > 65535) throw new EmailConfigError('port must be a whole number from 1 to 65535');
    port = n;
  }

  const username = str(b.username, 'username', 255);
  let password: string | null | undefined;
  if (b.clearPassword === true) password = null;
  else if (typeof b.password === 'string' && b.password !== '') {
    if (b.password.length > 1024) throw new EmailConfigError('password must be at most 1024 characters');
    password = b.password;
  } else if (b.password !== undefined && b.password !== null && b.password !== '') {
    throw new EmailConfigError('password must be text');
  }

  const fromEmail = str(b.fromEmail, 'fromEmail', 255);
  if (!fromEmail) throw new EmailConfigError('Enter the from address');
  if (!EMAIL_ADDRESS.test(fromEmail)) throw new EmailConfigError('from address must be an e-mail address');

  const fromName = str(b.fromName, 'fromName', 100);
  if (fromName && /[\r\n"<>]/.test(fromName)) throw new EmailConfigError('from name must not contain quotes, angle brackets or line breaks');

  const replyTo = str(b.replyTo, 'replyTo', 255);
  if (replyTo && !EMAIL_ADDRESS.test(replyTo)) throw new EmailConfigError('reply-to must be an e-mail address');

  return { host, port, tlsMode, username, password, fromEmail, fromName, replyTo };
}

// ---------------------------------------------------------------------------
// Environment
// ---------------------------------------------------------------------------

export type EnvMode = 'override' | 'seed';

export function envMode(env: NodeJS.ProcessEnv = process.env): EnvMode {
  return String(env.SMTP_CONFIG_MODE || '').toLowerCase() === 'seed' ? 'seed' : 'override';
}

/** Env var names that hold mail settings and are set (values never returned). */
export const EMAIL_ENV_VARS = [
  'SMTP_PROVIDER', 'SMTP_HOST', 'SMTP_PORT', 'SMTP_TLS', 'SMTP_USER', 'SMTP_PASS',
  'SMTP_FROM_EMAIL', 'SMTP_FROM_NAME', 'SMTP_REPLY_TO', 'SMTP_AWS_REGION', 'SMTP_CONFIG_MODE',
];

export function envVarsSet(env: NodeJS.ProcessEnv = process.env): string[] {
  return EMAIL_ENV_VARS.filter((k) => !!env[k]);
}

/**
 * Mail settings from SMTP_* env vars, or null when they are incomplete. SMTP_PROVIDER=ses
 * with SMTP_AWS_REGION builds the SES endpoint; SMTP_USER / SMTP_PASS are the SES SMTP
 * credentials (not an IAM access key).
 */
export function envEmailConfig(env: NodeJS.ProcessEnv = process.env): ResolvedEmailConfig | null {
  const fromEmail = (env.SMTP_FROM_EMAIL || '').trim();
  let host = (env.SMTP_HOST || '').trim();
  if (!host && String(env.SMTP_PROVIDER || '').toLowerCase() === 'ses') {
    const region = (env.SMTP_AWS_REGION || 'us-east-1').trim();
    if (AWS_REGION.test(region)) host = sesSmtpHost(region);
  }
  if (!host || !fromEmail) return null;
  const tlsRaw = String(env.SMTP_TLS || '').toLowerCase();
  const tlsMode: TlsMode = TLS_MODES.includes(tlsRaw as TlsMode) ? (tlsRaw as TlsMode) : Number(env.SMTP_PORT) === 465 ? 'tls' : 'starttls';
  const port = Number(env.SMTP_PORT) || (tlsMode === 'tls' ? 465 : 587);
  return {
    source: 'env',
    provider: 'custom',
    host,
    port,
    tlsMode,
    secure: tlsMode === 'tls',
    username: env.SMTP_USER || undefined,
    password: env.SMTP_PASS || undefined,
    fromEmail,
    fromName: env.SMTP_FROM_NAME || 'Cairn',
    replyTo: env.SMTP_REPLY_TO || null,
  };
}

// ---------------------------------------------------------------------------
// Resolution
// ---------------------------------------------------------------------------

export function fromRow(row: SmtpConfig): ResolvedEmailConfig {
  return {
    source: 'database',
    id: row.id,
    provider: row.provider as SmtpOptions['provider'],
    host: row.host || undefined,
    port: row.port || undefined,
    secure: row.secure,
    tlsMode: row.tlsMode ?? null,
    username: row.username || undefined,
    password: row.password || undefined,
    apiKey: row.apiKey || undefined,
    fromEmail: row.fromEmail,
    fromName: row.fromName || undefined,
    replyTo: row.replyTo ?? null,
  };
}

/**
 * The smtp_configs row Settings -> Email reads and writes. Older releases often saved the only
 * row with is_default=false (the old form had no set-default action), so when no row is marked
 * default and exactly one row exists, that row is used. With several unmarked rows nothing is
 * guessed here; migration 1799000000810 promotes the most recently updated one on upgrade.
 * Saving through Settings -> Email unmarks every other row, so only one stays marked.
 */
export async function loadDefaultRow(): Promise<SmtpConfig | null> {
  const { getDb } = await import('../config/database');
  const repo = (await getDb()).getRepository(SmtpConfig);
  // Newest first: if more than one row is marked default (older releases never unmarked the
  // others), every reader agrees on the same one, and it is the row Settings -> Email last saved.
  const marked = await repo.findOne({ where: { isDefault: true }, order: { updatedAt: 'DESC' } });
  if (marked) return marked;
  const rows = await repo.find({ take: 2 });
  return rows.length === 1 ? rows[0] : null;
}

/** The settings mail is sent with right now, or null when e-mail is off. */
export async function resolveEmailConfig(env: NodeJS.ProcessEnv = process.env): Promise<ResolvedEmailConfig | null> {
  const fromEnv = envEmailConfig(env);
  if (fromEnv && envMode(env) === 'override') return fromEnv;
  const row = await loadDefaultRow();
  if (row) return fromRow(row);
  return fromEnv; // seed mode before the seed ran
}

/** SMTP_CONFIG_MODE=seed: write env settings to the database when there is no default row. */
export async function seedEmailFromEnv(env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  if (envMode(env) !== 'seed') return false;
  const cfg = envEmailConfig(env);
  if (!cfg) return false;
  const { getDb } = await import('../config/database');
  const repo = (await getDb()).getRepository(SmtpConfig);
  if (await loadDefaultRow()) return false;
  await repo.save(repo.create({
    name: 'Email',
    provider: SmtpProvider.CUSTOM,
    host: cfg.host!,
    port: cfg.port!,
    secure: cfg.tlsMode === 'tls',
    tlsMode: cfg.tlsMode as TlsMode,
    username: cfg.username || null,
    password: cfg.password || null,
    apiKey: null,
    fromEmail: cfg.fromEmail,
    fromName: cfg.fromName || null,
    replyTo: cfg.replyTo || null,
    isDefault: true,
  }));
  return true;
}

/** API view of the active settings: never the password. */
export function publicEmailConfig(cfg: ResolvedEmailConfig | null) {
  if (!cfg) return null;
  const tlsMode = cfg.tlsMode || (cfg.secure ? 'tls' : 'starttls');
  return {
    source: cfg.source,
    provider: cfg.provider,
    host: cfg.host || null,
    port: cfg.port || null,
    tlsMode,
    username: cfg.username || null,
    hasPassword: !!(cfg.password || cfg.apiKey),
    fromEmail: cfg.fromEmail,
    fromName: cfg.fromName || null,
    replyTo: cfg.replyTo || null,
  };
}

/** Portal base URL for links in e-mail (PORTAL_URL, else https://DOMAIN), or null. */
export function portalUrl(env: NodeJS.ProcessEnv = process.env): string | null {
  if (env.PORTAL_URL) return env.PORTAL_URL.replace(/\/+$/, '');
  const domain = String(env.DOMAIN || '').trim().replace(/^https?:\/\//i, '').replace(/\/.*$/, '');
  return domain ? `https://${domain}` : null;
}

/** The AWS region when the host is an SES SMTP endpoint. */
export function sesRegionOf(host: string | null | undefined): string | null {
  const m = /^email-smtp\.([a-z0-9-]+)\.amazonaws\.com$/i.exec(String(host || ''));
  return m ? m[1].toLowerCase() : null;
}
