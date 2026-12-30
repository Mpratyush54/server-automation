import { explicitRevision, projectRevision } from '../lib/project-revision';
import { mapArgoStatus } from '../lib/argocd';
import { namespaceBaselineStatus } from '../lib/namespace-baseline';
import { baselineSettings, requestProjectEnvironmentBaselines } from '../lib/environment-baselines';
import { Router, Request, Response } from 'express';
import { getDb } from '../config/database';
import { Project, StackType } from '../entities/Project';
import { Environment, EnvironmentName } from '../entities/Environment';
import { SdkCredential, SDK_TOKEN_KINDS, isSdkTokenKind, normalizeSdkTokenKind } from '../entities/SdkCredential';
import { User } from '../entities/User';
import { ProjectMember, ProjectAccessRole } from '../entities/ProjectMember';
import { expressAuthenticate, expressRequireRole, requireRecentMfa, logAudit, AuthenticatedRequest } from '../middleware/auth';
import { ProjectDeleteConflict, deletionView, latestProjectDelete, startProjectDelete } from '../lib/project-delete';
import { LockBusyError, lockBusyBody } from '../lib/locks';
import { UserRole } from '../entities/User';
import { argoAppName } from '../lib/k8s';
import { fetchRepoBranches, fetchBranchCommits, fetchRepoReleases } from '../lib/git-remote';
import { assignedNamespace, assignedEnvHost } from '../lib/project-namespace';
import { hostsForProjectDomain, retargetManagedIngresses } from '../lib/environment-domain';
import { checkHosts } from '../lib/dns-check';
import { normalizeHost } from '../lib/host-conflicts';
import {
  listAccessibleProjectIds,
  ensureProjectOwner,
  requireProjectAccess,
  isGlobalProjectAdmin,
} from '../lib/project-access';
import { In } from 'typeorm';
import * as k8s from '@kubernetes/client-node';
import { v4 as uuidv4 } from 'uuid';
import { loadKubeConfig } from '../lib/kube-config';
import { requestTelemetryOriginsSync } from '../lib/telemetry-origins';
import { argoRepoUrl, requestRepoCredentialSync } from '../lib/argocd-repo-creds';
import { RepositoryInUseError, isRepositoryConflict, repositoryKey, setProjectRepository } from '../lib/repository-binding';
import { IsNull, Not } from 'typeorm';
import { deployerIds, listedDeployments } from '../lib/project-list';
import { gitlabHookUrl, requestGitlabHookSync } from '../lib/gitlab-webhook';

/** GitLab: register the push webhook for a newly linked repository (in the background, audited). */
function syncGitlabHook(req: Request, project: Project): void {
  const proto = (req.headers['x-forwarded-proto'] as string)?.split(',')[0]?.trim() || req.protocol || 'https';
  requestGitlabHookSync(project, gitlabHookUrl(req.get('host'), proto), (result) => {
    Promise.resolve(logAudit({
      userId: (req as AuthenticatedRequest).user?.id,
      action: result.ok ? 'cicd.webhook.registered' : 'cicd.webhook.failed',
      targetType: 'Project',
      targetId: project.id,
      metadata: { provider: 'gitlab', via: 'project-link', ...(result.ok ? { result: result.action } : { error: String(result.error).slice(0, 300) }) },
      ip: req.ip,
    })).catch(() => undefined);
  });
}

/** Unique violation of the active-name index (a concurrent create or rename won the name). */
function isProjectNameConflict(err: any): boolean {
  return err?.code === '23505' && err?.constraint === 'projects_name_active';
}

/** Rejects a repository that another active project already links (409 for the caller). */
async function assertRepositoryFree(url: unknown, exceptProjectId?: string): Promise<void> {
  const key = repositoryKey(typeof url === 'string' ? url : null);
  if (!key) return;
  const ds = await getDb();
  const where: any = { repositoryKey: key, isActive: true };
  if (exceptProjectId) where.id = Not(exceptProjectId);
  if (await ds.getRepository(Project).findOne({ where })) throw new RepositoryInUseError();
}

const router = Router();

router.get('/projects', expressAuthenticate, async (req: Request, res: Response) => {
  try {
    const ds = await getDb();
    const authReq = req as AuthenticatedRequest;
    if (authReq.agentToken && !(authReq.agentToken.scopes.includes('projects:read') || authReq.agentToken.scopes.includes('*'))) {
      return res.status(403).json({ error: 'Forbidden: Agent token missing projects:read scope' });
    }
    const ids = await listAccessibleProjectIds(authReq.user, authReq.agentToken);
    const repo = ds.getRepository(Project);
    // Deleted projects are left out; one still being deleted is listed with `deleting: true` so
    // its progress (or a failed delete to retry) stays reachable.
    const projects = ids === null
      ? await repo.find({ where: { deletedAt: IsNull() }, relations: ['environments', 'deployments'] })
      : ids.length === 0
        ? []
        : await repo.find({
            where: { id: In(ids), deletedAt: IsNull() },
            relations: ['environments', 'deployments'],
          });
    // Display names of the people who started the listed deployments (no emails).
    const namesById = new Map<string, string>();
    const userIds = deployerIds(projects);
    if (userIds.length) {
      try {
        const users = await ds.getRepository(User).find({ where: { id: In(userIds) }, select: { id: true, name: true } });
        for (const u of users || []) if (u?.id && u.name) namesById.set(u.id, u.name);
      } catch { /* names are optional */ }
    }
    return res.json(projects.map((p) => {
      const listed = { ...p, deployments: listedDeployments(p.deployments, namesById) };
      return p.isActive === false ? { ...listed, deleting: true } : listed;
    }));
  } catch (err: any) {
    return res.status(400).json({ error: err.message });
  }
});

router.post('/projects', expressAuthenticate, expressRequireRole([UserRole.ADMIN, UserRole.DEVOPS, UserRole.TECH_LEAD]), async (req: Request, res: Response) => {
  try {
    const body = req.body;
    const ds = await getDb();
    const userId = (req as AuthenticatedRequest).user?.id;

    if (body.name === undefined || body.name === null || String(body.name).trim() === '') {
      return res.status(400).json({ error: 'name is required' });
    }
    if (String(body.name).length > 100) {
      return res.status(400).json({ error: 'name must be at most 100 characters' });
    }
    if (!body.stack) {
      return res.status(400).json({ error: 'stack is required' });
    }
    const validStacks = Object.values(StackType);
    if (!validStacks.includes(body.stack)) {
      return res.status(400).json({ error: `stack must be one of: ${validStacks.join('|')}` });
    }

    // Deleted projects free their name; a project still being deleted keeps it until it is gone.
    const existing = await ds.getRepository(Project).findOne({ where: { name: body.name, deletedAt: IsNull() } });
    if (existing) {
      return existing.isActive
        ? res.status(409).json({ error: 'Project name already exists', code: 'project_name_taken' })
        : res.status(409).json({ error: 'A project with this name is still being deleted. Try again when it is gone.', code: 'project_name_deleting' });
    }

    if (body.repositoryUrl !== undefined && body.repositoryUrl !== null && typeof body.repositoryUrl !== 'string') {
      return res.status(400).json({ error: 'repositoryUrl must be a string' });
    }
    await assertRepositoryFree(body.repositoryUrl);
    const project = ds.getRepository(Project).create({
      id: uuidv4(),
      name: body.name,
      stack: body.stack,
      description: body.description,
      gitRevision: explicitRevision(body.gitRevision) || null,
      domain: body.domain,
      clickupListId: body.clickupListId,
      createdById: userId,
    });
    setProjectRepository(project, body.repositoryUrl);
    const saved = await ds.getRepository(Project).save(project);
    const baseDomain = body.domain || process.env.DOMAIN || 'example.com';

    const envRepo = ds.getRepository(Environment);
    const envNames = ['development', EnvironmentName.STAGING, EnvironmentName.PRODUCTION];
    for (const name of envNames) {
      const env = envRepo.create({
        name: name as any,
        namespace: assignedNamespace(saved.name, name, saved.id),
        domain: assignedEnvHost(saved.name, name, baseDomain, saved.id),
        projectId: saved.id,
      });
      await envRepo.save(env);
    }

    if (userId) {
      await ensureProjectOwner(saved.id, userId);
    }

    await logAudit({
      userId,
      action: 'project.created',
      targetType: 'Project',
      targetId: saved.id,
      ip: req.ip,
    });

    const withRelations = await ds.getRepository(Project).findOne({
      where: { id: saved.id },
      relations: ['environments', 'deployments'],
    });
    requestTelemetryOriginsSync(); // environment hosts are browser origins
    // Argo CD needs the GitHub App credential to clone a private repository.
    if (argoRepoUrl(saved.repositoryUrl)) requestRepoCredentialSync(saved);
    // GitLab sends pushes only after a project webhook exists: add it now.
    syncGitlabHook(req, saved);
    // Every environment gets its namespace baseline and Secrets now, not on its first deploy.
    requestProjectEnvironmentBaselines(saved.id);
    return res.status(201).json(withRelations || saved);
  } catch (err: any) {
    if (err instanceof RepositoryInUseError || isRepositoryConflict(err)) return res.status(409).json({ error: new RepositoryInUseError().message, code: 'repository_in_use' });
    if (isProjectNameConflict(err)) return res.status(409).json({ error: 'Project name already exists', code: 'project_name_taken' });
    return res.status(400).json({ error: err.message });
  }
});

router.get('/projects/:id', expressAuthenticate, async (req: Request, res: Response) => {
  try {
    const access = await requireProjectAccess(req as AuthenticatedRequest, req.params.id, ProjectAccessRole.VIEWER);
    if (access.ok === false) return res.status(access.status).json({ error: access.error });

    const ds = await getDb();
    const project = await ds.getRepository(Project).findOne({
      where: { id: req.params.id },
      relations: ['environments', 'deployments'],
    });
    if (!project) {
      return res.status(404).json({ error: 'Project not found' });
    }
    const namespaceBaselines = await Promise.all((project.environments || []).map(async env => {
      // The settings the baseline is applied with, including the project's ResourceQuota overrides.
      const settings = await baselineSettings(project.id, env.name).catch(() => undefined);
      return namespaceBaselineStatus(project.id, env, undefined, undefined, settings);
    }));
    return res.json({ ...project, namespaceBaselines });
  } catch (err: any) {
    return res.status(400).json({ error: err.message });
  }
});

router.put('/projects/:id', expressAuthenticate, async (req: Request, res: Response) => {
  try {
    const access = await requireProjectAccess(req as AuthenticatedRequest, req.params.id, ProjectAccessRole.DEVOPS);
    if (!access.ok) {
      const denied = access as { ok: false; status: number; error: string };
      return res.status(denied.status).json({ error: denied.error });
    }

    const body = req.body;
    if (body.namespace || body.environments?.some?.((e: any) => e.namespace)) {
      return res.status(400).json({
        error: 'Namespaces are assigned by the server and cannot be changed',
      });
    }

    const ds = await getDb();
    const repo = ds.getRepository(Project);

    const project = await repo.findOne({ where: { id: req.params.id }, relations: ['environments'] });
    if (!project) {
      return res.status(404).json({ error: 'Project not found' });
    }
    if (project.isActive === false || project.deletedAt) {
      return res.status(409).json({ error: 'This project is deleted or being deleted', code: 'project_deleting' });
    }

    if (body.gitRevision !== undefined) project.gitRevision = explicitRevision(body.gitRevision) || null;
    const previousRepositoryUrl = project.repositoryUrl;
    if (body.repositoryUrl !== undefined) {
      if (body.repositoryUrl !== null && typeof body.repositoryUrl !== 'string') return res.status(400).json({ error: 'repositoryUrl must be a string' });
      if (repositoryKey(body.repositoryUrl) !== repositoryKey(project.repositoryUrl)) {
        // While build-on-push is on, only a platform administrator may point builds at another repository.
        const user = (req as AuthenticatedRequest).user;
        const building = (project.environments || []).some(e => e.isActive && e.buildOnPush);
        if (building && (user?.role !== UserRole.ADMIN || (req as AuthenticatedRequest).agentToken)) {
          return res.status(403).json({ error: 'Only a platform administrator can change the repository while builds are enabled' });
        }
        await assertRepositoryFree(body.repositoryUrl, project.id);
      }
      if (body.repositoryUrl !== project.repositoryUrl) project.defaultBranch = null;
      setProjectRepository(project, body.repositoryUrl);
    }
    if (body.name !== undefined && body.name !== project.name) {
      if (typeof body.name !== 'string' || !body.name.trim() || body.name.length > 100) {
        return res.status(400).json({ error: 'name must be 1-100 characters' });
      }
      const taken = await repo.findOne({ where: { name: body.name, deletedAt: IsNull(), id: Not(project.id) } });
      if (taken) return res.status(409).json({ error: 'Project name already exists', code: 'project_name_taken' });
    }
    const allowedFields = ['name', 'stack', 'description', 'domain', 'clickupListId'];
    if (typeof body.domain === 'string') {
      const trimmed = body.domain.trim();
      if (trimmed && !normalizeHost(trimmed)) return res.status(400).json({ error: 'Enter a domain such as example.com.', code: 'invalid_domain' });
      body.domain = trimmed ? normalizeHost(trimmed) : null;
    }
    const domainChanged = body.domain !== undefined && body.domain !== project.domain;
    // DNS pre-check: every environment host the new domain produces must already resolve to the
    // cluster's ingress, or certificates stay pending. The caller confirms with confirmDns: true.
    if (domainChanged && body.domain && body.confirmDns !== true) {
      const planned = hostsForProjectDomain(project.environments || [], body.domain);
      if (planned.length) {
        const dns = await checkHosts(planned.map((p) => ({ host: p.host, label: p.environmentName })));
        if (dns.checked && !dns.ok) {
          return res.status(409).json({
            error: 'DNS for the new domain does not point to this server yet. Add the records below, or save anyway.',
            code: 'dns_not_ready',
            dns,
          });
        }
      }
    }
    for (const field of allowedFields) {
      if (body[field] !== undefined) {
        (project as any)[field] = body[field];
      }
    }

    const updated = await repo.save(project);

    if (domainChanged && updated.domain) {
      const envRepo = ds.getRepository(Environment);
      const envs = await envRepo.find({ where: { projectId: updated.id } });
      for (const env of envs) {
        // Re-assert server namespace + host (never accept client namespace). An environment with
        // a custom domain keeps it (lib/environment-domain.ts).
        env.namespace = env.namespace || assignedNamespace(updated.name, env.name, updated.id);
        if (env.customDomain) continue;
        const previousHost = env.domain;
        env.domain = `${env.namespace}.${updated.domain}`;
        await envRepo.save(env);
        // Cairn-managed Ingresses follow now instead of on the next deploy.
        if (env.name !== EnvironmentName.PREVIEW && previousHost && previousHost !== env.domain) {
          retargetManagedIngresses(env.namespace, previousHost, env.domain)
            .catch((err) => console.warn(`[projects] Ingress host not moved for ${env.namespace}: ${err?.message || err}`));
        }
      }
    }

    await logAudit({
      userId: (req as AuthenticatedRequest).user?.id,
      action: 'project.updated',
      targetType: 'Project',
      targetId: updated.id,
      ...(domainChanged ? { metadata: { domain: updated.domain, dnsConfirmed: body.confirmDns === true } } : {}),
      ip: req.ip,
    });

    requestTelemetryOriginsSync(); // the domain may have changed
    // Linked, relinked or unlinked: add, move or remove the Argo CD repository credential.
    if (updated.repositoryUrl !== previousRepositoryUrl && (argoRepoUrl(previousRepositoryUrl) || argoRepoUrl(updated.repositoryUrl))) {
      requestRepoCredentialSync(updated);
    }
    if (updated.repositoryUrl && updated.repositoryUrl !== previousRepositoryUrl) syncGitlabHook(req, updated);
    const fresh = await repo.findOne({ where: { id: updated.id }, relations: ['environments', 'deployments'] });
    return res.json(fresh || updated);
  } catch (err: any) {
    if (err instanceof RepositoryInUseError || isRepositoryConflict(err)) return res.status(409).json({ error: new RepositoryInUseError().message, code: 'repository_in_use' });
    if (isProjectNameConflict(err)) return res.status(409).json({ error: 'Project name already exists', code: 'project_name_taken' });
    return res.status(400).json({ error: err.message });
  }
});

/**
 * DELETE /projects/:id — really delete a project (lib/project-delete.ts): back up its
 * databases, then remove its apps, namespaces, monitoring, credentials and data, and free its
 * name. Body: { confirmName: "<exact project name>", deleteDatabases?: boolean }.
 * Needs the devops role, project owner access and a recent MFA step-up. Runs in the
 * background (202 + operationId); calling it again after a failure retries from where it stopped.
 */
router.delete('/projects/:id', expressAuthenticate, expressRequireRole([UserRole.DEVOPS]), requireRecentMfa(), async (req: Request, res: Response) => {
  try {
    const authReq = req as AuthenticatedRequest;
    const access = await requireProjectAccess(authReq, req.params.id, ProjectAccessRole.OWNER);
    if (access.ok === false) return res.status(access.status).json({ error: access.error });
    const ds = await getDb();
    const project = await ds.getRepository(Project).findOne({ where: { id: req.params.id } });
    if (!project) {
      return res.status(404).json({ error: 'Project not found' });
    }
    const { confirmName, deleteDatabases } = req.body || {};
    if (typeof confirmName !== 'string' || confirmName !== project.name) {
      return res.status(400).json({ error: 'Type the exact project name to confirm', code: 'confirm_name_mismatch' });
    }
    if (deleteDatabases !== undefined && typeof deleteDatabases !== 'boolean') {
      return res.status(400).json({ error: 'deleteDatabases must be true or false' });
    }
    const started = await startProjectDelete({ project, deleteDatabases: deleteDatabases === true, actorUserId: authReq.user?.id ?? null });
    return res.status(202).json({
      operationId: started.operationId,
      status: 'running',
      resumed: started.resumed,
      alreadyRunning: started.alreadyRunning,
      message: started.alreadyRunning ? 'This project is already being deleted' : 'Deleting the project',
    });
  } catch (err: any) {
    if (err instanceof ProjectDeleteConflict) return res.status(err.status).json({ error: err.message, code: err.code });
    if (err instanceof LockBusyError) return res.status(409).json(lockBusyBody(err));
    return res.status(400).json({ error: err.message });
  }
});

/** GET /projects/:id/deletion — progress of the project's deletion (per step), or status "none". */
router.get('/projects/:id/deletion', expressAuthenticate, async (req: Request, res: Response) => {
  try {
    const access = await requireProjectAccess(req as AuthenticatedRequest, req.params.id, ProjectAccessRole.VIEWER);
    if (access.ok === false) return res.status(access.status).json({ error: access.error });
    return res.json(deletionView(await latestProjectDelete(req.params.id)));
  } catch (err: any) {
    return res.status(400).json({ error: err.message });
  }
});

router.get('/projects/:projectId/tokens', expressAuthenticate, async (req: Request, res: Response) => {
  try {
    const access = await requireProjectAccess(req as AuthenticatedRequest, req.params.projectId, ProjectAccessRole.DEVOPS);
    if (access.ok === false) return res.status(access.status).json({ error: access.error });
    const ds = await getDb();
    const tokens = await ds.getRepository(SdkCredential).find({
      where: { projectId: req.params.projectId },
      order: { createdAt: 'DESC' }
    });
    // Mask tokens before returning
    const maskedTokens = tokens.map(t => ({
      id: t.id,
      name: t.name,
      token: `${t.token.substring(0, 14)}...${t.token.substring(t.token.length - 4)}`,
      kind: normalizeSdkTokenKind(t.kind),
      status: t.status,
      // Platform-managed cairn-sdk token of one environment (lib/env-secrets.ts).
      environmentId: t.environmentId ?? null,
      managed: t.managed === true,
      createdAt: t.createdAt
    }));
    return res.json(maskedTokens);
  } catch (err: any) {
    return res.status(400).json({ error: err.message });
  }
});

router.post('/projects/:projectId/tokens', expressAuthenticate, expressRequireRole([UserRole.DEVOPS, UserRole.TECH_LEAD]), async (req: Request, res: Response) => {
  try {
    const access = await requireProjectAccess(req as AuthenticatedRequest, req.params.projectId, ProjectAccessRole.DEVOPS);
    if (access.ok === false) return res.status(access.status).json({ error: access.error });
    const { name } = req.body || {};
    if (!name || typeof name !== 'string') return res.status(400).json({ error: 'Token name is required' });
    // Default `server` keeps existing clients working; `browser` tokens are ingest-only.
    const kind = req.body?.kind === undefined || req.body?.kind === null || req.body?.kind === '' ? 'server' : req.body.kind;
    if (!isSdkTokenKind(kind)) {
      return res.status(400).json({ error: `kind must be one of: ${SDK_TOKEN_KINDS.join(', ')}` });
    }

    const ds = await getDb();
    const project = await ds.getRepository(Project).findOne({ where: { id: req.params.projectId } });
    if (!project) return res.status(404).json({ error: 'Project not found' });

    // Generate secure token key
    const rawToken = `sdk_live_${uuidv4().replace(/-/g, '')}`;

    const credential = ds.getRepository(SdkCredential).create({
      projectId: project.id,
      name,
      token: rawToken,
      kind,
      status: 'active'
    });
    
    const saved = await ds.getRepository(SdkCredential).save(credential);

    await logAudit({
      userId: (req as AuthenticatedRequest).user?.id,
      action: 'sdk_token.created',
      targetType: 'SdkCredential',
      targetId: saved.id,
      metadata: { kind },
      ip: req.ip,
    });

    // Return the plaintext token only this once!
    return res.status(201).json({
      id: saved.id,
      name: saved.name,
      token: rawToken, // Return plaintext so developer can copy it
      kind,
      status: saved.status,
      createdAt: saved.createdAt
    });
  } catch (err: any) {
    return res.status(400).json({ error: err.message });
  }
});

// Same platform roles as token creation: whoever can mint an SDK token can revoke it.
router.delete('/projects/:projectId/tokens/:tokenId', expressAuthenticate, expressRequireRole([UserRole.DEVOPS, UserRole.TECH_LEAD]), async (req: Request, res: Response) => {
  try {
    const access = await requireProjectAccess(req as AuthenticatedRequest, req.params.projectId, ProjectAccessRole.DEVOPS);
    if (access.ok === false) return res.status(access.status).json({ error: access.error });
    const ds = await getDb();
    const token = await ds.getRepository(SdkCredential).findOne({
      where: { id: req.params.tokenId, projectId: req.params.projectId }
    });
    if (!token) return res.status(404).json({ error: 'SDK Token not found' });

    await ds.getRepository(SdkCredential).remove(token);

    await logAudit({
      userId: (req as AuthenticatedRequest).user?.id,
      action: 'sdk_token.deleted',
      targetType: 'SdkCredential',
      targetId: req.params.tokenId,
      ip: req.ip,
    });

    return res.json({ success: true, message: 'SDK Token revoked' });
  } catch (err: any) {
    return res.status(400).json({ error: err.message });
  }
});

router.get('/projects/:projectId/argocd-status', expressAuthenticate, async (req: Request, res: Response) => {
  try {
    const access = await requireProjectAccess(req as AuthenticatedRequest, req.params.projectId, ProjectAccessRole.VIEWER);
    if (access.ok === false) return res.status(access.status).json({ error: access.error });
    const ds = await getDb();
    const project = await ds.getRepository(Project).findOne({
      where: { id: req.params.projectId },
      relations: ['environments'],
    });
    if (!project) return res.status(404).json({ error: 'Project not found' });

    // No ?env=: production, else the first environment (a project rarely has one named development).
    const names = (project.environments || []).map(e => String(e.name));
    const envHint = String(req.query.env || (names.includes('production') ? 'production' : names[0] || ''));
    const env = project.environments?.find(e => String(e.name) === envHint);
    if (!env) return res.status(404).json({ error: 'Environment not found' });
    const appName = env.namespace || argoAppName(project.name, envHint, project.id);

    const kc = new k8s.KubeConfig();
    try {
      loadKubeConfig(kc);
      const customApi = kc.makeApiClient(k8s.CustomObjectsApi);

      const appResponse: any = await customApi.getNamespacedCustomObject({
        group: 'argoproj.io',
        version: 'v1alpha1',
        namespace: 'argocd',
        plural: 'applications',
        name: appName
      });
      
      const app = appResponse.body || appResponse;
      return res.json({
        connected: true, appName, repositoryUrl: project.repositoryUrl, domain: project.domain,
        defaultBranch: project.defaultBranch, configuredRevision: project.gitRevision,
        ...mapArgoStatus(app),
      });
    } catch (err: any) {
      return res.json({
        connected: false,
        appName,
        repositoryUrl: project.repositoryUrl,
        domain: project.domain,
        error: `Could not reach ArgoCD app '${appName}': ${err.message}`,
        syncStatus: 'Offline',
        healthStatus: 'Unknown'
      });
    }
  } catch (err: any) {
    return res.status(400).json({ error: err.message });
  }
});

/** List branches (+ tip SHAs) from the project's GitHub/GitLab repository. */
router.get('/projects/:projectId/git/branches', expressAuthenticate, async (req: Request, res: Response) => {
  try {
    const access = await requireProjectAccess(req as AuthenticatedRequest, req.params.projectId, ProjectAccessRole.VIEWER);
    if (access.ok === false) return res.status(access.status).json({ error: access.error });
    const ds = await getDb();
    const project = await ds.getRepository(Project).findOne({ where: { id: req.params.projectId } });
    if (!project) return res.status(404).json({ error: 'Project not found' });
    // #155: projects without a repo must not hit the provider (anonymous rate limits → 400).
    const repositoryUrl = (project.repositoryUrl || '').trim();
    if (!repositoryUrl) {
      return res.json({
        repositoryUrl: null,
        defaultBranch: project.defaultBranch || 'HEAD',
        branches: [],
        provider: null,
        ownerRepo: null,
      });
    }
    const data = await fetchRepoBranches(repositoryUrl);
    return res.json({
      repositoryUrl,
      ...data,
    });
  } catch (err: any) {
    const msg = String(err?.message || err);
    if (/rate.?limit/i.test(msg)) {
      res.setHeader('Retry-After', '60');
      return res.status(429).json({ error: msg });
    }
    return res.status(400).json({ error: msg });
  }
});

/** List recent commits for a branch from the project's Git repository. */
router.get('/projects/:projectId/git/commits', expressAuthenticate, async (req: Request, res: Response) => {
  try {
    const access = await requireProjectAccess(req as AuthenticatedRequest, req.params.projectId, ProjectAccessRole.VIEWER);
    if (access.ok === false) return res.status(access.status).json({ error: access.error });
    const ds = await getDb();
    const project = await ds.getRepository(Project).findOne({ where: { id: req.params.projectId } });
    if (!project) return res.status(404).json({ error: 'Project not found' });
    if (!project.repositoryUrl) {
      return res.status(400).json({ error: 'Project has no repositoryUrl — set a GitHub/GitLab URL first' });
    }
    const branch = String(req.query.branch || await projectRevision(project));
    const limit = Math.min(parseInt(String(req.query.limit || '20'), 10) || 20, 50);
    const commits = await fetchBranchCommits(project.repositoryUrl, branch, limit);
    return res.json({
      repositoryUrl: project.repositoryUrl,
      branch,
      commits,
    });
  } catch (err: any) {
    return res.status(400).json({ error: err.message });
  }
});

/** List GitHub/GitLab releases so the UI can offer one-click update. */
router.get('/projects/:projectId/git/releases', expressAuthenticate, async (req: Request, res: Response) => {
  try {
    const access = await requireProjectAccess(req as AuthenticatedRequest, req.params.projectId, ProjectAccessRole.VIEWER);
    if (access.ok === false) return res.status(access.status).json({ error: access.error });
    const ds = await getDb();
    const project = await ds.getRepository(Project).findOne({
      where: { id: req.params.projectId },
      relations: ['deployments'],
    });
    if (!project) return res.status(404).json({ error: 'Project not found' });
    if (!project.repositoryUrl) {
      return res.status(400).json({ error: 'Project has no repositoryUrl — set a GitHub/GitLab URL first' });
    }
    const limit = Math.min(parseInt(String(req.query.limit || '10'), 10) || 10, 30);
    const releases = await fetchRepoReleases(project.repositoryUrl, limit);
    const latestDeployed = (project.deployments || [])
      .slice()
      .sort((a: any, b: any) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())
      .find((d: any) => ['deployed', 'active'].includes(String(d.status)));
    const currentVersion = latestDeployed?.version || latestDeployed?.imageTag || null;
    const currentTag = latestDeployed?.imageTag || latestDeployed?.version || null;
    const latestRelease = releases.find((r) => !r.prerelease) || releases[0] || null;
    const updateAvailable = !!(
      latestRelease &&
      currentTag &&
      latestRelease.tag !== currentTag &&
      latestRelease.tag !== `v${currentTag}` &&
      latestRelease.tag.replace(/^v/, '') !== String(currentTag).replace(/^v/, '')
    );

    return res.json({
      repositoryUrl: project.repositoryUrl,
      currentVersion,
      currentTag,
      updateAvailable,
      latestRelease,
      releases,
    });
  } catch (err: any) {
    return res.status(400).json({ error: err.message });
  }
});

// ─── Project-level access (members) ─────────────────────────────────────────

router.get('/projects/:id/members', expressAuthenticate, async (req: Request, res: Response) => {
  try {
    const access = await requireProjectAccess(req as AuthenticatedRequest, req.params.id, ProjectAccessRole.VIEWER);
    if (access.ok === false && !isGlobalProjectAdmin((req as AuthenticatedRequest).user)) {
      return res.status(access.status).json({ error: access.error });
    }
    const ds = await getDb();
    const members = await ds.getRepository(ProjectMember).find({
      where: { projectId: req.params.id },
      order: { createdAt: 'ASC' as any },
    });
    const users = members.length
      ? await ds.getRepository(User).find({ where: { id: In(members.map((m) => m.userId)) } })
      : [];
    const byId = new Map(users.map((u) => [u.id, u]));
    return res.json(members.map((m) => {
      const u = byId.get(m.userId);
      return {
        id: m.id,
        projectId: m.projectId,
        userId: m.userId,
        role: m.role,
        grantedById: m.grantedById,
        createdAt: m.createdAt,
        user: u
          ? { id: u.id, name: u.name, email: u.email, username: u.username, platformRole: u.role }
          : null,
      };
    }));
  } catch (err: any) {
    return res.status(400).json({ error: err.message });
  }
});

const LAST_OWNER_MESSAGE = 'A project needs at least one owner. Make someone else an owner first.';

/** True when the change would leave the project with no owner (the member is its only owner). */
async function demotesLastOwner(
  memberRepo: { count: (opts: any) => Promise<number> },
  member: ProjectMember,
  newRole: ProjectAccessRole,
): Promise<boolean> {
  if (member.role !== ProjectAccessRole.OWNER || newRole === ProjectAccessRole.OWNER) return false;
  const owners = await memberRepo.count({ where: { projectId: member.projectId, role: ProjectAccessRole.OWNER } });
  return owners <= 1;
}

router.post('/projects/:id/members', expressAuthenticate, async (req: Request, res: Response) => {
  try {
    const access = await requireProjectAccess(req as AuthenticatedRequest, req.params.id, ProjectAccessRole.OWNER);
    const user = (req as AuthenticatedRequest).user;
    if (access.ok === false && !isGlobalProjectAdmin(user)) {
      return res.status(access.status).json({
        error: access.error || 'Forbidden: only project owners (or platform admin/devops) can grant access',
      });
    }

    const { userId, email, role } = req.body || {};
    const accessRole = (role as ProjectAccessRole) || ProjectAccessRole.VIEWER;
    if (!Object.values(ProjectAccessRole).includes(accessRole)) {
      return res.status(400).json({ error: `Invalid role. Allowed: ${Object.values(ProjectAccessRole).join(', ')}` });
    }

    const ds = await getDb();
    const userRepo = ds.getRepository(User);
    let target = userId ? await userRepo.findOne({ where: { id: userId } }) : null;
    if (!target && email) {
      target = await userRepo.findOne({ where: { email } });
    }
    if (!target) {
      return res.status(404).json({ error: 'User not found — create the user first, then grant project access' });
    }

    const memberRepo = ds.getRepository(ProjectMember);
    let member = await memberRepo.findOne({ where: { projectId: req.params.id, userId: target.id } });
    if (member) {
      if (await demotesLastOwner(memberRepo, member, accessRole)) {
        return res.status(400).json({ error: LAST_OWNER_MESSAGE, code: 'last_owner' });
      }
      member.role = accessRole;
      member.grantedById = user?.id || null;
      member = await memberRepo.save(member);
    } else {
      member = await memberRepo.save(memberRepo.create({
        projectId: req.params.id,
        userId: target.id,
        role: accessRole,
        grantedById: user?.id || null,
      }));
    }

    await logAudit({
      userId: user?.id,
      action: 'project.member.granted',
      targetType: 'Project',
      targetId: req.params.id,
      metadata: { memberUserId: target.id, role: accessRole },
      ip: req.ip,
    });

    return res.status(201).json({
      id: member.id,
      projectId: member.projectId,
      userId: member.userId,
      role: member.role,
      user: { id: target.id, name: target.name, email: target.email, username: target.username },
    });
  } catch (err: any) {
    return res.status(400).json({ error: err.message });
  }
});

router.put('/projects/:id/members/:memberId', expressAuthenticate, async (req: Request, res: Response) => {
  try {
    const access = await requireProjectAccess(req as AuthenticatedRequest, req.params.id, ProjectAccessRole.OWNER);
    const user = (req as AuthenticatedRequest).user;
    if (access.ok === false && !isGlobalProjectAdmin(user)) {
      return res.status(access.status).json({ error: access.error });
    }
    const { role } = req.body || {};
    if (!Object.values(ProjectAccessRole).includes(role)) {
      return res.status(400).json({ error: `Invalid role. Allowed: ${Object.values(ProjectAccessRole).join(', ')}` });
    }
    const ds = await getDb();
    const memberRepo = ds.getRepository(ProjectMember);
    const member = await memberRepo.findOne({ where: { id: req.params.memberId, projectId: req.params.id } });
    if (!member) return res.status(404).json({ error: 'Membership not found' });
    if (await demotesLastOwner(memberRepo, member, role)) {
      return res.status(400).json({ error: LAST_OWNER_MESSAGE, code: 'last_owner' });
    }
    member.role = role;
    member.grantedById = user?.id || null;
    await memberRepo.save(member);
    return res.json(member);
  } catch (err: any) {
    return res.status(400).json({ error: err.message });
  }
});

router.delete('/projects/:id/members/:memberId', expressAuthenticate, async (req: Request, res: Response) => {
  try {
    const access = await requireProjectAccess(req as AuthenticatedRequest, req.params.id, ProjectAccessRole.OWNER);
    const user = (req as AuthenticatedRequest).user;
    if (access.ok === false && !isGlobalProjectAdmin(user)) {
      return res.status(access.status).json({ error: access.error });
    }
    const ds = await getDb();
    const memberRepo = ds.getRepository(ProjectMember);
    const member = await memberRepo.findOne({ where: { id: req.params.memberId, projectId: req.params.id } });
    if (!member) return res.status(404).json({ error: 'Membership not found' });
    if (member.role === ProjectAccessRole.OWNER) {
      const owners = await memberRepo.count({ where: { projectId: req.params.id, role: ProjectAccessRole.OWNER } });
      if (owners <= 1) {
        return res.status(400).json({ error: 'Cannot remove the last project owner', code: 'last_owner' });
      }
    }
    await memberRepo.remove(member);
    await logAudit({
      userId: user?.id,
      action: 'project.member.revoked',
      targetType: 'Project',
      targetId: req.params.id,
      metadata: { memberUserId: member.userId },
      ip: req.ip,
    });
    return res.json({ success: true });
  } catch (err: any) {
    return res.status(400).json({ error: err.message });
  }
});

export default router;
