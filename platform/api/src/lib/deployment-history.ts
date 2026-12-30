import { Deployment, DeploymentStatus } from '../entities/Deployment';

/**
 * Which deployment of an environment is the current release, and which one a rollback returns
 * to. Pure functions over history rows, so routes and jobs agree and tests need no database.
 */

type Row = Pick<Deployment, 'id' | 'status' | 'createdAt' | 'deployedAt' | 'commitSha' | 'imageTag' | 'metadata'>;

const time = (d: Date | string | null | undefined) => (d ? new Date(d).getTime() : NaN);

/**
 * Newest first by deploy time; rows without a deploy time sort last (NULLS LAST), then by
 * creation time.
 */
export function byDeployedAtDesc(a: Row, b: Row): number {
  const ad = time(a.deployedAt), bd = time(b.deployedAt);
  const aHas = !Number.isNaN(ad), bHas = !Number.isNaN(bd);
  if (aHas !== bHas) return aHas ? -1 : 1;
  if (aHas && bHas && ad !== bd) return bd - ad;
  return time(b.createdAt) - time(a.createdAt);
}

/** The environment's current release: the newest successful deployment. */
export function currentDeployment<T extends Row>(rows: T[]): T | null {
  return rows.filter(r => r.status === DeploymentStatus.DEPLOYED).sort(byDeployedAtDesc)[0] || null;
}

/** Same image and commit: deploying one over the other changes nothing. */
export function sameRelease(a: Pick<Row, 'commitSha' | 'imageTag'>, b: Pick<Row, 'commitSha' | 'imageTag'>): boolean {
  return (a.imageTag || '') === (b.imageTag || '') && (a.commitSha || '') === (b.commitSha || '');
}

/** True when the deployment names an exact commit (or, for source builds, an image digest). */
export function hasPinnedRevision(dep: Pick<Row, 'commitSha' | 'imageTag' | 'metadata'>): boolean {
  if (/^[0-9a-f]{7,40}$/i.test(dep.commitSha || '')) return true;
  return !!dep.metadata?.sourceBuild && /@sha256:[0-9a-f]{64}$/.test(dep.imageTag || '');
}

/**
 * The release a rollback of `current` returns to: the newest earlier successful release that is
 * not the one running now. Releases already rolled back are skipped. A rollback deployment counts
 * from the release it restored, so a second rollback goes further back instead of returning to
 * the release the first rollback undid.
 */
export function rollbackTarget<T extends Row>(rows: T[], current: T): T | null {
  const restored = typeof current.metadata?.rollbackTarget === 'string'
    ? rows.find(r => r.id === current.metadata!.rollbackTarget)
    : undefined;
  const before = time((restored || current).createdAt);
  return rows
    .filter(r => r.id !== current.id && r.id !== restored?.id)
    .filter(r => r.status === DeploymentStatus.DEPLOYED || r.status === DeploymentStatus.SUPERSEDED)
    .filter(r => time(r.createdAt) < before)
    .filter(r => !sameRelease(r, current))
    .sort((a, b) => time(b.createdAt) - time(a.createdAt))[0] || null;
}

/** Successful deployments of the environment other than the current one, to mark superseded. */
export function supersededBy<T extends Row>(rows: T[]): T[] {
  const current = currentDeployment(rows);
  return current ? rows.filter(r => r.status === DeploymentStatus.DEPLOYED && r.id !== current.id) : [];
}

type Repo = {
  find(opts: any): Promise<Row[]>;
  update(id: string, patch: Partial<Deployment>): Promise<unknown>;
};

/**
 * Keeps one current release per environment: older successful deployments become superseded.
 * Best effort: history only, never fails the deploy that called it.
 */
export async function settleCurrentDeployment(repo: Repo, environmentId: string | null | undefined): Promise<void> {
  if (!environmentId) return;
  try {
    const rows = await repo.find({ where: { environmentId, status: DeploymentStatus.DEPLOYED } });
    for (const row of supersededBy(rows || [])) await repo.update(row.id, { status: DeploymentStatus.SUPERSEDED });
  } catch (err: any) {
    console.warn(`[deploy-history] environment ${environmentId}: ${err?.message || err}`);
  }
}
