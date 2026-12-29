/**
 * Pure view-model helpers for the dashboard. The page answers three questions:
 * is anything wrong, how are my apps, and what happened recently.
 */

export type Tone = 'ok' | 'warn' | 'down' | 'neutral';

export interface AttentionItem {
  tone: 'warn' | 'down';
  text: string;
  action: string;
  link: string;
  query?: Record<string, string>;
  external?: boolean;
}

export interface AppEnv {
  name: string;
  tone: Tone;
  label: string;
  /** The latest deploy failed, but the workload is healthy now (Argo CD Healthy and Synced). */
  recovered?: boolean;
}

export interface AppRow {
  id: string;
  name: string;
  tone: Tone;
  status: string;
  url: string | null;
  lastVersion: string | null;
  lastAt: string | null;
  lastBy: string | null;
  envs: AppEnv[];
  /** The project is being deleted (or a delete stopped and can be retried). */
  deleting?: boolean;
  /** The project itself reports failed/degraded (not only a failed deploy). */
  projectFailed?: boolean;
}

export interface ActivityItem {
  at: string;
  tone: Tone;
  text: string;
  detail: string;
  link: string;
  query?: Record<string, string>;
}

export interface ChecklistItem { id: string; label: string; hint: string; done: boolean; link: string; query?: Record<string, string> }

const LIVE = new Set(['deployed', 'active', 'success']);
const RUNNING = new Set(['pending', 'building', 'deploying', 'running']);

export function deploymentTone(status: string | undefined): Tone {
  const s = String(status || '').toLowerCase();
  if (LIVE.has(s)) return 'ok';
  if (RUNNING.has(s)) return 'warn';
  if (s === 'failed' || s === 'error') return 'down';
  return 'neutral';
}

export function deploymentWord(status: string | undefined): string {
  const s = String(status || '').toLowerCase();
  if (LIVE.has(s)) return 'Live';
  if (RUNNING.has(s)) return 'In progress';
  if (s === 'failed' || s === 'error') return 'Failed';
  if (s === 'rolled_back') return 'Rolled back';
  return s ? s.charAt(0).toUpperCase() + s.slice(1).replace(/_/g, ' ') : 'Unknown';
}

const time = (d: any) => new Date(d?.deployedAt || d?.createdAt || 0).getTime() || 0;

function newestFirst<T>(list: T[]): T[] {
  return [...list].sort((a, b) => time(b) - time(a));
}

/**
 * Rows that never ran (a skipped push, or a PENDING row an old webhook handler left
 * behind). GET /projects already leaves them out (deploymentNeverRan in the API);
 * this keeps the dashboard right with older API responses too.
 */
export function deploymentNeverRan(d: any): boolean {
  if (!d || d.deployedAt) return false;
  if (d.metadata?.neverRan === true) return true;
  return String(d.status || '').toLowerCase() === 'pending' && !d.environmentId && !d.metadata;
}

const ran = (list: any[] | null | undefined): any[] => (list || []).filter((d) => !deploymentNeverRan(d));

/** Who started a deployment: the person's display name, else CI or an assistant. */
export function deployer(d: any): string | null {
  const v = d?.deployedBy;
  if (v && typeof v === 'object' && v.name) return String(v.name);
  if (typeof v === 'string' && v) return v.split('@')[0];
  const via = d?.metadata?.triggeredVia ? ` (${d.metadata.triggeredVia})` : '';
  if (d?.metadata?.trigger === 'ci') return `CI${via}`;
  if (d?.metadata?.trigger === 'assistant') return `an assistant${via}`;
  return null;
}

function envUrl(env: any, project: any): string | null {
  const host = env?.domain || (env?.name === 'production' ? project?.domain : null);
  if (!host) return null;
  return /^https?:\/\//.test(host) ? host : `https://${host}`;
}

/** One row per app: overall status, live address and latest deployment. */
export function buildApps(projects: any[]): AppRow[] {
  return (projects || []).map((p) => {
    const deps = newestFirst<any>(ran(p.deployments));
    const envs: AppEnv[] = (p.environments || []).map((e: any) => {
      const latest = deps.find((d) => d.environmentId === e.id || d.environment?.name === e.name);
      return latest
        ? { name: e.name, tone: deploymentTone(latest.status), label: deploymentWord(latest.status) }
        : { name: e.name, tone: 'neutral' as Tone, label: 'Not deployed' };
    });
    const prod = (p.environments || []).find((e: any) => e.name === 'production') || (p.environments || [])[0];
    const last = deps[0];
    const projectFailed = ['failed', 'error', 'degraded'].includes(String(p.status || '').toLowerCase());
    let tone: Tone = 'neutral';
    let status = 'Not deployed yet';
    if (projectFailed || envs.some((e) => e.tone === 'down')) { tone = 'down'; status = 'Needs attention'; }
    else if (envs.some((e) => e.tone === 'warn')) { tone = 'warn'; status = 'Deploying'; }
    else if (envs.some((e) => e.tone === 'ok') || (!deps.length && p.isActive !== false && p.status === 'active')) { tone = 'ok'; status = 'Running'; }
    if (p.deleting) { tone = 'warn'; status = 'Being deleted'; }
    return {
      id: p.id,
      name: p.name,
      tone,
      status,
      url: envUrl(prod, p) || (p.domain ? `https://${p.domain}` : null),
      lastVersion: last ? (last.version || String(last.commitSha || '').slice(0, 7) || null) : null,
      lastAt: last ? (last.deployedAt || last.createdAt || null) : null,
      lastBy: last ? deployer(last) : null,
      envs,
      ...(p.deleting ? { deleting: true } : {}),
      ...(projectFailed ? { projectFailed: true } : {}),
    };
  }).sort(byTone);
}

function rank(t: Tone): number { return t === 'down' ? 0 : t === 'warn' ? 1 : t === 'ok' ? 2 : 3; }
const byTone = (a: AppRow, b: AppRow) => rank(a.tone) - rank(b.tone) || a.name.localeCompare(b.name);

/** Current workload state of one environment (`GET /projects/:id/argocd-status?env=`). */
export interface EnvHealth { connected?: boolean; healthStatus?: string; syncStatus?: string }

export const healthKey = (projectId: string, env: string) => `${projectId}:${env}`;

/** Environments whose latest deploy failed: worth asking whether the workload is healthy now. */
export function failedEnvironments(apps: AppRow[]): Array<{ projectId: string; env: string }> {
  return apps.flatMap((a) => (a.deleting ? [] : a.envs.filter((e) => e.tone === 'down').map((e) => ({ projectId: a.id, env: e.name }))));
}

/** Healthy now: Argo CD reports the app Healthy (pods Ready) and Synced to the wanted revision. */
export function isHealthyNow(h: EnvHealth | null | undefined): boolean {
  return !!h && h.connected !== false && h.healthStatus === 'Healthy' && h.syncStatus === 'Synced';
}

export const RECOVERED_STATUS = 'The last deploy failed, but the app is healthy now';

/**
 * A failed deploy stops being a problem once the environment is healthy again (fixed by hand,
 * Argo CD self-heal or a later sync), even before the next Cairn deploy. Such environments
 * turn ok ("Healthy now"); an app whose only problem was those deploys reads "The last deploy
 * failed, but the app is healthy now" and no longer shows in "Needs attention".
 */
export function applyLiveHealth(apps: AppRow[], health: Record<string, EnvHealth | null | undefined>): AppRow[] {
  return apps.map((a): AppRow => {
    let changed = false;
    const envs = a.envs.map((e) => {
      if (e.tone !== 'down' || !isHealthyNow(health[healthKey(a.id, e.name)])) return e;
      changed = true;
      return { ...e, tone: 'ok' as Tone, label: 'Healthy now', recovered: true };
    });
    if (!changed) return a;
    const row: AppRow = { ...a, envs };
    if (a.deleting || a.projectFailed || envs.some((e) => e.tone === 'down')) return row;
    if (envs.some((e) => e.tone === 'warn')) return { ...row, tone: 'warn', status: 'Deploying' };
    return { ...row, tone: 'ok', status: RECOVERED_STATUS };
  }).sort(byTone);
}

export interface AttentionInput {
  apps: AppRow[];
  incidents: any[];
  /** GET /settings/backups items; the backup item carries localOnly (#186). */
  backups: { operation: string; status: { success: boolean; finishedAt: string } | null; localOnly?: boolean }[] | null;
  /** GET /settings/backups nightlyScheduled and lastFullBackupAt: flags a nightly job that stopped. */
  backupNightly?: boolean | null;
  lastBackupSuccessAt?: string | null;
  now?: number;
  k8sConnected: boolean | null;
  nodes: { name: string; status: string }[];
  update: { tag: string; url: string } | null;
}

/** Things a person should look at now, most serious first. */
export function buildAttention(i: AttentionInput): AttentionItem[] {
  const out: AttentionItem[] = [];
  if (i.k8sConnected === false) {
    out.push({ tone: 'down', text: 'The platform cannot reach the cluster, so apps and servers may not be shown correctly.', action: 'Check servers', link: '/infrastructure' });
  }
  for (const n of i.nodes.filter((n) => n.status !== 'Ready')) {
    out.push({ tone: 'down', text: `Server ${n.name} is not ready.`, action: 'Check servers', link: '/infrastructure' });
  }
  for (const a of i.apps.filter((a) => a.tone === 'down')) {
    const failed = a.envs.filter((e) => e.tone === 'down').map((e) => e.name);
    out.push({
      tone: 'down',
      text: failed.length ? `${a.name}: the last ${failed.join(' and ')} deployment failed.` : `${a.name} needs attention.`,
      action: 'Open deployments', link: `/projects/${a.id}`, query: { tab: 'deployments' },
    });
  }
  const open = (i.incidents || []).filter((x) => !['resolved', 'closed'].includes(String(x.status || '').toLowerCase()));
  if (open.length === 1) {
    out.push({ tone: open[0].severity === 'critical' ? 'down' : 'warn', text: `Open alert: ${open[0].title}.`, action: 'View alert', link: '/alerting' });
  } else if (open.length > 1) {
    const critical = open.filter((x) => x.severity === 'critical').length;
    out.push({ tone: critical ? 'down' : 'warn', text: `${open.length} open alerts${critical ? `, ${critical} critical` : ''}.`, action: 'View alerts', link: '/alerting' });
  }
  const backupItem = i.backups?.find((b) => b.operation === 'backup');
  const backup = backupItem?.status;
  if (backup && !backup.success) {
    out.push({ tone: 'down', text: 'The last backup failed.', action: 'See backups', link: '/settings' });
  }
  const stale = backupStaleText(i.backupNightly, i.lastBackupSuccessAt, i.now);
  if (stale) {
    out.push({ tone: 'down', text: stale, action: 'See backups', link: '/settings', query: { tab: 'backups' } });
  }
  if (backupItem?.localOnly) {
    out.push({ tone: 'warn', text: 'Backups are stored only on this server.', action: 'Set up off-site backups', link: '/docs/operations/backups' });
  }
  for (const a of i.apps.filter((a) => a.tone === 'warn')) {
    out.push({ tone: 'warn', text: `${a.name} is deploying.`, action: 'Follow it', link: `/projects/${a.id}`, query: { tab: 'deployments' } });
  }
  if (i.update) {
    out.push({ tone: 'warn', text: `Platform ${i.update.tag} is available.`, action: 'See what changed', link: i.update.url, external: true });
  }
  return out;
}

/** Recent deployments and alerts across every app, newest first. */
export function buildActivity(projects: any[], incidents: any[], limit = 8): ActivityItem[] {
  const items: ActivityItem[] = [];
  for (const p of projects || []) {
    const envName = (d: any) => d.environment?.name || (p.environments || []).find((e: any) => e.id === d.environmentId)?.name || '';
    for (const d of ran(p.deployments)) {
      const version = d.version || String(d.commitSha || '').slice(0, 7);
      const env = envName(d);
      const word = deploymentWord(d.status).toLowerCase();
      const by = deployer(d);
      items.push({
        at: d.deployedAt || d.createdAt,
        tone: deploymentTone(d.status),
        text: `${p.name}${env ? ' ' + env : ''}: ${version || 'deployment'} ${word === 'live' ? 'is live' : word}`,
        detail: [d.branch ? `from ${d.branch}` : '', by ? `by ${by}` : ''].filter(Boolean).join(' · '),
        link: `/projects/${p.id}`, query: { tab: 'deployments' },
      });
    }
  }
  const names = new Map((projects || []).map((p: any) => [p.id, p.name]));
  for (const x of incidents || []) {
    items.push({
      at: x.firstSeenAt || x.createdAt,
      tone: x.severity === 'critical' ? 'down' : 'warn',
      text: `Alert: ${x.title}`,
      detail: names.get(x.projectId) || '',
      link: '/alerting',
    });
  }
  return items.filter((i) => i.at).sort((a, b) => Date.parse(b.at) - Date.parse(a.at)).slice(0, limit);
}

export interface ChecklistInput {
  projects: any[];
  mfaEnabled: boolean | undefined;
  userCount: number | null;
  backupOk: boolean | null;
  /** backupStaleText() for the nightly backup, when it stopped running. */
  backupStale?: string | null;
  /** Personal agent tokens you have; undefined leaves the step out. */
  agentTokens?: number | null;
}

/** Setup steps for a new install. Items whose state is unknown are left out. */
export function buildChecklist(i: ChecklistInput): ChecklistItem[] {
  const list: ChecklistItem[] = [
    { id: 'project', label: 'Create your first project', hint: 'A project is one app with its environments.', done: i.projects.length > 0, link: '/projects', query: { new: '1' } },
    { id: 'repo', label: 'Connect a Git repository', hint: 'Deployments come from your branches.', done: i.projects.some((p) => !!p.repositoryUrl), link: i.projects[0] ? `/projects/${i.projects[0].id}` : '/projects', query: i.projects[0] ? { tab: 'configuration' } : undefined },
    { id: 'deploy', label: 'Deploy an app', hint: 'Pick a branch and environment.', done: i.projects.some((p) => ran(p.deployments).length > 0), link: i.projects[0] ? `/projects/${i.projects[0].id}` : '/projects', query: i.projects[0] ? { tab: 'deployments' } : undefined },
  ];
  if (i.mfaEnabled !== undefined) list.push({ id: 'mfa', label: 'Turn on two-factor sign-in', hint: 'Protects your account with a second step.', done: i.mfaEnabled, link: '/profile' });
  if (i.userCount !== null) list.push({ id: 'team', label: 'Invite a teammate', hint: 'Give others their own account and role.', done: i.userCount > 1, link: '/users' });
  if (typeof i.agentTokens === 'number') list.push({ id: 'agent', label: 'Connect an AI agent', hint: 'Let Claude, Cursor or another assistant read logs and ask to deploy.', done: i.agentTokens > 0, link: '/ai-agents' });
  if (i.backupOk !== null) {
    list.push(i.backupStale
      ? { id: 'backup', label: 'Check backups run', hint: `${i.backupStale} See when the nightly backup last ran.`, done: false, link: '/settings', query: { tab: 'backups' } }
      : { id: 'backup', label: 'Turn on backups', hint: 'Choose a bucket and a nightly time, then run a restore test.', done: i.backupOk, link: '/settings', query: { tab: 'backups' } });
  }
  return list;
}

/** A nightly backup older than this is flagged (the job runs once a day; one missed night is allowed for). */
export const BACKUP_STALE_HOURS = 36;

/**
 * "No backup in the last N days." when nightly backups are set up but the last successful
 * backup is older than 36 hours; null otherwise (also when nothing has succeeded yet).
 */
export function backupStaleText(nightly: boolean | null | undefined, lastSuccessAt: string | null | undefined, now = Date.now()): string | null {
  if (!nightly || !lastSuccessAt) return null;
  const t = Date.parse(lastSuccessAt);
  if (!Number.isFinite(t)) return null;
  const hours = (now - t) / 3_600_000;
  if (hours <= BACKUP_STALE_HOURS) return null;
  const days = Math.floor(hours / 24);
  return days >= 2 ? `No backup in the last ${days} days.` : `No backup in the last ${Math.floor(hours)} hours.`;
}

/** A restore test older than this gets a hint to run one again. */
export const RESTORE_TEST_STALE_DAYS = 30;

/** Whole days since the last restore test, or null when none has run. */
export function restoreTestAgeDays(finishedAt: string | null | undefined, now = Date.now()): number | null {
  const t = finishedAt ? Date.parse(finishedAt) : NaN;
  return Number.isFinite(t) ? Math.max(0, Math.floor((now - t) / 86_400_000)) : null;
}

/** "just now", "5 min ago", "3 h ago", "2 days ago", then a date. */
export function timeAgo(iso: string | null | undefined, now = Date.now()): string {
  if (!iso) return '';
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return '';
  const s = Math.max(0, Math.round((now - t) / 1000));
  if (s < 45) return 'just now';
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h} h ago`;
  const d = Math.round(h / 24);
  if (d < 7) return `${d} ${d === 1 ? 'day' : 'days'} ago`;
  return new Date(t).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}
