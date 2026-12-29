import { Router, Request, Response } from 'express';
import { getDb } from '../config/database';
import { Environment } from '../entities/Environment';
import { ProjectAccessRole } from '../entities/ProjectMember';
import { UserRole } from '../entities/User';
import { AuthenticatedRequest, expressAuthenticate, logAudit } from '../middleware/auth';
import { requireRoleGate } from '../lib/role-gate';
import { requireProjectAccess } from '../lib/project-access';
import { autoscalingNamespace } from '../lib/autoscaling';
import { ResourceSettingsError, validateContainerResources } from '../lib/app-resources';
import { applyEnvironmentResources, readEnvironmentResources } from '../lib/app-resources-k8s';
import { acquireLock, getLockHolder, LockBusyError, lockBusyBody, projectLockKey } from '../lib/locks';

/**
 * Container CPU/memory requests and limits per environment, next to Autoscaling.
 *   GET    read the stored values, built-in defaults, live workload values and namespace limits
 *   PUT    validate against LimitRange and ResourceQuota, store, roll Cairn-generated workloads
 *   DELETE back to the built-in values
 *   POST   .../validate: the same checks without saving; `quotaError` (saving would fail) and
 *          `capacity` (cluster fit warning: "Won't fit: needs X, Y free")
 */
const router = Router();
const path = '/projects/:projectId/environments/:environmentId/resources';

async function handle(req: Request, res: Response, mode: 'read' | 'write' | 'reset') {
  try {
    const access = await requireProjectAccess(req as AuthenticatedRequest, req.params.projectId, mode === 'read' ? ProjectAccessRole.VIEWER : ProjectAccessRole.DEVOPS);
    if (access.ok === false) return res.status(access.status).json({ error: access.error });
    const ds = await getDb();
    const repo = ds.getRepository(Environment);
    const env = await repo.findOne({ where: { id: req.params.environmentId, projectId: req.params.projectId } });
    if (!env) return res.status(404).json({ error: 'Environment not found' });
    if (mode === 'read') return res.json(await readEnvironmentResources(env));
    const settings = mode === 'reset' ? null : validateContainerResources(req.body);
    const key = projectLockKey(env.projectId, 'deploy', env.id);
    const lock = await acquireLock(key, { holder: `resources:${env.id}`, ttlMs: 60_000 });
    if (!lock) throw new LockBusyError(key, await getLockHolder(key));
    try {
      const others = await repo.find({ where: { namespace: autoscalingNamespace(env) } });
      if (others.some(other => other.projectId !== env.projectId)) throw new ResourceSettingsError('Namespace is shared with another project; administrator migration required', 409);
      const result = await applyEnvironmentResources(env, settings);
      env.resources = settings;
      await repo.save(env);
      await logAudit({ userId: (req as AuthenticatedRequest).user?.id, action: mode === 'reset' ? 'environment.resources.reset' : 'environment.resources.updated',
        targetType: 'Environment', targetId: env.id, metadata: { resources: settings, updatedWorkloads: result.updated }, ip: req.ip });
      return res.json({ ...(await readEnvironmentResources(env)), updatedWorkloads: result.updated, validated: result.validated });
    } finally { await lock.release(); }
  } catch (e: any) {
    if (e instanceof LockBusyError) return res.status(409).json(lockBusyBody(e));
    if (e instanceof ResourceSettingsError) return res.status(e.status).json({ error: e.message });
    console.warn(`[resources] ${e?.message || e}`);
    return res.status(503).json({ error: 'Container resources could not be read or applied. Retry when the cluster is available.' });
  }
}

router.post(`${path}/validate`, expressAuthenticate, requireRoleGate('role.app-resources.update'), async (req: Request, res: Response) => {
  try {
    const access = await requireProjectAccess(req as AuthenticatedRequest, req.params.projectId, ProjectAccessRole.DEVOPS);
    if (access.ok === false) return res.status(access.status).json({ error: access.error });
    const env = await (await getDb()).getRepository(Environment).findOne({ where: { id: req.params.environmentId, projectId: req.params.projectId } });
    if (!env) return res.status(404).json({ error: 'Environment not found' });
    const settings = validateContainerResources(req.body);
    const { resourcesFitCheck } = await import('../lib/capacity-fit');
    const result = await resourcesFitCheck(env, settings);
    return res.json({ ok: !result.quotaError, ...result });
  } catch (e: any) {
    if (e instanceof ResourceSettingsError) return res.status(e.status).json({ error: e.message });
    console.warn(`[resources] validate: ${e?.message || e}`);
    return res.status(503).json({ error: 'Container resources could not be checked. Retry when the cluster is available.' });
  }
});

router.get(path, expressAuthenticate, (req, res) => handle(req, res, 'read'));
router.put(path, expressAuthenticate, requireRoleGate('role.app-resources.update'), (req, res) => handle(req, res, 'write'));
router.delete(path, expressAuthenticate, requireRoleGate('role.app-resources.update'), (req, res) => handle(req, res, 'reset'));
export default router;
