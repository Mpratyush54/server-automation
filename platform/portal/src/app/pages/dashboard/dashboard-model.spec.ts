import { applyLiveHealth, backupStaleText, buildActivity, buildApps, buildAttention, buildChecklist, failedEnvironments, healthKey, restoreTestAgeDays, timeAgo } from './dashboard-model';

describe('dashboard model', () => {
  const at = (min: number) => new Date(Date.now() - min * 60000).toISOString();
  const project = (over: any = {}) => ({
    id: 'p1', name: 'shop', domain: 'shop.example.com', status: 'active',
    environments: [{ id: 'e1', name: 'production' }, { id: 'e2', name: 'staging', domain: 'staging.shop.example.com' }],
    deployments: [] as any[], ...over,
  });

  it('marks an app as needing attention when its latest deployment in any environment failed', () => {
    const apps = buildApps([project({ deployments: [
      { status: 'deployed', environmentId: 'e1', createdAt: at(60) },
      { status: 'failed', environmentId: 'e1', createdAt: at(5) },
      { status: 'deployed', environmentId: 'e2', createdAt: at(10) },
    ] })]);
    expect(apps[0].status).toBe('Needs attention');
    expect(apps[0].envs.map((e) => e.label)).toEqual(['Failed', 'Live']);
    expect(apps[0].url).toBe('https://shop.example.com');
  });

  it('clears a failed-deploy warning once the environment is healthy now', () => {
    const apps = buildApps([project({ deployments: [
      { status: 'failed', environmentId: 'e1', createdAt: at(30) },
      { status: 'deployed', environmentId: 'e2', createdAt: at(10) },
    ] })]);
    expect(failedEnvironments(apps)).toEqual([{ projectId: 'p1', env: 'production' }]);
    const warn = (rows: typeof apps) => buildAttention({ apps: rows, incidents: [], backups: null, k8sConnected: true, nodes: [], update: null });
    expect(warn(apps).map((i) => i.text)).toEqual(['shop: the last production deployment failed.']);

    // Still broken (Degraded / OutOfSync / Argo CD unreachable): the warning stays.
    for (const h of [{ connected: true, healthStatus: 'Degraded', syncStatus: 'Synced' }, { connected: true, healthStatus: 'Healthy', syncStatus: 'OutOfSync' },
      { connected: false, healthStatus: 'Healthy', syncStatus: 'Synced' }, null]) {
      const rows = applyLiveHealth(apps, { [healthKey('p1', 'production')]: h });
      expect(rows[0].tone).withContext(JSON.stringify(h)).toBe('down');
      expect(warn(rows).length).toBe(1);
    }

    // Healthy and Synced now: no attention item, the app reads as recovered.
    const healed = applyLiveHealth(apps, { [healthKey('p1', 'production')]: { connected: true, healthStatus: 'Healthy', syncStatus: 'Synced' } });
    expect(healed[0].tone).toBe('ok');
    expect(healed[0].status).toBe('The last deploy failed, but the app is healthy now');
    expect(healed[0].envs.find((e) => e.name === 'production')).toEqual(jasmine.objectContaining({ tone: 'ok', label: 'Healthy now', recovered: true }));
    expect(warn(healed)).toEqual([]);
  });

  it('keeps the warning for other failed environments and for a failed project', () => {
    const both = buildApps([project({ deployments: [
      { status: 'failed', environmentId: 'e1', createdAt: at(30) },
      { status: 'failed', environmentId: 'e2', createdAt: at(20) },
    ] })]);
    const one = applyLiveHealth(both, { [healthKey('p1', 'production')]: { healthStatus: 'Healthy', syncStatus: 'Synced' } });
    expect(one[0].tone).toBe('down');
    expect(buildAttention({ apps: one, incidents: [], backups: null, k8sConnected: true, nodes: [], update: null })[0].text)
      .toBe('shop: the last staging deployment failed.');
    const degraded = buildApps([project({ status: 'degraded', deployments: [{ status: 'failed', environmentId: 'e1', createdAt: at(30) }] })]);
    expect(applyLiveHealth(degraded, { [healthKey('p1', 'production')]: { healthStatus: 'Healthy', syncStatus: 'Synced' } })[0].tone).toBe('down');
  });

  it('a later successful Argo CD auto-sync replaces the failed deploy as the latest', () => {
    const apps = buildApps([project({ deployments: [
      { status: 'failed', environmentId: 'e1', createdAt: at(30) },
      { status: 'deployed', environmentId: 'e1', createdAt: at(10), deployedAt: at(9), metadata: { source: 'argocd-sync' } },
    ] })]);
    expect(apps[0].tone).toBe('ok');
    expect(failedEnvironments(apps)).toEqual([]);
  });

  it('orders apps with problems first', () => {
    const apps = buildApps([
      project({ id: 'a', name: 'alpha', deployments: [{ status: 'deployed', environmentId: 'e1', createdAt: at(1) }] }),
      project({ id: 'b', name: 'beta', deployments: [{ status: 'failed', environmentId: 'e1', createdAt: at(1) }] }),
    ]);
    expect(apps.map((a) => a.name)).toEqual(['beta', 'alpha']);
  });

  it('does not report a passing app or a resolved alert', () => {
    const apps = buildApps([project({ deployments: [{ status: 'deployed', environmentId: 'e1', createdAt: at(1) }] })]);
    const items = buildAttention({ apps, incidents: [{ status: 'resolved', title: 'old' }], backups: null, k8sConnected: true, nodes: [], update: null });
    expect(items).toEqual([]);
  });

  it('summarises several alerts in one line', () => {
    const items = buildAttention({ apps: [], incidents: [
      { status: 'firing', severity: 'critical', title: 'a' }, { status: 'firing', severity: 'warning', title: 'b' },
    ], backups: null, k8sConnected: null, nodes: [], update: null });
    expect(items.length).toBe(1);
    expect(items[0].text).toBe('2 open alerts, 1 critical.');
    expect(items[0].tone).toBe('down');
  });

  it('flags a failed backup and a server that is not ready', () => {
    const items = buildAttention({ apps: [], incidents: [], k8sConnected: true, update: null,
      nodes: [{ name: 'node-2', status: 'NotReady' }],
      backups: [{ operation: 'backup', status: { success: false, finishedAt: at(30) } }] });
    expect(items.map((i) => i.text)).toEqual(['Server node-2 is not ready.', 'The last backup failed.']);
  });

  it('warns when backups are stored only on this server and links to the docs', () => {
    const items = buildAttention({ apps: [], incidents: [], k8sConnected: true, nodes: [], update: null,
      backups: [{ operation: 'backup', status: { success: true, finishedAt: at(60) }, localOnly: true }, { operation: 'restore-test', status: null }] });
    expect(items).toEqual([{ tone: 'warn', text: 'Backups are stored only on this server.', action: 'Set up off-site backups', link: '/docs/operations/backups' }]);
    const offsite = buildAttention({ apps: [], incidents: [], k8sConnected: true, nodes: [], update: null,
      backups: [{ operation: 'backup', status: { success: true, finishedAt: at(60) }, localOnly: false }] });
    expect(offsite).toEqual([]);
  });

  it('builds a newest-first activity feed with plain sentences', () => {
    const feed = buildActivity([project({ deployments: [
      { status: 'deployed', environmentId: 'e1', createdAt: at(30), version: 'v1', branch: 'main', deployedById: 'u1', deployedBy: { id: 'u1', name: 'Ben' } },
      { status: 'failed', environmentId: 'e2', createdAt: at(2), version: 'v2' },
    ] })], [{ projectId: 'p1', title: 'Errors up', severity: 'critical', firstSeenAt: at(10) }]);
    expect(feed.map((f) => f.text)).toEqual(['shop staging: v2 failed', 'Alert: Errors up', 'shop production: v1 is live']);
    expect(feed[2].detail).toBe('from main · by Ben');
  });

  it('shows who deployed: the person, else CI or an assistant', () => {
    const apps = buildApps([project({ deployments: [
      { status: 'deployed', environmentId: 'e1', createdAt: at(5), version: 'v3', deployedById: 'u1', deployedBy: { id: 'u1', name: 'Ana Ruiz' } },
    ] })]);
    expect(apps[0].lastBy).toBe('Ana Ruiz');
    const ci = buildActivity([project({ deployments: [
      { status: 'deployed', environmentId: 'e1', createdAt: at(5), version: 'v4', deployedById: null, deployedBy: null, metadata: { trigger: 'ci', triggeredVia: 'deploy-bot' } },
    ] })], []);
    expect(ci[0].detail).toBe('by CI (deploy-bot)');
    const nobody = buildActivity([project({ deployments: [
      { status: 'deployed', environmentId: 'e1', createdAt: at(5), version: 'v5', deployedById: null, deployedBy: null, metadata: { trigger: 'portal' } },
    ] })], []);
    expect(nobody[0].detail).toBe('');
  });

  it('leaves out pushes that never ran from the feed, the app row and the checklist', () => {
    const skipped = [
      { status: 'terminated', environmentId: 'e1', createdAt: at(1), version: 'v9', metadata: { neverRan: true } },
      { status: 'pending', environmentId: null, createdAt: at(2), version: 'v8', metadata: null },
    ];
    const projects = [project({ repositoryUrl: 'https://git.example.com/shop.git', deployments: skipped })];
    expect(buildActivity(projects, [])).toEqual([]);
    const apps = buildApps(projects);
    expect(apps[0].lastVersion).toBeNull();
    expect(apps[0].envs.map((e) => e.label)).toEqual(['Not deployed', 'Not deployed']);
    const deploy = buildChecklist({ projects, mfaEnabled: undefined, userCount: null, backupOk: null }).find((c) => c.id === 'deploy')!;
    expect(deploy.done).toBeFalse();
    // A real deployment still counts.
    const real = [project({ deployments: [...skipped, { status: 'deployed', environmentId: 'e1', createdAt: at(30), version: 'v1', deployedAt: at(29) }] })];
    expect(buildChecklist({ projects: real, mfaEnabled: undefined, userCount: null, backupOk: null }).find((c) => c.id === 'deploy')!.done).toBeTrue();
    expect(buildActivity(real, []).map((f) => f.text)).toEqual(['shop production: v1 is live']);
  });

  it('leaves out checklist items whose state is unknown', () => {
    const list = buildChecklist({ projects: [], mfaEnabled: undefined, userCount: null, backupOk: null });
    expect(list.map((c) => c.id)).toEqual(['project', 'repo', 'deploy']);
    expect(list.every((c) => !c.done)).toBeTrue();
  });

  it('formats relative times', () => {
    const now = Date.parse('2026-11-15T12:00:00Z');
    expect(timeAgo('2026-11-15T11:59:50Z', now)).toBe('just now');
    expect(timeAgo('2026-11-15T11:55:00Z', now)).toBe('5 min ago');
    expect(timeAgo('2026-11-15T09:00:00Z', now)).toBe('3 h ago');
    expect(timeAgo('2026-11-13T12:00:00Z', now)).toBe('2 days ago');
    expect(timeAgo(null, now)).toBe('');
  });

  describe('stale nightly backups', () => {
    const now = Date.parse('2026-12-29T12:00:00Z');
    const hoursAgo = (h: number) => new Date(now - h * 3_600_000).toISOString();

    it('says nothing within 36 hours, when nightly backups are off or unknown, or before any success', () => {
      expect(backupStaleText(true, hoursAgo(36), now)).toBeNull();
      expect(backupStaleText(false, hoursAgo(200), now)).toBeNull();
      expect(backupStaleText(null, hoursAgo(200), now)).toBeNull();
      expect(backupStaleText(true, null, now)).toBeNull();
      expect(backupStaleText(true, 'garbage', now)).toBeNull();
    });

    it('counts hours under two days and days after that', () => {
      expect(backupStaleText(true, hoursAgo(40), now)).toBe('No backup in the last 40 hours.');
      expect(backupStaleText(true, hoursAgo(5 * 24 + 3), now)).toBe('No backup in the last 5 days.');
    });

    it('raises a dashboard item even when the last run did not fail', () => {
      const items = buildAttention({ apps: [], incidents: [], k8sConnected: true, nodes: [], update: null,
        backups: [{ operation: 'backup', status: { success: true, finishedAt: hoursAgo(120) }, localOnly: false }],
        backupNightly: true, lastBackupSuccessAt: hoursAgo(120), now });
      expect(items).toEqual([{ tone: 'down', text: 'No backup in the last 5 days.', action: 'See backups', link: '/settings', query: { tab: 'backups' } }]);
      expect(buildAttention({ apps: [], incidents: [], k8sConnected: true, nodes: [], update: null,
        backups: [{ operation: 'backup', status: { success: true, finishedAt: hoursAgo(2) } }],
        backupNightly: true, lastBackupSuccessAt: hoursAgo(2), now })).toEqual([]);
    });

    it('turns the backup checklist item into "Check backups run"', () => {
      const stale = buildChecklist({ projects: [], mfaEnabled: undefined, userCount: null, backupOk: true, backupStale: 'No backup in the last 5 days.' });
      const item = stale.find((c) => c.id === 'backup')!;
      expect(item.label).toBe('Check backups run');
      expect(item.done).toBeFalse();
      expect(item.hint).toContain('No backup in the last 5 days.');
      const fresh = buildChecklist({ projects: [], mfaEnabled: undefined, userCount: null, backupOk: true }).find((c) => c.id === 'backup')!;
      expect(fresh.label).toBe('Turn on backups');
      expect(fresh.done).toBeTrue();
      expect(fresh.hint).not.toContain('tests the restore');
    });

    it('measures the restore test age in whole days', () => {
      expect(restoreTestAgeDays(hoursAgo(24 * 31), now)).toBe(31);
      expect(restoreTestAgeDays(hoursAgo(1), now)).toBe(0);
      expect(restoreTestAgeDays(null, now)).toBeNull();
    });
  });
});
