/**
 * Settings -> Email (docs/operations/email.md). Admin only. Saving or removing the settings
 * needs a recent MFA step-up and is audited; the password is encrypted at rest
 * (lib/smtp-secrets.ts) and never returned. Notification preferences live here too
 * (any signed-in person, their own only).
 */
import { Router, Request, Response } from 'express';
import { Not } from 'typeorm';
import { getDb } from '../config/database';
import { SmtpConfig, SmtpProvider } from '../entities/SmtpConfig';
import {
  AuthenticatedRequest, expressAuthenticate, logAudit, requireHumanJwt, requireRecentMfa,
} from '../middleware/auth';
import { requireRoleGate } from '../lib/role-gate';
import {
  EMAIL_PRESETS, EmailConfigError, envEmailConfig, envMode, envVarsSet, fromRow, parseEmailSettingsInput,
  loadDefaultRow, portalUrl, publicEmailConfig, resolveEmailConfig,
} from '../lib/email-config';
import { emailDnsRows } from '../lib/email-dns';
import { testEmail } from '../lib/email-templates';
import { deliverMail, lastMailStatus } from '../lib/mail';
import { getPrefs, parsePrefsInput, PrefsInputError, setPrefs, NOTIFICATION_TYPES } from '../lib/notification-prefs';

const router = Router();
const adminOnly = requireRoleGate('role.settings.email'); // admins only

/** Settings are locked while env vars override them. */
function envOverrides(): boolean {
  return !!envEmailConfig() && envMode() === 'override';
}

async function statusFor(row: SmtpConfig | null) {
  if (row && row.lastSendAt && !envOverrides()) {
    return { lastSendAt: new Date(row.lastSendAt).toISOString(), ok: !!row.lastSendOk, error: row.lastSendError || null };
  }
  const s = lastMailStatus();
  return s ? { lastSendAt: s.at, ok: s.ok, error: s.error } : null;
}

/** Host, port or username differ from the stored row (host compared without case). */
export function serverChanged(
  existing: Pick<SmtpConfig, 'host' | 'port' | 'username'>,
  input: { host: string; port: number; username: string | null },
): boolean {
  const host = (h: string | null | undefined) => String(h || '').trim().toLowerCase();
  return host(existing.host) !== host(input.host)
    || Number(existing.port || 0) !== Number(input.port)
    || String(existing.username || '') !== String(input.username || '');
}

/** GET /api/settings/email: active settings (no password), where they come from, status, presets, DNS records. */
router.get('/settings/email', expressAuthenticate, adminOnly, async (_req: Request, res: Response) => {
  try {
    const row = await loadDefaultRow();
    const cfg = await resolveEmailConfig();
    return res.json({
      configured: !!cfg,
      source: cfg?.source || 'none',
      editable: !envOverrides(),
      envMode: envMode(),
      envVars: envVarsSet(),
      config: publicEmailConfig(cfg),
      status: await statusFor(row),
      presets: EMAIL_PRESETS,
      dnsRecords: emailDnsRows(cfg),
    });
  } catch {
    return res.status(500).json({ error: 'Could not load the e-mail settings' });
  }
});

/**
 * PUT /api/settings/email: save the settings. A blank password keeps the stored one, unless the
 * host, port or username changed: then it is a 400 smtp_password_required.
 */
router.put('/settings/email', expressAuthenticate, adminOnly, requireHumanJwt, requireRecentMfa(), async (req: Request, res: Response) => {
  const authReq = req as AuthenticatedRequest;
  if (envOverrides()) {
    return res.status(409).json({ error: 'E-mail is set by environment variables (SMTP_*). Change them there, or set SMTP_CONFIG_MODE=seed.' });
  }
  let input;
  try {
    input = parseEmailSettingsInput(req.body);
  } catch (err: any) {
    return res.status(400).json({ error: err instanceof EmailConfigError ? err.message : 'Invalid e-mail settings' });
  }
  try {
    const repo = (await getDb()).getRepository(SmtpConfig);
    const existing = await loadDefaultRow();
    const passwordChanged = input.password !== undefined;
    // The stored password belongs to one server and account. Keeping it while the host, port or
    // username changes would send it to a different server, so it must be typed again then.
    const storedSecret = existing?.password ?? existing?.apiKey ?? null;
    if (existing && storedSecret && !passwordChanged && serverChanged(existing, input)) {
      return res.status(400).json({
        error: 'Enter the password again: the server, port or username changed.',
        code: 'smtp_password_required',
      });
    }
    const row = repo.create({
      ...(existing || {}),
      name: existing?.name || 'Email',
      provider: SmtpProvider.CUSTOM,
      host: input.host,
      port: input.port,
      tlsMode: input.tlsMode,
      secure: input.tlsMode === 'tls',
      username: input.username,
      // Older SendGrid/Mailgun rows kept the credential in apiKey: it becomes the SMTP password.
      password: input.password === undefined ? existing?.password ?? existing?.apiKey ?? null : input.password,
      apiKey: null,
      fromEmail: input.fromEmail,
      fromName: input.fromName,
      replyTo: input.replyTo,
      isDefault: true,
    });
    const saved = await repo.save(row);
    // One default row: the sender reads the marked row, so any other row still marked would
    // compete with the settings just saved.
    await repo.update({ isDefault: true, id: Not(saved.id) }, { isDefault: false });
    await logAudit({
      userId: authReq.user?.id,
      action: existing ? 'settings.email.updated' : 'settings.email.created',
      targetType: 'SmtpConfig',
      targetId: saved.id,
      // Never the password: only whether it changed.
      metadata: {
        host: input.host, port: input.port, tlsMode: input.tlsMode, fromEmail: input.fromEmail,
        username: input.username ? 'set' : 'none', passwordChanged,
      },
      ip: req.ip,
    });
    const cfg = fromRow(saved);
    return res.json({ config: publicEmailConfig(cfg), dnsRecords: emailDnsRows(cfg) });
  } catch {
    return res.status(500).json({ error: 'Could not save the e-mail settings' });
  }
});

/** DELETE /api/settings/email: turn e-mail off (removes the default server). */
router.delete('/settings/email', expressAuthenticate, adminOnly, requireHumanJwt, requireRecentMfa(), async (req: Request, res: Response) => {
  const authReq = req as AuthenticatedRequest;
  try {
    const repo = (await getDb()).getRepository(SmtpConfig);
    const existing = await loadDefaultRow();
    if (!existing) return res.json({ removed: false });
    await repo.delete({ id: existing.id });
    await logAudit({ userId: authReq.user?.id, action: 'settings.email.removed', targetType: 'SmtpConfig', targetId: existing.id, ip: req.ip });
    return res.json({ removed: true });
  } catch {
    return res.status(500).json({ error: 'Could not remove the e-mail settings' });
  }
});

/** POST /api/settings/email/test: send a test e-mail to the signed-in admin's own address. */
router.post('/settings/email/test', expressAuthenticate, adminOnly, requireHumanJwt, async (req: Request, res: Response) => {
  const authReq = req as AuthenticatedRequest;
  const to = authReq.user?.email;
  if (!to) return res.status(400).json({ error: 'Your account has no e-mail address' });
  const cfg = await resolveEmailConfig().catch(() => null);
  if (!cfg) return res.status(400).json({ ok: false, error: 'Set up e-mail first' });
  const result = await deliverMail({ ...testEmail({ to, portalUrl: portalUrl() }), to: [to], kind: 'test' }, cfg);
  await logAudit({
    userId: authReq.user?.id, action: 'settings.email.test', targetType: 'SmtpConfig', targetId: cfg.id,
    metadata: { ok: result.ok, attempts: result.attempts }, ip: req.ip,
  });
  return res.json({ ok: result.ok, to, attempts: result.attempts, error: result.error || null });
});

// ---------------------------------------------------------------------------
// Notification preferences (own account)
// ---------------------------------------------------------------------------

router.get('/users/me/notification-prefs', expressAuthenticate, requireHumanJwt, async (req: Request, res: Response) => {
  try {
    const prefs = await getPrefs((req as AuthenticatedRequest).user!.id);
    const cfg = await resolveEmailConfig().catch(() => null);
    return res.json({ prefs, types: NOTIFICATION_TYPES, emailConfigured: !!cfg });
  } catch {
    return res.status(500).json({ error: 'Could not load notification settings' });
  }
});

router.put('/users/me/notification-prefs', expressAuthenticate, requireHumanJwt, async (req: Request, res: Response) => {
  let patch;
  try {
    patch = parsePrefsInput(req.body);
  } catch (err: any) {
    return res.status(400).json({ error: err instanceof PrefsInputError ? err.message : 'Invalid preferences' });
  }
  try {
    const prefs = await setPrefs((req as AuthenticatedRequest).user!.id, patch);
    return res.json({ prefs });
  } catch {
    return res.status(500).json({ error: 'Could not save notification settings' });
  }
});

export default router;
