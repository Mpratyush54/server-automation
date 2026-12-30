import { getDb } from '../config/database';
import { Deployment, DeploymentStatus } from '../entities/Deployment';
import { settleCurrentDeployment } from './deployment-history';
import { Environment } from '../entities/Environment';
import { Project } from '../entities/Project';
import { argoClient, argoResource } from './argocd';
import { argoOperationReasons, clipReason, formatFailure, isFailedPhase, isTerminalPhase } from './argocd-diagnosis';
const ACTIVE_STATUSES = new Set<string>([DeploymentStatus.PENDING, DeploymentStatus.BUILDING, DeploymentStatus.DEPLOYING]);

/**
 * Argo CD's own syncs in deploy history.
 *
 * Applications Cairn creates have automated sync (prune + self-heal), so a push to the tracked
 * branch, a webhook or Argo CD's polling syncs the app without a Cairn deploy. This leader job
 * reads each Cairn-managed Application every minute and records syncs it has not seen as
 * deployments with `metadata.source = 'argocd-sync'`, with the revision, result and Argo CD's
 * message. Sources:
 *  - `status.operationState` (the latest operation, failed or succeeded, with its message and
 *    per-resource results);
 *  - `status.history` (successful syncs, so syncs between two polls are not lost).
 *
 * Idempotent: a sync is keyed by Application and operation start time (`argoSyncKey`); Argo CD
 * writes the same start time to operationState.startedAt and history[].deployStartedAt. Keys
 * already on a deployment are skipped, including the ones a Cairn deploy claimed while waiting
 * for its own sync (lib/deploy-op.ts), and syncs that start while a Cairn deploy of the same
 * environment runs are left to that deploy.
 */

export const ARGO_SYNC_SOURCE = 'argocd-sync';
export const ARGO_SYNC_HISTORY_JOB = 'argocd-sync-history';
/** Syncs older than this are not imported (first run after an upgrade, long outages). */
export const RECORD_WINDOW_MS = 24 * 60 * 60 * 1000;
/** A Cairn deploy owns syncs that start from just before it was created until this long after. */
export const DEPLOY_OWNERSHIP_MS = 6 * 60 * 1000;
const CLOCK_SKEW_MS = 10_000;
/** Username Cairn deploys trigger syncs with (lib/argocd.ts triggerArgoSync). */
export const CAIRN_DEPLOY_SYNC_USER = 'platform-ui';
const MANAGED_BY = new Set(['platform', 'platform-sdk']);

export function argoSyncKey(appName: string, startedAt: string): string {
  return `${appName}@${startedAt}`;
}

export type ArgoSyncEvent = {
  key: string;
  appName: string;
  startedAt: string;
  finishedAt: string | null;
  revision: string | null;
  phase: 'Succeeded' | 'Failed' | 'Error';
  automated: boolean | null;
  initiatedBy: string | null;
  message: string | null;
  reasons: string[];
  path: string | null;
  targetRevision: string | null;
  /**
   * Images the Application runs (`status.summary.images`), known only for the latest operation:
   * Argo CD keeps no image list per history entry.
   */
  images?: string[] | null;
};

/** Finished syncs of one Application: its latest operation plus the history entries. */
export function syncEventsFromApp(app: any): ArgoSyncEvent[] {
  const appName = app?.metadata?.name;
  if (!appName) return [];
  const status = app.status || {};
  const targetRevision = app.spec?.source?.targetRevision || null;
  const events: ArgoSyncEvent[] = [];
  const op = status.operationState;
  if (op?.startedAt && isTerminalPhase(op.phase)) {
    const failed = isFailedPhase(op.phase);
    events.push({
      key: argoSyncKey(appName, op.startedAt),
      appName,
      startedAt: op.startedAt,
      finishedAt: op.finishedAt || null,
      revision: op.syncResult?.revision || op.operation?.sync?.revision || null,
      phase: op.phase,
      automated: typeof op.operation?.initiatedBy?.automated === 'boolean' ? op.operation.initiatedBy.automated
        : typeof op.initiatedBy?.automated === 'boolean' ? op.initiatedBy.automated : null,
      initiatedBy: op.operation?.initiatedBy?.username || op.initiatedBy?.username || null,
      message: op.message ? clipReason(op.message) : null,
      reasons: failed ? argoOperationReasons(app) : [],
      path: op.syncResult?.source?.path || app.spec?.source?.path || null,
      targetRevision,
      images: summaryImages(app),
    });
  }
  for (const h of status.history || []) {
    const startedAt = h?.deployStartedAt || h?.deployedAt;
    if (!startedAt) continue;
    const key = argoSyncKey(appName, startedAt);
    if (events.some((e) => e.key === key)) continue;
    events.push({
      key, appName, startedAt,
      finishedAt: h.deployedAt || null,
      revision: h.revision || null,
      phase: 'Succeeded',
      automated: typeof h.initiatedBy?.automated === 'boolean' ? h.initiatedBy.automated : null,
      initiatedBy: h.initiatedBy?.username || null,
      message: null,
      reasons: [],
      path: h.source?.path || app.spec?.source?.path || null,
      targetRevision,
    });
  }
  return events;
}

function summaryImages(app: any): string[] | null {
  const images = app?.status?.summary?.images;
  if (!Array.isArray(images)) return null;
  const list = images.filter((i: unknown): i is string => typeof i === 'string' && !!i).map((i) => i.slice(0, 300));
  return list.length ? [...new Set(list)].sort() : null;
}

/**
 * Whether an Argo CD sync rolled out an image change that came from outside Cairn: an automated
 * sync (a commit to the tracked branch, typically CI pinning a new image tag) whose images differ
 * from the last ones Cairn recorded for the environment. `previous` null means none recorded yet.
 */
export function syncChangedImages(event: Pick<ArgoSyncEvent, 'automated' | 'images' | 'phase'>, previous: string[] | null): boolean {
  if (event.automated !== true || event.phase !== 'Succeeded' || !event.images?.length) return false;
  if (!previous) return true;
  return previous.join(' ') !== event.images.join(' ');
}

/** True for syncs a Cairn deploy started (that deploy has its own history row). */
export function isCairnDeploySync(event: Pick<ArgoSyncEvent, 'automated' | 'initiatedBy'>): boolean {
  return event.automated !== true && event.initiatedBy === CAIRN_DEPLOY_SYNC_USER;
}

/** The history row for an Argo CD sync. */
export function deploymentFromSync(event: ArgoSyncEvent, env: { id: string; projectId: string }, previousImages: string[] | null = null): Partial<Deployment> {
  const failed = event.phase !== 'Succeeded';
  const revision = event.revision || '';
  const sha = /^[0-9a-f]{7,40}$/i.test(revision) ? revision.slice(0, 40) : 'unknown';
  const fromCi = syncChangedImages(event, previousImages);
  const error = failed ? formatFailure(`Argo CD sync ${event.phase === 'Error' ? 'errored' : 'failed'}`, event.reasons.length ? event.reasons : event.message ? [event.message] : []) : undefined;
  return {
    projectId: env.projectId,
    environmentId: env.id,
    version: (sha !== 'unknown' ? sha.slice(0, 7) : revision.slice(0, 100)) || 'argocd',
    branch: String(event.targetRevision || revision || 'HEAD').slice(0, 200),
    commitSha: sha,
    imageTag: event.images?.length ? event.images.join(', ') : '',
    status: failed ? DeploymentStatus.FAILED : DeploymentStatus.DEPLOYED,
    deployedById: null,
    deployedAt: event.finishedAt ? new Date(event.finishedAt) : new Date(event.startedAt),
    metadata: {
      source: ARGO_SYNC_SOURCE,
      argoSyncKey: event.key,
      argoApp: event.appName,
      automated: event.automated,
      initiatedBy: event.initiatedBy,
      syncStartedAt: event.startedAt,
      syncPhase: event.phase,
      ...(event.path ? { gitPath: event.path } : {}),
      ...(event.images?.length ? { images: event.images } : {}),
      ...(fromCi ? { trigger: 'ci', imageChanged: true } : {}),
      ...(event.message ? { argoMessage: event.message } : {}),
      ...(failed ? { error, failureReasons: event.reasons.length ? event.reasons : event.message ? [event.message] : [], failureSummary: `Argo CD sync ${event.phase === 'Error' ? 'errored' : 'failed'}` } : {}),
    },
  };
}

export type EnvironmentRef = { id: string; projectId: string; namespace: string };

export type SyncHistoryStore = {
  listApps(): Promise<any[]>;
  environmentsByNamespace(namespaces: string[]): Promise<EnvironmentRef[]>;
  recordedKeys(environmentId: string, keys: string[]): Promise<Set<string>>;
  /** Cairn deploys (not recorded syncs) of the environment created at or after `since`. */
  cairnDeploys(environmentId: string, since: Date): Promise<Array<{ createdAt: Date; status: string }>>;
  insert(row: Partial<Deployment>): Promise<void>;
  /** Images of the newest recorded sync of the environment that had any, or null. */
  lastImages?(environmentId: string): Promise<string[] | null>;
};

function typeormStore(): SyncHistoryStore {
  return {
    async listApps() {
      const res: any = await argoClient().listNamespacedCustomObject({
        group: argoResource.group, version: argoResource.version, namespace: argoResource.namespace, plural: argoResource.plural,
      });
      return ((res?.body || res)?.items || []).filter((a: any) => MANAGED_BY.has(a?.metadata?.labels?.['app.kubernetes.io/managed-by']));
    },
    async environmentsByNamespace(namespaces) {
      if (!namespaces.length) return [];
      const ds = await getDb();
      return ds.getRepository(Environment).createQueryBuilder('e')
        .innerJoin(Project, 'p', 'p.id = e.project_id')
        .select(['e.id AS id', 'e.project_id AS "projectId"', 'e.namespace AS namespace'])
        .where('e.namespace IN (:...namespaces)', { namespaces })
        .andWhere('e.is_active = true')
        .andWhere('p.is_active = true')
        .andWhere('p.deleted_at IS NULL')
        .andWhere(`e.name <> 'preview'`)
        .getRawMany();
    },
    async recordedKeys(environmentId, keys) {
      if (!keys.length) return new Set();
      const ds = await getDb();
      const rows = await ds.getRepository(Deployment).createQueryBuilder('d')
        .select(`d.metadata ->> 'argoSyncKey'`, 'key')
        .where('d.environment_id = :environmentId', { environmentId })
        .andWhere(`d.metadata ->> 'argoSyncKey' IN (:...keys)`, { keys })
        .getRawMany();
      return new Set(rows.map((r: any) => r.key));
    },
    async cairnDeploys(environmentId, since) {
      const ds = await getDb();
      return ds.getRepository(Deployment).createQueryBuilder('d')
        .where('d.environment_id = :environmentId', { environmentId })
        .andWhere('d.created_at >= :since', { since })
        .andWhere(`COALESCE(d.metadata ->> 'source', '') <> :source`, { source: ARGO_SYNC_SOURCE })
        .getMany();
    },
    async insert(row) {
      const ds = await getDb();
      const repo = ds.getRepository(Deployment);
      await repo.save(repo.create(row));
      // A recorded sync can be newer or older than the release shown as current.
      if (row.status === DeploymentStatus.DEPLOYED) await settleCurrentDeployment(repo as any, row.environmentId);
    },
    async lastImages(environmentId) {
      const ds = await getDb();
      const row = await ds.getRepository(Deployment).createQueryBuilder('d')
        .where('d.environment_id = :environmentId', { environmentId })
        .andWhere(`d.metadata ->> 'source' = :source`, { source: ARGO_SYNC_SOURCE })
        .andWhere(`jsonb_typeof(d.metadata -> 'images') = 'array'`)
        .orderBy('d.deployedAt', 'DESC')
        .getOne();
      const images = (row?.metadata as any)?.images;
      return Array.isArray(images) && images.length ? images : null;
    },
  };
}

/** Whether a Cairn deploy of the environment owns a sync that started at `startedAt`. */
export function ownedByCairnDeploy(startedAt: Date, deploys: Array<{ createdAt: Date; status: string }>): boolean {
  const t = startedAt.getTime();
  return deploys.some((d) => {
    const created = new Date(d.createdAt).getTime();
    if (ACTIVE_STATUSES.has(d.status)) return t >= created - CLOCK_SKEW_MS;
    return t >= created - CLOCK_SKEW_MS && t <= created + DEPLOY_OWNERSHIP_MS;
  });
}

/** One reconcile pass. Returns how many syncs were recorded. */
export async function recordArgoSyncs(store: SyncHistoryStore = typeormStore(), now: number = Date.now()): Promise<number> {
  const apps = await store.listApps();
  if (!apps.length) return 0;
  const envs = await store.environmentsByNamespace([...new Set(apps.map((a) => a?.metadata?.name).filter(Boolean))]);
  const byNamespace: Record<string, EnvironmentRef> = Object.fromEntries(envs.map((e) => [e.namespace, e]));
  let recorded = 0;
  for (const app of apps) {
    const env = byNamespace[String(app?.metadata?.name)];
    if (!env) continue;
    const events = syncEventsFromApp(app)
      .filter((e) => now - new Date(e.startedAt).getTime() <= RECORD_WINDOW_MS)
      .filter((e) => !isCairnDeploySync(e));
    if (!events.length) continue;
    const seen = await store.recordedKeys(env.id, events.map((e) => e.key));
    const fresh = events.filter((e) => !seen.has(e.key));
    if (!fresh.length) continue;
    const earliest = Math.min(...fresh.map((e) => new Date(e.startedAt).getTime()));
    const deploys = await store.cairnDeploys(env.id, new Date(earliest - DEPLOY_OWNERSHIP_MS));
    let previousImages = fresh.some((e) => e.images?.length) && store.lastImages ? await store.lastImages(env.id) : null;
    // Oldest first, so history rows are created in sync order.
    for (const event of fresh.sort((a, b) => a.startedAt.localeCompare(b.startedAt))) {
      if (ownedByCairnDeploy(new Date(event.startedAt), deploys)) continue;
      await store.insert(deploymentFromSync(event, env, previousImages));
      if (event.images?.length) previousImages = event.images;
      recorded++;
    }
  }
  return recorded;
}

/** Leader job body: never throws (Argo CD may be absent on minimal installs). */
export async function runArgoSyncHistory(): Promise<void> {
  try {
    const n = await recordArgoSyncs();
    if (n) console.log(`[argocd-sync-history] recorded ${n} Argo CD sync(s)`);
  } catch (err: any) {
    const code = err?.code || err?.statusCode;
    if (code !== 404) console.warn(`[argocd-sync-history] skipped: ${err?.message || err}`);
  }
}
