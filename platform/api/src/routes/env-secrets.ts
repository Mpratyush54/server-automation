/**
 * Per-environment secrets the API writes on deploy (lib/env-secrets.ts):
 *
 *   GET    /projects/:projectId/registry-credential         host + username, never the token
 *   PUT    /projects/:projectId/registry-credential         store (encrypted) and write cairn-registry
 *                                                          (+ extraSecretNames) into every environment now
 *   DELETE /projects/:projectId/registry-credential         remove the row, the Secrets and SA entries
 *   GET    /projects/:projectId/environments/:environmentId/sdk-secret         managed token metadata
 *   POST   /projects/:projectId/environments/:environmentId/sdk-secret/rotate  revoke + mint + write
 *
 * Reads need project DevOps access; writes also need the DevOps or Tech Lead platform role
 * (the same gate as SDK token creation), so agent tokens cannot change them. No response
 * carries a registry token or an SDK token.
 */
import { Router, Request, Response } from 'express';
import { getDb } from '../config/database';
import { Environment } from '../entities/Environment';
import { Project } from '../entities/Project';
import { ProjectAccessRole } from '../entities/ProjectMember';
import { ProjectRegistryCredential } from '../entities/ProjectRegistryCredential';
import { UserRole } from '../entities/User';
import { requireProjectAccess } from '../lib/project-access';
import {
  SDK_SECRET_NAME,
  type AliasOutcome,
  deleteRegistryCredential,
  findManagedSdkToken,
  loadRegistryCredential,
  publicRegistryView,
  rotateEnvironmentSdkSecret,
  saveRegistryCredential,
  storedAliases,
  syncProjectRegistrySecrets,
  validateRegistryInput,
} from '../lib/env-secrets';
import { ensureProjectEnvironmentBaselines } from '../lib/environment-baselines';
import { AuthenticatedRequest, expressAuthenticate, expressRequireRole, logAudit } from '../middleware/auth';

const router = Router();
const writers = expressRequireRole([UserRole.DEVOPS, UserRole.TECH_LEAD]);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Write the registry Secrets into every environment namespace now. An environment whose namespace
 * cannot be written yet (`not-deployed`: no baseline, so no RoleBinding for the API) gets its
 * baseline applied, which writes its environment Secrets, and is reported with that outcome.
 */
async function syncEverywhere(projectId: string, removeAliases: string[] = []) {
  const aliasIssues: Record<string, Record<string, AliasOutcome>> = {};
  const environments = await syncProjectRegistrySecrets(projectId, undefined, removeAliases, aliasIssues);
  const pending = Object.keys(environments).filter((e) => environments[e] === 'not-deployed');
  if (pending.length) {
    for (const r of await ensureProjectEnvironmentBaselines(projectId, undefined, pending)) {
      if (r.baseline === 'applied' && r.secrets?.registry) environments[r.environment] = r.secrets.registry;
    }
  }
  return { environments, aliasIssues };
}

function aliasWarnings(issues: Record<string, Record<string, AliasOutcome>>): string[] {
  const out: string[] = [];
  for (const [env, names] of Object.entries(issues)) {
    for (const [name, outcome] of Object.entries(names)) {
      out.push(outcome === 'conflict'
        ? `${env}: a Secret named ${name} already exists and was not created by Cairn, so it was left as it is.`
        : `${env}: the Secret ${name} was not created by Cairn, so it was not deleted.`);
    }
  }
  return out;
}

async function access(req: Request, res: Response): Promise<boolean> {
  if (!UUID_RE.test(req.params.projectId)) {
    res.status(404).json({ error: 'Project not found' });
    return false;
  }
  const result = await requireProjectAccess(req as AuthenticatedRequest, req.params.projectId, ProjectAccessRole.DEVOPS);
  if (result.ok === false) {
    res.status(result.status).json({ error: result.error });
    return false;
  }
  return true;
}

router.get('/projects/:projectId/registry-credential', expressAuthenticate, async (req: Request, res: Response) => {
  try {
    if (!(await access(req, res))) return;
    const row = await (await getDb()).getRepository(ProjectRegistryCredential).findOne({ where: { projectId: req.params.projectId } });
    return res.json(publicRegistryView(row));
  } catch (err: any) {
    return res.status(500).json({ error: err?.message || 'Could not read the registry credential' });
  }
});

router.put('/projects/:projectId/registry-credential', expressAuthenticate, writers, async (req: Request, res: Response) => {
  try {
    if (!(await access(req, res))) return;
    // No token with a credential already stored: keep the stored token (e.g. only the extra names changed).
    let body = req.body || {};
    if ((body.token === undefined || body.token === null || body.token === '') && typeof body === 'object') {
      const stored = await loadRegistryCredential(req.params.projectId).catch(() => null);
      if (stored) body = { ...body, token: stored.token };
    }
    const input = validateRegistryInput(body);
    if (input.ok === false) return res.status(400).json({ error: input.error });
    const authReq = req as AuthenticatedRequest;
    const before = await (await getDb()).getRepository(ProjectRegistryCredential).findOne({ where: { projectId: req.params.projectId } });
    const row = await saveRegistryCredential(req.params.projectId, input.value, authReq.user?.id ?? null);
    const kept = new Set(storedAliases(row));
    const removed = storedAliases(before).filter((n) => !kept.has(n));
    const { environments, aliasIssues } = await syncEverywhere(req.params.projectId, removed);
    await logAudit({
      userId: authReq.user?.id, action: 'registry_credential.saved', targetType: 'Project', targetId: req.params.projectId,
      metadata: { registryHost: row.registryHost, extraSecretNames: storedAliases(row) }, ip: req.ip,
    });
    const warnings = aliasWarnings(aliasIssues);
    return res.json({ ...publicRegistryView(row), environments, ...(warnings.length ? { warnings } : {}) });
  } catch (err: any) {
    return res.status(500).json({ error: err?.message || 'Could not save the registry credential' });
  }
});

router.delete('/projects/:projectId/registry-credential', expressAuthenticate, writers, async (req: Request, res: Response) => {
  try {
    if (!(await access(req, res))) return;
    const before = await (await getDb()).getRepository(ProjectRegistryCredential).findOne({ where: { projectId: req.params.projectId } });
    const removed = await deleteRegistryCredential(req.params.projectId);
    if (!removed) return res.status(404).json({ error: 'No registry credential is stored for this project' });
    // No credential any more: every namespace's cairn-registry Secret, its extra names and the SA entry go away.
    const environments = await syncProjectRegistrySecrets(req.params.projectId, undefined, storedAliases(before));
    const authReq = req as AuthenticatedRequest;
    await logAudit({ userId: authReq.user?.id, action: 'registry_credential.deleted', targetType: 'Project', targetId: req.params.projectId, ip: req.ip });
    return res.json({ configured: false, environments });
  } catch (err: any) {
    return res.status(500).json({ error: err?.message || 'Could not delete the registry credential' });
  }
});

async function loadEnvironment(req: Request, res: Response): Promise<Environment | null> {
  const ref = req.params.environmentId;
  const repo = (await getDb()).getRepository(Environment);
  const where: any[] = [{ projectId: req.params.projectId, name: ref }];
  if (UUID_RE.test(ref)) where.unshift({ projectId: req.params.projectId, id: ref });
  const env = await repo.findOne({ where });
  if (!env || env.isActive === false) {
    res.status(404).json({ error: 'Environment not found' });
    return null;
  }
  return env;
}

router.get('/projects/:projectId/environments/:environmentId/sdk-secret', expressAuthenticate, async (req: Request, res: Response) => {
  try {
    if (!(await access(req, res))) return;
    const env = await loadEnvironment(req, res);
    if (!env) return;
    const token = await findManagedSdkToken(req.params.projectId, env.id);
    return res.json({
      secretName: SDK_SECRET_NAME,
      environmentId: env.id,
      environment: env.name,
      namespace: env.namespace,
      token: token ? { id: token.id, name: token.name, createdAt: token.createdAt } : null,
    });
  } catch (err: any) {
    return res.status(500).json({ error: err?.message || 'Could not read the SDK secret' });
  }
});

router.post('/projects/:projectId/environments/:environmentId/sdk-secret/rotate', expressAuthenticate, writers, async (req: Request, res: Response) => {
  try {
    if (!(await access(req, res))) return;
    const env = await loadEnvironment(req, res);
    if (!env) return;
    const project = await (await getDb()).getRepository(Project).findOne({ where: { id: req.params.projectId } });
    if (!project) return res.status(404).json({ error: 'Project not found' });
    const result = await rotateEnvironmentSdkSecret(req.params.projectId, { id: env.id, name: String(env.name), namespace: env.namespace, projectName: project.name }, env.namespace);
    const authReq = req as AuthenticatedRequest;
    await logAudit({
      userId: authReq.user?.id, action: 'sdk_secret.rotated', targetType: 'Environment', targetId: env.id,
      metadata: { projectId: req.params.projectId, environment: env.name, tokenId: result.tokenId, secret: result.outcome }, ip: req.ip,
    });
    return res.json({
      secretName: SDK_SECRET_NAME,
      environmentId: env.id,
      tokenId: result.tokenId,
      secret: result.outcome,
      ...(result.error ? { warning: `The new token is stored but the Secret was not written (${result.error}); the next deploy writes it.` } : {}),
      note: 'The previous token is revoked. Restart or redeploy the workloads of this environment so they load the new token.',
    });
  } catch (err: any) {
    return res.status(500).json({ error: err?.message || 'Could not rotate the SDK secret' });
  }
});

export default router;
