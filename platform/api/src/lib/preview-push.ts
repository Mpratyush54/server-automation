import { getDb } from '../config/database';
import { Build } from '../entities/Build';
import { Deployment, DeploymentStatus } from '../entities/Deployment';
import { Project } from '../entities/Project';
import { generatePreviewUrl } from './preview';
import { deployK8sPreview, previewNamespace, previewResourceName, terminateK8sPreview } from './k8s';
import { recordIgnoredPush } from './push-decision';

/**
 * Branch previews from Git webhooks (pushes to non-main branches, pull/merge requests) that no
 * source build picks up.
 *
 * Earlier versions deployed the image `<project>:<branch>` for every such push. Nothing ever
 * built that image (it is not even a valid reference for branches with a slash), so the preview
 * pod sat in ImagePullBackOff / InvalidImageName while the deployment was marked Deployed. A
 * preview now runs only an image Cairn has built for that branch; otherwise the push is skipped
 * and the reason is recorded.
 */

export interface PreviewImage { image: string; buildId: string; commitSha: string }

/** Image reference by digest, the same form source builds deploy (`repo@sha256:...`). */
export function builtImageRef(build: Pick<Build, 'imageTag' | 'imageDigest'>): string | null {
  if (!build.imageDigest || !build.imageTag) return null;
  const colon = build.imageTag.lastIndexOf(':');
  const slash = build.imageTag.lastIndexOf('/');
  const repository = colon > slash ? build.imageTag.slice(0, colon) : build.imageTag;
  return `${repository}@${build.imageDigest}`;
}

/** The newest image Cairn built for this branch that has not been pruned from the registry. */
export async function lastBuiltPreviewImage(projectId: string, branch: string): Promise<PreviewImage | null> {
  const builds = await (await getDb()).getRepository(Build).find({
    where: { projectId, branch, status: 'succeeded' as any },
    order: { createdAt: 'DESC' },
    take: 20,
  });
  for (const build of builds || []) {
    const image = !build.prunedAt ? builtImageRef(build) : null;
    if (image) return { image, buildId: build.id, commitSha: build.commitSha };
  }
  return null;
}

/** Why a branch preview cannot be deployed. */
export function previewSkipReason(buildsEnabled: boolean, branch: string): string {
  return buildsEnabled
    ? `no image has been built for branch "${branch}" (no environment builds this branch on push)`
    : `source builds are turned off on this server, so no image exists for branch "${branch}"`;
}

export interface PreviewPushInput {
  provider: 'github' | 'gitlab';
  branch: string;
  commitSha: string;
  buildsEnabled: boolean;
  version?: string;
  /** Pull/merge request details stored on the deployment. */
  metadata?: Record<string, unknown>;
  /**
   * Save a Skipped deployment row when nothing can be deployed (pull/merge requests, where the
   * author expects a preview). Plain branch pushes only write the audit log, like main pushes.
   */
  recordSkipped?: boolean;
}

export interface PreviewPushResult {
  success: boolean;
  deployed: boolean;
  message: string;
  previewUrl?: string;
  reason?: string;
  /** The newest row of this preview already has the commit; nothing was deployed again. */
  duplicate?: boolean;
}

/** The address of a branch preview, with its scheme (stored as-is and used as a link). */
export function previewAddress(projectId: string, branch: string): string {
  return `https://${generatePreviewUrl(branch, undefined, undefined, projectId)}`;
}

/** Statuses of a preview that may still have a workload. */
const LIVE_PREVIEW: DeploymentStatus[] = [DeploymentStatus.PENDING, DeploymentStatus.BUILDING, DeploymentStatus.DEPLOYING, DeploymentStatus.DEPLOYED];

const createdTime = (d: Pick<Deployment, 'createdAt'>) => (d.createdAt ? new Date(d.createdAt).getTime() : 0);

/** Every deployment row of a branch preview (webhook or portal), newest first. */
export async function previewRows(projectId: string, branch: string): Promise<Deployment[]> {
  const resourceName = previewResourceName(projectId, branch);
  const rows: Deployment[] = await (await getDb()).getRepository(Deployment).find({ where: { projectId, branch } }) || [];
  return rows.filter(r => r.metadata?.previewResourceName === resourceName).sort((a, b) => createdTime(b) - createdTime(a));
}

/**
 * Removes a branch preview when its pull or merge request closes (merged or not): the workload
 * once, and every row of the preview is marked terminated (not only the newest).
 */
export async function teardownPreview(projectId: string, branch: string, options: { merged?: boolean } = {}): Promise<{ terminated: number }> {
  const rows = await previewRows(projectId, branch);
  // Skipped rows never ran; rows already terminated or expired have no workload left.
  const remaining = rows.filter(r => r.metadata?.neverRan !== true && r.status !== DeploymentStatus.TERMINATED && r.status !== DeploymentStatus.EXPIRED);
  if (!remaining.length) return { terminated: 0 };
  const namespace = remaining.map(r => r.metadata?.previewNamespace).find((n): n is string => typeof n === 'string');
  if (!await terminateK8sPreview(branch, projectId, previewResourceName(projectId, branch), namespace)) throw new Error('Preview termination failed');
  const repo = (await getDb()).getRepository(Deployment);
  const now = new Date();
  let terminated = 0;
  for (const row of remaining.filter(r => LIVE_PREVIEW.includes(r.status))) {
    row.status = DeploymentStatus.TERMINATED;
    row.terminatedAt = now;
    row.metadata = { ...(row.metadata || {}), ...(options.merged ? { merged: true } : {}), terminatedReason: options.merged ? 'Merged' : 'Closed' };
    await repo.save(row);
    terminated++;
  }
  return { terminated };
}

export async function deployPreviewPush(project: Project, input: PreviewPushInput): Promise<PreviewPushResult> {
  const ds = await getDb();
  const repo = ds.getRepository(Deployment);
  const resourceName = previewResourceName(project.id, input.branch);
  const version = input.version || `preview-${Date.now()}`;
  const metadata = { ...(input.metadata || {}), previewResourceName: resourceName, provider: input.provider };

  // A push and the pull request update for the same commit both arrive: deploy (or skip) once.
  const newest = (await previewRows(project.id, input.branch))[0];
  const sameCommit = !!newest && newest.commitSha === input.commitSha;
  if (sameCommit && LIVE_PREVIEW.includes(newest.status)) {
    return { success: true, deployed: false, duplicate: true, ...(newest.previewUrl ? { previewUrl: newest.previewUrl } : {}), message: 'Preview already runs this commit' };
  }

  const built = await lastBuiltPreviewImage(project.id, input.branch);
  if (!built && sameCommit && newest.metadata?.skipped === true) {
    return { success: true, deployed: false, duplicate: true, message: 'Preview already skipped for this commit' };
  }
  if (!built) {
    const reason = previewSkipReason(input.buildsEnabled, input.branch);
    await recordIgnoredPush(project, input.provider, input.branch, input.commitSha, `preview not deployed: ${reason}`);
    if (input.recordSkipped) {
      // No previewUrl: closing the pull request must not try to tear down a preview that never ran.
      await repo.save(repo.create({
        projectId: project.id, branch: input.branch, commitSha: input.commitSha, version, imageTag: '',
        status: DeploymentStatus.TERMINATED, previewUrl: null,
        metadata: { ...metadata, neverRan: true, skipped: true, skippedReason: `Preview not deployed: ${reason}` },
      }));
    }
    return { success: true, deployed: false, reason, message: `Push received, preview not deployed: ${reason}` };
  }

  const previewUrl = previewAddress(project.id, input.branch);
  const deployment = repo.create({
    projectId: project.id, branch: input.branch, commitSha: input.commitSha, version,
    imageTag: built.image, status: DeploymentStatus.DEPLOYING, previewUrl,
    metadata: { ...metadata, buildId: built.buildId, builtCommit: built.commitSha,
      ...(built.commitSha !== input.commitSha ? { note: `Deploying the last image built for this branch (commit ${built.commitSha.slice(0, 12)})` } : {}) },
  });
  await repo.save(deployment);
  let error = '';
  try {
    if (!await deployK8sPreview(project.name, input.branch, built.image, project.id, built.commitSha.slice(0, 12), { pullSecret: true })) {
      error = `Preview workload could not be applied in namespace ${previewNamespace(project.id)}`;
    }
  } catch (e: any) {
    error = e?.message || 'Preview deployment failed';
  }
  if (error) {
    deployment.status = DeploymentStatus.FAILED;
    deployment.metadata = { ...(deployment.metadata || {}), error };
    await repo.save(deployment);
    return { success: false, deployed: false, previewUrl, message: `Preview deploy failed: ${error}` };
  }
  deployment.status = DeploymentStatus.DEPLOYED;
  deployment.deployedAt = new Date();
  await repo.save(deployment);
  // The same workload now runs the new commit: earlier rows of this preview are history.
  for (const older of (await previewRows(project.id, input.branch)).filter(r => r.id !== deployment.id && r.status === DeploymentStatus.DEPLOYED)) {
    older.status = DeploymentStatus.SUPERSEDED;
    await repo.save(older);
  }
  return { success: true, deployed: true, previewUrl, message: 'Preview deploy triggered' };
}
