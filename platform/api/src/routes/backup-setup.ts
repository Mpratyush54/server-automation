/**
 * Backups from the portal (#6): destination, encryption key, nightly schedule, "Back up now" and
 * "Run restore test". Every change runs `platformctl` on the host through a host-operation Job
 * (lib/host-ops.ts), so the portal and the command line share one implementation.
 *
 * Reads: DevOps role. Changes: admin role, a human session, a recent second factor (step-up) and
 * an audit log entry. Bucket keys and restore-test identities only pass through the short-lived
 * input Secret; neither is stored by the API, returned, logged or audited.
 */
import { Router, Response } from 'express';
import * as k8s from '@kubernetes/client-node';
import {
  AuthenticatedRequest, expressAuthenticate, expressRequireRole, logAudit, requireHumanJwt, requireRecentMfa,
} from '../middleware/auth';
import { UserRole } from '../entities/User';
import { loadKubeConfig } from '../lib/kube-config';
import { parseBackupStorage } from '../lib/backup-status';
import { generateAgeKeyPair } from '../lib/age-identity';
import {
  HostOpBusyError, HostOpInvalidError, HostOpKind, HostOpRequest, activeHostOp, listHostOps, readHostOp, startHostOp,
} from '../lib/host-ops';

const router = Router();

export const BACKUP_OP_KINDS: HostOpKind[] = ['backup', 'restore-test', 'backup-target', 'backup-key', 'backup-schedule'];

const ENDPOINT_RE = /^https?:\/\/[A-Za-z0-9.:/_-]{1,255}$/;
const BUCKET_RE = /^[a-z0-9][a-z0-9.-]{1,62}$/;
const REGION_RE = /^[A-Za-z0-9-]{1,32}$/;
const PREFIX_RE = /^[A-Za-z0-9._/-]{1,200}$/;
const TIME_RE = /^([01][0-9]|2[0-3]):[0-5][0-9]$/;
const BACKUP_ID_RE = /^[0-9A-Za-z.-]{1,64}$/;
const IDENTITY_RE = /^AGE-SECRET-KEY-1[0-9A-Z]{58}$/;

export interface BackupSettings {
  recipient: string;
  retention: { daily: number; weekly: number; monthly: number };
  components: string[];
  target: string;
  scheduleAt: string;
}

/** Parse platform/platform-backup-settings (written by platformctl; no secrets). */
export function parseBackupSettings(raw: string | undefined | null): BackupSettings | null {
  if (!raw) return null;
  try {
    const s = JSON.parse(raw);
    const n = (v: any) => (Number.isInteger(v) && v >= 0 && v < 10000 ? v : 0);
    const recipient = typeof s.recipient === 'string' && /^age1[0-9a-z]{50,70}$/.test(s.recipient) ? s.recipient : '';
    if (!recipient) return null;
    return {
      recipient,
      retention: { daily: n(s.retention?.daily), weekly: n(s.retention?.weekly), monthly: n(s.retention?.monthly) },
      components: Array.isArray(s.components) ? s.components.filter((c: any) => typeof c === 'string' && /^[a-z0-9]{1,20}$/.test(c)) : [],
      target: typeof s.target === 'string' && /^(external|s3|file:\/\/[A-Za-z0-9._/-]{1,200})$/.test(s.target) ? s.target : '',
      scheduleAt: typeof s.scheduleAt === 'string' && TIME_RE.test(s.scheduleAt) ? s.scheduleAt : '',
    };
  } catch {
    return null;
  }
}

export type ConfigMapReader = (name: string) => Promise<Record<string, string> | null>;

const clusterConfigMap: ConfigMapReader = async (name) => {
  const kc = new k8s.KubeConfig();
  loadKubeConfig(kc);
  try {
    const cm: any = await kc.makeApiClient(k8s.CoreV1Api).readNamespacedConfigMap({ namespace: 'platform', name });
    return (cm?.body ?? cm)?.data ?? null;
  } catch (err: any) {
    if ((err?.code || err?.statusCode || err?.response?.statusCode) === 404) return null;
    throw err;
  }
};

let readConfigMap: ConfigMapReader = clusterConfigMap;
export function setConfigMapReaderForTests(r: ConfigMapReader | null): void { readConfigMap = r || clusterConfigMap; }

/** Retention from a request body: daily 1-3650, weekly/monthly 0-520. */
export function parseRetention(v: any): { daily: number; weekly: number; monthly: number } | null | 'invalid' {
  if (v === undefined || v === null) return null;
  const ok = (x: any, min: number, max: number) => Number.isInteger(x) && x >= min && x <= max;
  if (!ok(v.daily, 1, 3650) || !ok(v.weekly, 0, 520) || !ok(v.monthly, 0, 520)) return 'invalid';
  return { daily: v.daily, weekly: v.weekly, monthly: v.monthly };
}

const retentionArgs = (r: { daily: number; weekly: number; monthly: number }) =>
  [`--keep-daily=${r.daily}`, `--keep-weekly=${r.weekly}`, `--keep-monthly=${r.monthly}`];

/** The AGE-SECRET-KEY line of a pasted identity file (comments allowed), or null. */
export function extractIdentity(v: unknown): string | null {
  if (typeof v !== 'string' || v.length > 4096) return null;
  const lines = v.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
  return lines.length === 1 && IDENTITY_RE.test(lines[0]) ? lines[0] : null;
}

const actor = (req: AuthenticatedRequest) => req.user?.email || req.user?.id || 'unknown';

async function start(req: AuthenticatedRequest, res: Response, op: HostOpRequest, audit: { action: string; metadata?: any }, extra: Record<string, unknown> = {}) {
  try {
    const status = await startHostOp(op);
    await logAudit({ userId: req.user?.id, action: audit.action, targetType: 'host-operation', targetId: status.name, metadata: audit.metadata, ip: req.ip });
    res.setHeader('Cache-Control', 'no-store');
    return res.status(202).json({ ...extra, operation: status });
  } catch (err: any) {
    if (err instanceof HostOpBusyError) return res.status(409).json({ error: err.message, code: 'HOST_OPERATION_RUNNING', active: err.active });
    if (err instanceof HostOpInvalidError) return res.status(400).json({ error: err.message });
    return res.status(503).json({ error: 'The server task could not be started. Check that the API can reach the cluster.' });
  }
}

const read = [expressAuthenticate, expressRequireRole([UserRole.DEVOPS])];
// expressRequireRole([]) admits admins only.
const change = [expressAuthenticate, expressRequireRole([]), requireHumanJwt, requireRecentMfa()];

router.get('/settings/backups/setup', ...read, async (_req, res) => {
  try {
    const [settingsCm, targetCm, active, history] = await Promise.all([
      readConfigMap('platform-backup-settings'),
      readConfigMap('platform-backup-target'),
      activeHostOp(),
      listHostOps(BACKUP_OP_KINDS),
    ]);
    return res.json({
      settings: parseBackupSettings(settingsCm?.['settings.json']),
      storage: parseBackupStorage(targetCm),
      active: active && BACKUP_OP_KINDS.includes(active.kind) ? active : active ? { ...active, other: true } : null,
      history: history.slice(0, 30),
    });
  } catch {
    return res.status(503).json({ error: 'Backup settings unavailable' });
  }
});

router.get('/settings/backups/operations/:name', ...read, async (req, res) => {
  try {
    const op = await readHostOp(String(req.params.name));
    if (!op || !BACKUP_OP_KINDS.includes(op.kind)) return res.status(404).json({ error: 'Not found' });
    res.setHeader('Cache-Control', 'no-store');
    return res.json(op);
  } catch {
    return res.status(503).json({ error: 'Task status unavailable' });
  }
});

router.put('/settings/backups/destination', ...change, async (req: AuthenticatedRequest, res) => {
  const b = req.body || {};
  const endpoint = String(b.endpoint || '').trim().replace(/\/+$/, '');
  const bucket = String(b.bucket || '').trim();
  const region = String(b.region || '').trim();
  const prefix = String(b.prefix || '').trim().replace(/^\/+|\/+$/g, '');
  const accessKey = typeof b.accessKey === 'string' ? b.accessKey.trim() : '';
  const secretKey = typeof b.secretKey === 'string' ? b.secretKey.trim() : '';
  if (!BUCKET_RE.test(bucket)) return res.status(400).json({ error: 'Enter a valid bucket name' });
  if (endpoint && !ENDPOINT_RE.test(endpoint)) return res.status(400).json({ error: 'Enter the endpoint as a URL, for example https://s3.example.com' });
  if (region && !REGION_RE.test(region)) return res.status(400).json({ error: 'Enter a valid region' });
  if (prefix && (!PREFIX_RE.test(prefix) || prefix.includes('..'))) return res.status(400).json({ error: 'Enter a valid folder' });
  const keyOk = (v: string) => v.length >= 3 && v.length <= 256 && !/[\r\n]/.test(v);
  if (!keyOk(accessKey) || !keyOk(secretKey)) return res.status(400).json({ error: 'Enter the access key and secret' });
  const args = ['backup', 'target', 'set', `--bucket=${bucket}`];
  if (endpoint) args.push(`--endpoint=${endpoint}`);
  if (region) args.push(`--region=${region}`);
  if (prefix) args.push(`--prefix=${prefix}`);
  let endpointHost = '';
  try { endpointHost = endpoint ? new URL(endpoint).host : 'aws'; } catch { endpointHost = ''; }
  return start(req, res, {
    kind: 'backup-target', args, requestedBy: actor(req), summary: `Set backup destination ${bucket}`,
    input: { BACKUP_S3_ACCESS_KEY: accessKey, BACKUP_S3_SECRET_KEY: secretKey }, deadlineSeconds: 3600,
  }, { action: 'backup.destination.update', metadata: { endpointHost, bucket, region, prefix } });
});

router.post('/settings/backups/key', ...change, async (req: AuthenticatedRequest, res) => {
  const retention = parseRetention(req.body?.retention);
  if (retention === 'invalid') return res.status(400).json({ error: 'Keep at least 1 daily backup' });
  const replace = req.body?.replace === true;
  let current: BackupSettings | null = null;
  try { current = parseBackupSettings((await readConfigMap('platform-backup-settings'))?.['settings.json']); }
  catch { return res.status(503).json({ error: 'Backup settings unavailable' }); }
  if (current && !replace) {
    return res.status(409).json({ error: 'A backup key is already set up. Replace it to make a new one.', code: 'BACKUP_KEY_EXISTS' });
  }
  const pair = generateAgeKeyPair();
  const keep = retention || current?.retention || { daily: 7, weekly: 4, monthly: 12 };
  const args = ['backup', 'init', `--recipient=${pair.recipient}`, ...retentionArgs({ ...keep, daily: Math.max(1, keep.daily) })];
  if (replace) args.push('--replace');
  // The identity goes to this response only: not to the Job, the audit log or any store.
  return start(req, res, {
    kind: 'backup-key', args, requestedBy: actor(req), summary: replace ? 'Replace backup key' : 'Create backup key', deadlineSeconds: 900,
  }, { action: replace ? 'backup.key.replace' : 'backup.key.create', metadata: { recipient: pair.recipient } },
  { identity: pair.identity, recipient: pair.recipient });
});

router.put('/settings/backups/schedule', ...change, async (req: AuthenticatedRequest, res) => {
  const b = req.body || {};
  if (b.enabled === false) {
    return start(req, res, { kind: 'backup-schedule', args: ['backup', 'schedule', '--off'], requestedBy: actor(req), summary: 'Turn off nightly backups', deadlineSeconds: 900 },
      { action: 'backup.schedule.disable' });
  }
  const time = String(b.time || '').trim();
  if (!TIME_RE.test(time)) return res.status(400).json({ error: 'Enter the time as HH:MM (UTC)' });
  const retention = parseRetention(b.retention);
  if (retention === 'invalid') return res.status(400).json({ error: 'Keep at least 1 daily backup' });
  const args = ['backup', 'schedule', `--at=${time}`, ...(retention ? retentionArgs(retention) : [])];
  return start(req, res, { kind: 'backup-schedule', args, requestedBy: actor(req), summary: `Nightly backup at ${time} UTC`, deadlineSeconds: 900 },
    { action: 'backup.schedule.update', metadata: { time, retention } });
});

router.post('/settings/backups/run', ...change, async (req: AuthenticatedRequest, res) => {
  return start(req, res, { kind: 'backup', args: ['backup', '--all'], requestedBy: actor(req), summary: 'Back up now', lowPriority: true, deadlineSeconds: 4 * 3600 },
    { action: 'backup.run' });
});

router.post('/settings/backups/restore-test', ...change, async (req: AuthenticatedRequest, res) => {
  const identity = extractIdentity(req.body?.identity);
  if (!identity) return res.status(400).json({ error: 'Paste the backup key (it starts with AGE-SECRET-KEY-)' });
  const backupId = req.body?.backupId ? String(req.body.backupId).trim() : '';
  if (backupId && !BACKUP_ID_RE.test(backupId)) return res.status(400).json({ error: 'Enter a valid backup ID' });
  const args = ['backup', 'restore-test', '--identity-from-env', ...(backupId ? [`--from=${backupId}`] : [])];
  return start(req, res, {
    kind: 'restore-test', args, requestedBy: actor(req), summary: backupId ? `Restore test of ${backupId}` : 'Restore test of the latest backup',
    input: { PLATFORMCTL_AGE_IDENTITY: identity }, lowPriority: true, deadlineSeconds: 4 * 3600,
  }, { action: 'backup.restore_test', metadata: { backupId: backupId || 'latest' } });
});

export default router;
