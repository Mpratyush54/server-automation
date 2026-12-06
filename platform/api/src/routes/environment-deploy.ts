import { Router, Request, Response } from 'express';
import { getDb } from '../config/database';
import { Environment, EnvironmentName } from '../entities/Environment';
import { Project } from '../entities/Project';
import { ProjectAccessRole } from '../entities/ProjectMember';
import { AuthenticatedRequest, expressAuthenticate, logAudit } from '../middleware/auth';
import { requireProjectAccess } from '../lib/project-access';
import { DeployFolderError, deployFolderProblem, normalizeDeployFolder } from '../lib/deploy-folder';
import { environmentHost, findHostConflicts, hostConflictMessage } from '../lib/host-conflicts';
import { argoClient, setArgoSourcePath } from '../lib/argocd';
import { argoAppName } from '../lib/k8s';
import { deployFitCheck } from '../lib/capacity-fit';

/**
 * Per-environment deploy settings and the deploy form's pre-submit check:
 *  - PUT  /projects/:projectId/environments/:environmentId/deploy-folder  { deployFolder }
 *  - POST /projects/:projectId/deploy/validate  { environmentId, gitPath? }
 *    also returns `capacity`: whether the rollout (replicas plus surge) fits the cluster's free
 *    CPU/memory. A warning only: it never makes `ok` false.
 * POST /deploy repeats both checks server-side (routes/deployments.ts, lib/deploy-op.ts).
 */
const router = Router();

router.put('/projects/:projectId/environments/:environmentId/deploy-folder', expressAuthenticate, async (req: Request, res: Response) => {
  try {
    const access = await requireProjectAccess(req as AuthenticatedRequest, req.params.projectId, ProjectAccessRole.DEVOPS);
    if (access.ok === false) return res.status(access.status).json({ error: access.error });
    let folder: string | null;
    try {
      folder = normalizeDeployFolder(req.body?.deployFolder);
    } catch (err: any) {
      if (err instanceof DeployFolderError) return res.status(400).json({ error: err.message, code: 'invalid_deploy_folder' });
      throw err;
    }
    const ds = await getDb();
    const repo = ds.getRepository(Environment);
    const env = await repo.findOne({ where: { id: req.params.environmentId, projectId: req.params.projectId } });
    if (!env || env.isActive === false) return res.status(404).json({ error: 'Environment not found' });
    const previous = env.deployFolder ?? null;
    env.deployFolder = folder;
    await repo.save(env);

    // An existing Application follows the new folder now; a cleared folder keeps its current path.
    let applied: 'updated' | 'next-deploy' | 'kept' | 'error' = folder ? 'next-deploy' : 'kept';
    if (folder && env.name !== EnvironmentName.PREVIEW) {
      try {
        const project = await ds.getRepository(Project).findOne({ where: { id: env.projectId } });
        const appName = env.namespace || (project ? argoAppName(project.name, String(env.name), project.id) : '');
        if (appName && await setArgoSourcePath(argoClient(), appName, folder)) applied = 'updated';
      } catch (err: any) {
        console.warn(`[deploy-folder] ${env.id}: Argo CD Application not updated: ${err?.message || err}`);
        applied = 'error';
      }
    }
    await logAudit({
      userId: (req as AuthenticatedRequest).user?.id,
      action: 'environment.deploy_folder_changed',
      targetType: 'Environment',
      targetId: env.id,
      metadata: { projectId: env.projectId, from: previous, to: folder, via: 'settings', applied },
      ip: req.ip,
    });
    return res.json({ id: env.id, deployFolder: folder, applied });
  } catch {
    return res.status(400).json({ error: 'Could not save the deploy folder' });
  }
});

router.post('/projects/:projectId/deploy/validate', expressAuthenticate, async (req: Request, res: Response) => {
  try {
    const access = await requireProjectAccess(req as AuthenticatedRequest, req.params.projectId, ProjectAccessRole.DEVELOPER);
    if (access.ok === false) return res.status(access.status).json({ error: access.error });
    const environmentId = req.body?.environmentId;
    if (typeof environmentId !== 'string' || !environmentId) return res.status(400).json({ error: 'environmentId is required' });
    const ds = await getDb();
    const env = await ds.getRepository(Environment).findOne({ where: { id: environmentId, projectId: req.params.projectId } });
    if (!env) return res.status(404).json({ error: 'Environment not found' });
    const project = await ds.getRepository(Project).findOne({ where: { id: req.params.projectId } });

    const folderError = deployFolderProblem(req.body?.gitPath);
    const requested = folderError ? null : normalizeDeployFolder(req.body?.gitPath);
    const host = environmentHost(env, project);
    const conflicts = await findHostConflicts({ projectId: req.params.projectId, environmentId: env.id, hosts: [host] });
    const capacity = await deployFitCheck(env).catch(() => null);
    return res.json({
      ok: !folderError && conflicts.length === 0,
      deployFolder: requested || env.deployFolder || null,
      savedDeployFolder: env.deployFolder || null,
      folderError,
      host,
      conflicts: conflicts.map((c) => ({ ...c, message: hostConflictMessage(c, req.params.projectId) })),
      capacity,
    });
  } catch {
    return res.status(400).json({ error: 'Could not validate the deploy' });
  }
});

export default router;
