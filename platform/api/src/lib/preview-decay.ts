import { getDb } from '../config/database';
import { Deployment, DeploymentStatus } from '../entities/Deployment';
import { Environment, EnvironmentName } from '../entities/Environment';
import { terminateK8sPreview } from './k8s';
import { registerLeaderJob } from './scheduler';

function numEnv(name: string, fallback: number): number {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v > 0 ? v : fallback;
}

/** Previews older than this are expired (PREVIEW_TTL_HOURS, default 72). */
const PREVIEW_TTL_MS = numEnv('PREVIEW_TTL_HOURS', 72) * 60 * 60 * 1000;
/** How often the leader checks (PREVIEW_DECAY_INTERVAL_SECONDS, default 15 min). */
const CHECK_INTERVAL_MS = numEnv('PREVIEW_DECAY_INTERVAL_SECONDS', 15 * 60) * 1000;

export const PREVIEW_DECAY_JOB = 'preview-decay';

/**
 * Start the preview decay schedule. The timer only runs on the replica holding
 * the platform-api-leader Lease and stops when leadership is lost, so the
 * check runs once per interval cluster-wide.
 */
export function startPreviewDecayScheduler(): void {
  const scheduled = registerLeaderJob({
    name: PREVIEW_DECAY_JOB,
    intervalMs: CHECK_INTERVAL_MS,
    initialDelayMs: Math.min(30_000, CHECK_INTERVAL_MS),
    run: runDecayCheck,
  });
  if (scheduled) {
    console.log(`[decay] Preview decay scheduled on the leader (TTL: ${PREVIEW_TTL_MS / 3_600_000}h, check: ${CHECK_INTERVAL_MS / 1000}s)`);
  }
}

/**
 * Which deployments are previews: any row with a recorded preview resource name (webhook previews
 * have no environment), plus rows of the "preview" environments.
 */
export function staleDeploymentWhere(previewEnvIds: string[]): { sql: string; params: Record<string, unknown> } {
  const byName = `d.metadata ->> 'previewResourceName' IS NOT NULL`;
  return previewEnvIds.length
    ? { sql: `(${byName} OR d.environment_id IN (:...envIds))`, params: { envIds: previewEnvIds } }
    : { sql: byName, params: {} };
}

/** One decay pass. Throws on a scheduler-level error so the run is counted as failed. */
export async function runDecayCheck(): Promise<void> {
  console.log(`[decay] run started (${process.env.HOSTNAME || 'local'})`);
  const ds = await getDb();
  const deploymentRepo = ds.getRepository(Deployment);
  const envRepo = ds.getRepository(Environment);

  // Previews from the portal live in a "preview" environment; previews from Git webhooks have
  // no environment. Both record their resource name, which is what decay keys on.
  const previewEnvIds = (await envRepo.find({ where: { name: EnvironmentName.PREVIEW } })).map((e) => e.id);
  const cutoff = new Date(Date.now() - PREVIEW_TTL_MS);
  const where = staleDeploymentWhere(previewEnvIds);

  const staleDeployments = await deploymentRepo
    .createQueryBuilder('d')
    .where(where.sql, where.params)
    .andWhere('d.status IN (:...statuses)', { statuses: ['deployed', 'building', 'deploying'] })
    .andWhere('d.created_at < :cutoff', { cutoff })
    .andWhere('d.preview_url IS NOT NULL')
    .getMany();

  if (staleDeployments.length === 0) return;

  console.log(`[decay] Found ${staleDeployments.length} expired preview deployments`);

  // A preview that got a newer commit within the TTL keeps its workload (same resource name).
  const names = [...new Set(staleDeployments.map((d) => d.metadata?.previewResourceName).filter((n): n is string => typeof n === 'string'))];
  const fresh = new Set<string>(names.length ? (await deploymentRepo
    .createQueryBuilder('d')
    .select(`d.metadata ->> 'previewResourceName'`, 'name')
    .where(`d.metadata ->> 'previewResourceName' IN (:...names)`, { names })
    .andWhere('d.status IN (:...statuses)', { statuses: ['deployed', 'building', 'deploying'] })
    .andWhere('d.created_at >= :cutoff', { cutoff })
    .getRawMany()).map((r: any) => r.name) : []);

  for (const dep of staleDeployments) {
    try {
      const name = dep.metadata?.previewResourceName;
      if (typeof name === 'string' && fresh.has(name)) {
        dep.status = DeploymentStatus.SUPERSEDED;
        await deploymentRepo.save(dep);
        continue;
      }
      if (!await terminateK8sPreview(dep.branch, dep.projectId, dep.metadata?.previewResourceName as string | undefined, dep.metadata?.previewNamespace as string | undefined)) throw new Error('Preview termination failed');
      dep.status = 'expired' as any;
      dep.terminatedAt = new Date();
      dep.metadata = { ...(dep.metadata as any), decayReason: '72h-ttl-expired' };
      await deploymentRepo.save(dep);
      console.log(`[decay] Expired preview: ${dep.branch} (${dep.id})`);
    } catch (err: any) {
      console.error(`[decay] Failed to expire ${dep.id}: ${err.message}`);
    }
  }
}
