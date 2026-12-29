import { projectRevision } from '../lib/project-revision';
import { previewNamespace } from '../lib/k8s';
import { requireProjectAccess } from '../lib/project-access';
import { ProjectAccessRole } from '../entities/ProjectMember';
import { Router, Request, Response } from 'express';
import { getDb } from '../config/database';
import { Project } from '../entities/Project';
import { Environment, EnvironmentName } from '../entities/Environment';
import { Deployment, DeploymentStatus } from '../entities/Deployment';
import { UserRole } from '../entities/User';
import { expressAuthenticate, expressRequireRole, logAudit, AuthenticatedRequest } from '../middleware/auth';
import { currentDeployment, hasPinnedRevision, rollbackTarget } from '../lib/deployment-history';
import { releaseVersion } from '../lib/release-version';
import { extractTaskId } from '../lib/clickup';
import { generatePreviewUrl } from '../lib/preview';
import { operateProjectWorkloads, terminateK8sPreview, previewResourceName } from '../lib/k8s';
import { acquireLock, getLockHolder, LockBusyError, LockHandle, lockBusyBody, projectLockKey } from '../lib/locks';
import { createOperation, newOperationId, runOperation } from '../lib/operations';
import { DEPLOY_OPERATION } from '../lib/deploy-op';
import { idempotency } from '../middleware/idempotency';
import { deploymentNeverRan, deployTrigger, visibleDeployments } from '../lib/push-decision';
import { currentAuditAgent } from '../lib/audit-context';
import { DeployFolderError, normalizeDeployFolder } from '../lib/deploy-folder';
import { assertHostsFree, environmentHost, HostConflictError } from '../lib/host-conflicts';

/**
 * One mutating deployment operation per project environment at a time (issue #23):
 * deploy, rollback, restart, scale and terminate share `lock:project:<id>:deploy:<envId>`.
 */
function deployLockKey(projectId: string, environmentId: string | null | undefined): string {
  return projectLockKey(projectId, 'deploy', environmentId || 'none');
}

async function lockDeployTarget(projectId: string, environmentId: string | null | undefined, holder: string, ttlMs = 60_000): Promise<LockHandle> {
  const key = deployLockKey(projectId, environmentId);
  const lock = await acquireLock(key, { holder, ttlMs });
  if (!lock) throw new LockBusyError(key, await getLockHolder(key));
  return lock;
}

function sendError(res: Response, err: any) {
  if (err instanceof LockBusyError) return res.status(409).json(lockBusyBody(err));
  if (err instanceof HostConflictError) return res.status(409).json({ error: err.message, code: err.code, conflicts: err.conflicts });
  return res.status(400).json({ error: err.message });
}

/**
 * Metadata a rollback copies from the deployment it returns to: not the per-run fields (Grafana
 * annotation, operation, Argo CD outcome and the sync-history markers of recorded Argo CD syncs).
 */
export function rollbackMetadata(metadata: Record<string, unknown> | null | undefined): Record<string, unknown> {
  const {
    grafanaAnnotationId: _annotation, operationId: _operation,
    source: _source, argoSyncKey: _key, argo: _argo, argoApp: _app, argoMessage: _message, automated: _automated,
    initiatedBy: _initiatedBy, syncStartedAt: _started, syncPhase: _phase,
    error: _error, failureReasons: _reasons, failureSummary: _summary,
    trigger: _trigger, triggeredVia: _via, imageChanged: _imageChanged,
    ...rest
  } = metadata || {};
  return rest;
}

/** The environment's deployment history (newest first), for current-release and rollback decisions. */
async function environmentHistory(projectId: string, environmentId: string): Promise<Deployment[]> {
  const ds = await getDb();
  return ds.getRepository(Deployment).find({ where: { projectId, environmentId }, order: { createdAt: 'DESC' }, take: 500 });
}

const router = Router();

router.get('/deployments/:projectId', expressAuthenticate, async (req: Request, res: Response) => {
  try {
    const ds = await getDb();
    const access = await requireProjectAccess(req as AuthenticatedRequest, req.params.projectId, ProjectAccessRole.VIEWER);
    if (access.ok === false) return res.status(access.status).json({ error: access.error });
    const deployments = await ds.getRepository(Deployment).find({
      where: { projectId: req.params.projectId },
      order: { createdAt: 'DESC' },
    });
    // Pushes that started nothing are hidden unless asked for (?includeSkipped=true).
    const includeSkipped = ['true', '1'].includes(String(req.query.includeSkipped || '').toLowerCase());
    return res.json(visibleDeployments(deployments, includeSkipped));
  } catch (err: any) {
    return res.status(400).json({ error: err.message });
  }
});

router.post('/deploy', expressAuthenticate, expressRequireRole([UserRole.DEVOPS, UserRole.TECH_LEAD, UserRole.DEVELOPER]), idempotency('POST /deploy'), async (req: Request, res: Response) => {
  try {
    const body = req.body;
    const ds = await getDb();

    if (!body?.projectId) {
      return res.status(400).json({ error: 'projectId is required' });
    }
    if (!body?.environmentId && body.environmentName !== 'preview') {
      return res.status(400).json({ error: 'environmentId is required' });
    }

    const access = await requireProjectAccess(req as AuthenticatedRequest, String(body.projectId), ProjectAccessRole.DEVELOPER);
    if (access.ok === false) return res.status(access.status).json({ error: access.error });
    // Verify project and environment
    const project = await ds.getRepository(Project).findOne({ where: { id: body.projectId } });
    if (!project) return res.status(404).json({ error: 'Project not found' });
    if (project.isActive === false || project.deletedAt) return res.status(409).json({ error: 'This project is deleted or being deleted', code: 'project_deleting' });

    let env = body.environmentId
      ? await ds.getRepository(Environment).findOne({ where: { id: body.environmentId, projectId: project.id } })
      : null;
    if (!env) {
      // If it's a preview env, create on the fly
      if (body.environmentName === 'preview') {
        const previewRepo = ds.getRepository(Environment);
        const projectSlug = project.name.toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/--+/g, '-').replace(/^-|-$/g, '');
        const previewUrl = generatePreviewUrl(body.branch || 'preview', projectSlug, project.domain || process.env.DOMAIN || 'sslip.io', project.id);
        env = previewRepo.create({
          name: EnvironmentName.PREVIEW,
          namespace: previewNamespace(project.id),
          domain: previewUrl,
          projectId: project.id,
        });
        env = await previewRepo.save(env);
      } else {
        return res.status(404).json({ error: 'Environment not found' });
      }
    }

    if (env.name === EnvironmentName.PREVIEW && env.namespace === 'preview') {
      env.namespace = previewNamespace(project.id);
      await ds.getRepository(Environment).save(env);
    }
    if (env.name !== EnvironmentName.PREVIEW) await assertDedicatedNamespace(env);

    // The folder the form named becomes the environment's deploy folder (lib/deploy-folder.ts).
    let deployFolder: string | null;
    try {
      deployFolder = normalizeDeployFolder(body.gitPath);
    } catch (err: any) {
      if (err instanceof DeployFolderError) return res.status(400).json({ error: err.message, code: 'invalid_deploy_folder' });
      throw err;
    }
    // A host another environment or project already routes: refuse with its owner (409).
    await assertHostsFree({ projectId: project.id, environmentId: env.id, hosts: [environmentHost(env, project)] });

    const revision = await projectRevision(project, body.gitRevision, body.branch);
    releaseVersion({ commitSha: body.commitSha, imageTag: body.imageTag || 'latest' });
    const clickupTaskId = body.branch ? extractTaskId(body.branch) : null;

    // Concurrent deploys of the same project environment: the second one gets 409.
    const operationId = newOperationId();
    const lockKey = deployLockKey(project.id, env.id);
    const lock = await lockDeployTarget(project.id, env.id, operationId);
    let handedOff = false;
    try {
      if (deployFolder && deployFolder !== env.deployFolder) {
        const previousFolder = env.deployFolder ?? null;
        env.deployFolder = deployFolder;
        await ds.getRepository(Environment).save(env);
        await logAudit({
          userId: (req as AuthenticatedRequest).user?.id,
          action: 'environment.deploy_folder_changed',
          targetType: 'Environment',
          targetId: env.id,
          metadata: { projectId: project.id, from: previousFolder, to: deployFolder, via: 'deploy' },
          ip: req.ip,
        });
      }
      const trigger = deployTrigger(req as AuthenticatedRequest, currentAuditAgent()?.agent);
      const deployment = ds.getRepository(Deployment).create({
        projectId: body.projectId,
        environmentId: env.id,
        version: body.version || '1.0.0',
        branch: revision,
        commitSha: body.commitSha || 'unknown',
        imageTag: body.imageTag || 'latest',
        status: DeploymentStatus.PENDING,
        deployedById: (req as AuthenticatedRequest).user?.id,
        clickupTaskId,
        previewUrl: env.name === EnvironmentName.PREVIEW ? `https://${env.domain}` : null,
        metadata: {
          previewNamespace: env.name === EnvironmentName.PREVIEW ? previewNamespace(project.id) : undefined,
          previewResourceName: env.name === EnvironmentName.PREVIEW ? previewResourceName(project.id, revision) : undefined,
          gitPath: deployFolder || env.deployFolder || undefined,
          pullFromGit: body.pullFromGit !== false,
          domain: project.domain || undefined,
          // "Deployed by CI" in the history for deploys from agent/SDK tokens.
          ...(trigger.trigger === 'portal' ? {} : { trigger: trigger.trigger, ...(trigger.via ? { triggeredVia: String(trigger.via).slice(0, 100) } : {}) }),
        },
      });
      const saved = await ds.getRepository(Deployment).save(deployment);

      await logAudit({
        userId: (req as AuthenticatedRequest).user?.id,
        action: 'deployment.created',
        targetType: 'Deployment',
        targetId: saved.id,
        metadata: { projectId: body.projectId, environmentId: env.id, version: body.version },
        ip: req.ip,
      });

      // Step-logged background deploy (lib/deploy-op.ts); the runner owns and releases the lock.
      await createOperation(DEPLOY_OPERATION, {
        id: operationId,
        projectId: project.id,
        lockKey,
        input: { deploymentId: saved.id, environmentId: env.id, gitPath: deployFolder || undefined },
        state: { deploymentId: saved.id },
        createdById: (req as AuthenticatedRequest).user?.id ?? null,
      });
      handedOff = true;
      setImmediate(() => {
        runOperation(operationId, { lock }).catch((err) => {
          console.error('[deploy-bg] Background deploy error:', err?.message || err);
        });
      });

      return res.status(201).json({ ...saved, operationId });
    } finally {
      if (!handedOff) await lock.release();
    }
  } catch (err: any) {
    return sendError(res, err);
  }
});

router.post('/rollback', expressAuthenticate, expressRequireRole([UserRole.DEVOPS, UserRole.TECH_LEAD]), idempotency('POST /rollback'), async (req: Request, res: Response) => {
  try {
    const body = req.body;
    if (!body?.deploymentId) {
      return res.status(400).json({ error: 'deploymentId is required' });
    }
    const ds = await getDb();
    const repo = ds.getRepository(Deployment);

    const current = await repo.findOne({ where: { id: body.deploymentId } });
    if (!current) {
      return res.status(404).json({ error: 'Deployment not found' });
    }

    const access = await requireProjectAccess(req as AuthenticatedRequest, current.projectId, ProjectAccessRole.DEVOPS);
    if (access.ok === false) return res.status(access.status).json({ error: access.error });
    const env = await ds.getRepository(Environment).findOne({ where: { id: current.environmentId, projectId: current.projectId } });
    if (!env) return res.status(404).json({ error: 'Deployment environment not found' });

    const operationId = newOperationId();
    const lock = await lockDeployTarget(current.projectId, current.environmentId, operationId);
    let handedOff = false;
    try {
      if (typeof body.reason !== 'string' || !body.reason.trim() || body.reason.length > 1000) {
        return res.status(400).json({ error: 'A rollback reason (1-1000 characters) is required' });
      }
      // Re-read under the environment lock; stale portal actions cannot roll back a newer release.
      const history = await environmentHistory(current.projectId, current.environmentId!);
      const latest = currentDeployment(history);
      if (!latest || latest.id !== current.id) return res.status(409).json({ error: 'Only the current successful deployment can be rolled back' });
      // Not a release that was rolled back, nor the one running now (a second rollback goes further back).
      const previous = rollbackTarget(history, latest);
      if (!previous) return res.status(409).json({ error: 'No earlier release to roll back to' });
      if (!hasPinnedRevision(previous)) {
        return res.status(409).json({ error: 'The earlier release has no recorded commit, so it cannot be restored exactly. Deploy a branch or commit instead.', code: 'rollback_target_unpinned' });
      }
      const previousMetadata = rollbackMetadata(previous.metadata);
      const saved = await repo.save(repo.create({
        projectId: current.projectId, environmentId: current.environmentId,
        version: previous.version, branch: previous.branch, commitSha: previous.commitSha,
        imageTag: previous.imageTag, status: DeploymentStatus.PENDING,
        deployedById: (req as AuthenticatedRequest).user?.id,
        metadata: { ...previousMetadata, rollbackFrom: current.id, rollbackTarget: previous.id, rollbackReason: body.reason.trim() },
      }));
      await createOperation(DEPLOY_OPERATION, {
        id: operationId, projectId: current.projectId,
        lockKey: deployLockKey(current.projectId, current.environmentId),
        input: { deploymentId: saved.id, environmentId: current.environmentId },
        state: { deploymentId: saved.id }, createdById: (req as AuthenticatedRequest).user?.id ?? null,
      });
      handedOff = true;
      setImmediate(() => runOperation(operationId, { lock }).catch(err => console.error('[rollback]', err.message)));
      await logAudit({ userId: (req as AuthenticatedRequest).user?.id, action: 'deployment.rollback_requested', targetType: 'Deployment', targetId: current.id,
        metadata: { rollbackDeploymentId: saved.id, targetDeploymentId: previous.id, reason: body.reason.trim() }, ip: req.ip });
      return res.status(201).json({ newDeployment: saved, operationId });
    } finally {
      if (!handedOff) await lock.release();
    }
  } catch (err: any) {
    return sendError(res, err);
  }
});

router.post('/deployments/:id/restart', expressAuthenticate, expressRequireRole([UserRole.DEVOPS]), idempotency('POST /deployments/:id/restart'), async (req: Request, res: Response) => {
  try {
    const ds = await getDb();
    const repo = ds.getRepository(Deployment);
    const deployment = await repo.findOne({ where: { id: req.params.id } });
    if (!deployment) return res.status(404).json({ error: 'Deployment not found' });
    const access = await requireProjectAccess(req as AuthenticatedRequest, deployment.projectId, ProjectAccessRole.DEVOPS);
    if (access.ok === false) return res.status(access.status).json({ error: access.error });
    // A record that never ran has no workload or image to restart (and must not turn into "deployed").
    if (deploymentNeverRan(deployment)) return res.status(409).json({ error: 'This deployment never ran, so there is nothing to restart' });

    const lock = await lockDeployTarget(deployment.projectId, deployment.environmentId, `restart:${newOperationId()}`);
    try {
      // Restart restarts what runs now: the environment's current release, whichever row was
      // clicked. It never changes a status (an old row must not become "deployed").
      const target = deployment.environmentId
        ? currentDeployment(await environmentHistory(deployment.projectId, deployment.environmentId))
        : deployment;
      if (!target) return res.status(409).json({ error: 'Nothing is running in this environment, so there is nothing to restart' });
      await controlDeployment(target, 'restart');
      target.metadata = { ...(target.metadata || {}), lastRestartAt: new Date().toISOString() };
      await repo.update(target.id, { metadata: target.metadata } as any);
      await logAudit({
        userId: (req as AuthenticatedRequest).user?.id,
        action: 'deployment.restarted',
        targetType: 'Deployment',
        targetId: target.id,
        metadata: { environmentId: target.environmentId, requestedFor: deployment.id },
        ip: req.ip,
      });

      return res.json({ message: 'Restart triggered', deployment: target });
    } finally {
      await lock.release();
    }
  } catch (err: any) {
    return sendError(res, err);
  }
});

router.patch('/deployments/:id/scale', expressAuthenticate, expressRequireRole([UserRole.DEVOPS]), idempotency('PATCH /deployments/:id/scale'), async (req: Request, res: Response) => {
  try {
    const body = req.body;
    const ds = await getDb();
    const repo = ds.getRepository(Deployment);
    const dep = await repo.findOne({ where: { id: req.params.id } });
    if (!dep) return res.status(404).json({ error: 'Deployment not found' });
    const access = await requireProjectAccess(req as AuthenticatedRequest, dep.projectId, ProjectAccessRole.DEVOPS);
    if (access.ok === false) return res.status(access.status).json({ error: access.error });

    if (!Number.isInteger(body.replicas) || body.replicas < 0 || body.replicas > 1000) return res.status(400).json({ error: 'replicas must be an integer between 0 and 1000' });

    const lock = await lockDeployTarget(dep.projectId, dep.environmentId, `scale:${newOperationId()}`);
    try {
      await controlDeployment(dep, 'scale', body.replicas);
      dep.metadata = { ...(dep.metadata || {}), replicas: body.replicas };
      await repo.save(dep);

      await logAudit({
        userId: (req as AuthenticatedRequest).user?.id,
        action: 'deployment.scaled',
        targetType: 'Deployment',
        targetId: dep.id,
        metadata: { replicas: body.replicas },
        ip: req.ip,
      });

      return res.json(dep);
    } finally {
      await lock.release();
    }
  } catch (err: any) {
    return sendError(res, err);
  }
});

router.post('/deployments/:id/terminate', expressAuthenticate, expressRequireRole([UserRole.DEVOPS, UserRole.TECH_LEAD, UserRole.DEVELOPER]), idempotency('POST /deployments/:id/terminate'), async (req: Request, res: Response) => {
  try {
    const ds = await getDb();
    const repo = ds.getRepository(Deployment);
    const dep = await repo.findOne({ where: { id: req.params.id } });
    if (!dep) return res.status(404).json({ error: 'Deployment not found' });
    const access = await requireProjectAccess(req as AuthenticatedRequest, dep.projectId, ProjectAccessRole.DEVELOPER);
    if (access.ok === false) return res.status(access.status).json({ error: access.error });

    const lock = await lockDeployTarget(dep.projectId, dep.environmentId, `terminate:${newOperationId()}`);
    try {
      await controlDeployment(dep, 'terminate');
      dep.status = DeploymentStatus.TERMINATED;
      dep.terminatedAt = new Date();
      await repo.save(dep);

      await logAudit({
        userId: (req as AuthenticatedRequest).user?.id,
        action: 'deployment.terminated',
        targetType: 'Deployment',
        targetId: dep.id,
        ip: req.ip,
      });

      return res.json(dep);
    } finally {
      await lock.release();
    }
  } catch (err: any) {
    return sendError(res, err);
  }
});

async function controlDeployment(dep: Deployment, operation: 'restart' | 'scale' | 'terminate', replicas?: number): Promise<void> {
  if (dep.metadata?.previewResourceName) {
    if (operation !== 'terminate') throw new Error('Preview restart and scale are not supported');
    if (!await terminateK8sPreview(dep.branch, dep.projectId, String(dep.metadata.previewResourceName), (dep.metadata as any)?.previewNamespace)) throw new Error('Preview termination failed');
    return;
  }
  const ds = await getDb();
  const env = await ds.getRepository(Environment).findOne({ where: { id: dep.environmentId, projectId: dep.projectId } });
  if (!env) throw new Error('Deployment environment not found');
  if (operation === 'scale' && env.autoscaling?.enabled) throw new Error('Disable autoscaling before changing replicas manually');
  if (env.name === EnvironmentName.PREVIEW && !dep.metadata?.sourceBuild) {
    if (operation !== 'terminate') throw new Error('Preview restart and scale are not supported');
    if (!await terminateK8sPreview(dep.branch, dep.projectId, dep.metadata?.previewResourceName as string | undefined, (dep.metadata as any)?.previewNamespace)) throw new Error('Preview termination failed');
    return;
  }
  await assertDedicatedNamespace(env);
  if (dep.metadata?.sourceBuild) await operateProjectWorkloads(env.namespace, `source-${env.id}`, operation, replicas, true);
  else await operateProjectWorkloads(env.namespace, env.namespace, operation, replicas);
}

async function assertDedicatedNamespace(env: Environment): Promise<void> {
  const ds = await getDb();
  const environments = await ds.getRepository(Environment).find({ where: { namespace: env.namespace } });
  if (environments.some(other => other.namespace === env.namespace && other.projectId !== env.projectId)) {
    throw new Error('Namespace is shared with another project; administrator migration required');
  }
}

export default router;
