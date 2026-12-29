/**
 * Platform alerts (no project label): who counts as one, dedupe by fingerprint across
 * repeats, resolve handling, recipients and the cross-replica lock.
 */
jest.mock('../../../src/config/database', () => ({ getDb: jest.fn(async () => { throw new Error('no database in unit tests'); }) }));

import {
  alertFingerprint, handlePlatformAlert, isPlatformAlert, setPlatformAlertDepsForTests, viewOf, PLATFORM_ALERT_NAME,
} from '../../../src/lib/platform-alerts';

const PID = '11111111-1111-4111-8111-111111111111';

function alert(status: 'firing' | 'resolved', extra: Record<string, string> = {}) {
  return {
    status,
    labels: { alertname: 'PlatformBackupFailed', severity: 'critical', platform: 'true', namespace: 'monitoring', ...extra },
    annotations: { summary: 'Platform off-site backup failed' },
    startsAt: '2026-12-01T00:00:00Z',
    fingerprint: 'a1b2c3d4e5f60718',
  };
}

let sentKeys: Set<string>;
let notified: { ids: string[]; title: string; body: string | null; metadata: any }[];
let emails: { to: string[]; subject: string; text: string }[];
let lockFree: boolean;

beforeEach(() => {
  sentKeys = new Set();
  notified = [];
  emails = [];
  lockFree = true;
  setPlatformAlertDepsForTests({
    sent: async (key) => sentKeys.has(key),
    recipients: async () => [{ id: 'admin-1', email: 'admin@example.com' }, { id: 'ops-1', email: null }],
    notify: async (ids, n) => {
      notified.push({ ids, title: n.title, body: n.body, metadata: n.metadata });
      sentKeys.add(String(n.metadata.dedupeKey));
    },
    email: async (to, c) => { emails.push({ to, subject: c.subject, text: c.text }); },
    locked: async (_key, fn) => (lockFree ? fn() : null),
  });
});

afterAll(() => setPlatformAlertDepsForTests(null));

describe('isPlatformAlert', () => {
  it('accepts platform rules and rejects project and unknown alerts', () => {
    expect(isPlatformAlert(alert('firing'))).toBe(true);
    // Rules installed before the platform label existed match by name.
    expect(isPlatformAlert({ labels: { alertname: 'LonghornVolumeFaulted' } })).toBe(true);
    expect(isPlatformAlert({ labels: { alertname: 'TelemetryDiskAlmostFull' } })).toBe(true);
    expect(isPlatformAlert({ labels: { alertname: 'PlatformPostgresWALArchivingFailing' } })).toBe(true);
    // Project alerts take the project path, generated rules never count as platform alerts.
    expect(isPlatformAlert(alert('firing', { project: PID }))).toBe(false);
    expect(isPlatformAlert({ labels: { alertname: 'PlatformSLO_ab12_page', platform_source: 'slo' } })).toBe(false);
    // Chart default rules without the label are not ours.
    expect(isPlatformAlert({ labels: { alertname: 'KubePodCrashLooping', namespace: 'x' } })).toBe(false);
    expect(isPlatformAlert({ labels: { alertname: 'Watchdog' } })).toBe(false);
    expect(isPlatformAlert(null)).toBe(false);
  });

  it('name pattern covers the platformctl rule families', () => {
    for (const n of ['PlatformBackupStale', 'PlatformRestoreTestFailed', 'LonghornNodeNotReady', 'PostgresHANoPrimary', 'TelemetryNodeDiskAlmostFull']) {
      expect(PLATFORM_ALERT_NAME.test(n)).toBe(true);
    }
    expect(PLATFORM_ALERT_NAME.test('Platform')).toBe(false);
  });
});

describe('alertFingerprint', () => {
  it("uses Alertmanager's fingerprint, else a stable hash of the labels", () => {
    expect(alertFingerprint(alert('firing'))).toBe('a1b2c3d4e5f60718');
    const a = alertFingerprint({ labels: { b: '2', a: '1' }, fingerprint: 'not hex!' });
    expect(a).toMatch(/^[a-f0-9]{32}$/);
    expect(alertFingerprint({ labels: { a: '1', b: '2' } })).toBe(a);
    expect(alertFingerprint({ labels: { a: '1', b: '3' } })).not.toBe(a);
  });

  it('dedupe key changes with the status and the start time', () => {
    const f = viewOf(alert('firing'));
    expect(f.dedupeKey).toBe('a1b2c3d4e5f60718:2026-12-01T00:00:00Z:firing');
    expect(viewOf(alert('resolved')).dedupeKey).not.toBe(f.dedupeKey);
    expect(viewOf({ ...alert('firing'), startsAt: '2026-12-02T00:00:00Z' }).dedupeKey).not.toBe(f.dedupeKey);
  });
});

describe('handlePlatformAlert', () => {
  it('notifies admins and devops once per firing, and e-mails those with an address', async () => {
    expect(await handlePlatformAlert(alert('firing'))).toBe('notified');
    expect(notified).toHaveLength(1);
    expect(notified[0]).toMatchObject({ ids: ['admin-1', 'ops-1'], title: 'Critical: Platform off-site backup failed' });
    expect(notified[0].metadata).toMatchObject({ fingerprint: 'a1b2c3d4e5f60718', status: 'firing', alertname: 'PlatformBackupFailed', severity: 'critical' });
    expect(emails).toHaveLength(1);
    expect(emails[0].to).toEqual(['admin@example.com']);
    expect(emails[0].subject).toContain('Platform off-site backup failed');
    expect(emails[0].text).toContain('PlatformBackupFailed');

    // Alertmanager repeats (repeat_interval) and HA peers send the same alert again.
    expect(await handlePlatformAlert(alert('firing'))).toBe('duplicate');
    expect(notified).toHaveLength(1);
    expect(emails).toHaveLength(1);
  });

  it('sends one resolve notice after a firing one', async () => {
    await handlePlatformAlert(alert('firing'));
    expect(await handlePlatformAlert(alert('resolved'))).toBe('notified');
    expect(notified[1].title).toBe('Resolved: Platform off-site backup failed');
    expect(notified[1].body).toBe('This platform alert is no longer firing.');
    expect(emails).toHaveLength(2);
    expect(await handlePlatformAlert(alert('resolved'))).toBe('duplicate');
    expect(notified).toHaveLength(2);
  });

  it('stays quiet on a resolve it never announced as firing', async () => {
    expect(await handlePlatformAlert(alert('resolved'))).toBe('skipped');
    expect(notified).toHaveLength(0);
    expect(emails).toHaveLength(0);
  });

  it('leaves the alert to the replica that holds the lock', async () => {
    lockFree = false;
    expect(await handlePlatformAlert(alert('firing'))).toBe('busy');
    expect(notified).toHaveLength(0);
  });

  it('never throws when delivery fails', async () => {
    setPlatformAlertDepsForTests({
      sent: async () => false,
      recipients: async () => { throw new Error('db down'); },
      locked: async (_k, fn) => fn(),
    });
    expect(await handlePlatformAlert(alert('firing'))).toBe('skipped');
  });
});
