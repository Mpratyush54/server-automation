/**
 * Platform-level Prometheus alerts: backups, restore tests, Postgres WAL archiving, Longhorn,
 * telemetry disks. Their rules (platformctl) carry no `project` label, so the per-project
 * routing never sees them. Alertmanager sends them to the same webhook as project alerts
 * (platformctl alertmanager-routing-values.yaml); this module turns each one into an in-app
 * notification and an e-mail for the active admin and devops users.
 *
 * Dedupe: one notification per alert fingerprint, status and start time, so Alertmanager's
 * repeats and HA peers do not notify twice. The check runs under a platform lock (Redis or
 * Postgres), so replicas agree. A resolve is only sent for an alert we notified as firing.
 */
import crypto from 'crypto';
import { In } from 'typeorm';
import { getDb } from '../config/database';
import { Notification } from '../entities/Notification';
import { User, UserRole } from '../entities/User';
import { alertEmail } from './email-templates';
import { portalUrl } from './email-config';
import { sendMail } from './mail';
import { acquireLock, platformLockKey } from './locks';

export const PLATFORM_ALERT_KIND = 'platform_alert';

/**
 * Alert names of the platform rules platformctl installs. Keep in sync with the Alertmanager
 * route in platformctl/internal/manifests/data/alertmanager-routing-values.yaml.
 */
export const PLATFORM_ALERT_NAME = /^(?:Platform|Longhorn|PostgresHA|Telemetry)[A-Za-z0-9_]+$/;

// Same shape check as the project path in routes/alerting.ts.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface AlertmanagerAlert {
  status?: string;
  labels?: Record<string, string>;
  annotations?: Record<string, string>;
  startsAt?: string;
  endsAt?: string;
  fingerprint?: string;
}

/**
 * True for an alert of a platform rule: no project label (or not a project UUID), not one of
 * the API's generated monitor/SLO rules, and either `platform="true"` or a known name.
 */
export function isPlatformAlert(a: AlertmanagerAlert | null | undefined): boolean {
  const labels = a?.labels || {};
  if (UUID.test(String(labels.project || ''))) return false;
  if (labels.platform_source) return false;
  if (String(labels.platform || '') === 'true') return true;
  return PLATFORM_ALERT_NAME.test(String(labels.alertname || ''));
}

/** Alertmanager's fingerprint when it looks like one, else a hash of the sorted labels. */
export function alertFingerprint(a: AlertmanagerAlert): string {
  const fp = String(a.fingerprint || '');
  if (/^[a-f0-9]{8,64}$/i.test(fp)) return fp.toLowerCase();
  const labels = a.labels || {};
  const flat = Object.keys(labels).sort().map((k) => `${k}=${labels[k]}`).join('\n');
  return crypto.createHash('sha256').update(flat).digest('hex').slice(0, 32);
}

export interface PlatformAlertView {
  fingerprint: string;
  status: 'firing' | 'resolved';
  startsAt: string;
  alertname: string;
  severity: 'info' | 'warning' | 'critical';
  title: string;
  description: string | null;
  namespace: string | null;
  dedupeKey: string;
}

export function viewOf(a: AlertmanagerAlert): PlatformAlertView {
  const labels = a.labels || {};
  const ann = a.annotations || {};
  const fingerprint = alertFingerprint(a);
  const status = a.status === 'resolved' ? 'resolved' : 'firing';
  const startsAt = String(a.startsAt || '').slice(0, 40);
  const severity = (['info', 'warning', 'critical'] as const).find((s) => s === labels.severity) || 'warning';
  const alertname = String(labels.alertname || 'PlatformAlert').slice(0, 100);
  return {
    fingerprint,
    status,
    startsAt,
    alertname,
    severity,
    title: String(ann.summary || alertname).slice(0, 150),
    description: ann.description ? String(ann.description).slice(0, 2000) : null,
    namespace: labels.namespace ? String(labels.namespace).slice(0, 100) : null,
    dedupeKey: `${fingerprint}:${startsAt}:${status}`,
  };
}

export interface Recipient { id: string; email: string | null }

/** Storage and delivery, replaceable in tests. */
export interface PlatformAlertDeps {
  /** True when a notification with this dedupe key exists. */
  sent(dedupeKey: string): Promise<boolean>;
  recipients(): Promise<Recipient[]>;
  notify(userIds: string[], n: { title: string; body: string | null; link: string; metadata: Record<string, unknown> }): Promise<void>;
  email(to: string[], content: { subject: string; text: string; html: string }): Promise<void>;
  /** Run fn while holding a cross-replica lock; resolves null when another replica holds it. */
  locked<T>(key: string, fn: () => Promise<T>): Promise<T | null>;
}

const defaultDeps: PlatformAlertDeps = {
  async sent(dedupeKey) {
    const ds = await getDb();
    const count = await ds.getRepository(Notification).createQueryBuilder('n')
      .where('n.kind = :kind', { kind: PLATFORM_ALERT_KIND })
      .andWhere(`n.metadata ->> 'dedupeKey' = :key`, { key: dedupeKey })
      .getCount();
    return count > 0;
  },
  async recipients() {
    const ds = await getDb();
    const users = await ds.getRepository(User).find({ where: { role: In([UserRole.ADMIN, UserRole.DEVOPS]), isActive: true } });
    return users.map((u) => ({ id: u.id, email: u.email || null }));
  },
  async notify(userIds, n) {
    if (!userIds.length) return;
    const ds = await getDb();
    const repo = ds.getRepository(Notification);
    await repo.save(userIds.map((userId) => repo.create({
      userId, title: n.title, body: n.body, kind: PLATFORM_ALERT_KIND, link: n.link, metadata: n.metadata, readAt: null,
    })));
  },
  async email(to, content) {
    // Queued; never throws (lib/mail.ts).
    void sendMail({ ...content, to, kind: 'platform_alert' });
  },
  async locked(key, fn) {
    const lock = await acquireLock(platformLockKey(key), { holder: 'platform-alert', ttlMs: 30_000, renew: false });
    if (!lock) return null;
    try {
      return await fn();
    } finally {
      await lock.release();
    }
  },
};

let deps: PlatformAlertDeps = defaultDeps;
export function setPlatformAlertDepsForTests(patch: Partial<PlatformAlertDeps> | null): void {
  deps = patch ? { ...defaultDeps, ...patch } : defaultDeps;
}

export type PlatformAlertResult = 'notified' | 'duplicate' | 'busy' | 'skipped';

const SEVERITY_WORD: Record<PlatformAlertView['severity'], string> = { info: 'Info', warning: 'Warning', critical: 'Critical' };

/** Notify admins and devops of one platform alert (firing or resolved). Never throws. */
export async function handlePlatformAlert(a: AlertmanagerAlert): Promise<PlatformAlertResult> {
  const v = viewOf(a);
  try {
    const out = await deps.locked(`platform-alert:${v.fingerprint}`, async (): Promise<PlatformAlertResult> => {
      if (await deps.sent(v.dedupeKey)) return 'duplicate';
      // A resolve without a firing notice (e.g. it fired before this release) stays quiet.
      if (v.status === 'resolved' && !(await deps.sent(`${v.fingerprint}:${v.startsAt}:firing`))) return 'skipped';
      const users = await deps.recipients();
      const title = v.status === 'resolved' ? `Resolved: ${v.title}` : `${SEVERITY_WORD[v.severity]}: ${v.title}`;
      const body = v.status === 'resolved' ? 'This platform alert is no longer firing.' : (v.description || 'A platform alert is firing.');
      await deps.notify(users.map((u) => u.id), {
        title: title.slice(0, 200),
        body,
        link: '/bootstrap',
        metadata: {
          dedupeKey: v.dedupeKey, fingerprint: v.fingerprint, status: v.status, startsAt: v.startsAt,
          alertname: v.alertname, severity: v.severity, namespace: v.namespace,
        },
      });
      const to = users.map((u) => u.email).filter((e): e is string => !!e);
      if (to.length) {
        const base = portalUrl();
        await deps.email(to, alertEmail({
          headline: `Cairn platform alert: ${title}`,
          body,
          facts: [
            { name: 'Alert', value: v.alertname },
            { name: 'Severity', value: SEVERITY_WORD[v.severity] },
            { name: 'Namespace', value: v.namespace || '' },
            { name: 'Started', value: v.startsAt },
          ],
          url: base ? `${base}/bootstrap` : null,
        }));
      }
      return 'notified';
    });
    return out ?? 'busy';
  } catch (err: any) {
    console.warn(`[alerting] platform alert ${v.alertname} not delivered: ${String(err?.message || err).slice(0, 200)}`);
    return 'skipped';
  }
}
