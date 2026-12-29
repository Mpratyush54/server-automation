import { Router, Request, Response, NextFunction } from 'express';
import { contract } from '../lib/contract';
import type { EnvironmentEventsDto, EnvironmentPodsDto } from '../contracts';
import { getDb } from '../config/database';
import { Environment } from '../entities/Environment';
import { ProjectAccessRole } from '../entities/ProjectMember';
import { AuthenticatedRequest, expressAuthenticate } from '../middleware/auth';
import { requireProjectAccess } from '../lib/project-access';
import { AppStatusError, environmentVariableStatus, listEnvironmentEvents, listEnvironmentPods, readContainerLogs } from '../lib/app-status';
import { ProjectConfig } from '../entities/ProjectConfig';
import { Secret } from '../entities/Secret';
import { rowsInScope } from '../lib/env-scope';
import { decryptValue } from '../lib/secrets-encryption';
import { CairnVariable } from '../lib/variable-overrides';
import { environmentCapabilities } from './environment';

/**
 * Read-only runtime status of one environment (portal Runtime panel, MCP app-status tools).
 * Project viewers may read; agent tokens need projects:read, and logs:read for container logs.
 * Responses carry Secret and ConfigMap names and key names, never their values. The env-status
 * override check may add a literal env or ConfigMap value for a plain Cairn variable, and only for
 * callers who may read plain variable values (environmentCapabilities.canReadValues).
 */
const router = Router();
const base = '/projects/:projectId/environments/:environmentId';

type Handler = (env: Environment, req: Request, access: { membership?: any }) => Promise<unknown>;

function route(handler: Handler, scope?: string) {
  return async (req: Request, res: Response, _next: NextFunction) => {
    try {
      const authReq = req as AuthenticatedRequest;
      if (scope && authReq.agentToken) {
        const scopes = authReq.agentToken.scopes || [];
        if (!scopes.includes('*') && !scopes.includes(scope)) return res.status(403).json({ error: 'Forbidden: Agent token missing required scopes', requiredAnyOf: [scope] });
      }
      const access = await requireProjectAccess(authReq, req.params.projectId, ProjectAccessRole.VIEWER);
      if (access.ok === false) return res.status(access.status).json({ error: access.error });
      const ds = await getDb();
      const env = await ds.getRepository(Environment).findOne({ where: { id: req.params.environmentId, projectId: req.params.projectId } });
      if (!env) return res.status(404).json({ error: 'Environment not found' });
      return res.json(await handler(env, req, access));
    } catch (e: any) {
      if (e instanceof AppStatusError) return res.status(e.status).json({ error: e.message });
      console.warn(`[app-status] ${e?.message || e}`);
      return res.status(503).json({ error: 'Cluster status is unavailable. Try again shortly.' });
    }
  };
}

const text = (v: unknown) => (typeof v === 'string' && v ? v : undefined);

router.get(`${base}/pods`, expressAuthenticate, route(async env => contract<EnvironmentPodsDto>(await listEnvironmentPods(env))));
router.get(`${base}/events`, expressAuthenticate, route(async (env, req) => contract<EnvironmentEventsDto>(await listEnvironmentEvents(env, { object: text(req.query.object), type: text(req.query.type) }))));
router.get(`${base}/pods/:podName/logs`, expressAuthenticate, route((env, req) => readContainerLogs(env, req.params.podName, {
  container: text(req.query.container),
  previous: req.query.previous === 'true' || req.query.previous === '1',
  tailLines: req.query.tailLines != null ? Number(req.query.tailLines) : undefined,
}), 'logs:read'));
/**
 * The Cairn variables the SDK serves this environment (global, then its own: the last one wins, as
 * in GET /sdk/config). Values only when the caller may compare them; secrets are decrypted for the
 * comparison alone and never returned.
 */
export async function environmentCairnVariables(env: Environment, withValues: boolean): Promise<CairnVariable[]> {
  const ds = await getDb();
  const scope = { keys: [env.name, env.id].filter(Boolean) as string[], environmentId: env.id };
  const configs = await ds.getRepository(ProjectConfig).find({ where: { projectId: env.projectId } });
  const secrets = await ds.getRepository(Secret).find({ where: { projectId: env.projectId, isActive: true } });
  const vars: Record<string, CairnVariable> = Object.create(null);
  for (const c of rowsInScope(configs || [], scope)) {
    vars[c.key] = { key: c.key, type: c.isSecret ? 'secret' : 'plain', ...(withValues && !c.isSecret ? { value: c.value } : {}) };
  }
  const masterKey = process.env.SECRETS_ENCRYPTION_KEY;
  for (const s of rowsInScope(secrets || [], scope)) {
    let value: string | undefined;
    if (withValues && masterKey) { try { value = decryptValue(s.encryptedValue, masterKey); } catch { value = undefined; } }
    vars[s.key] = { key: s.key, type: 'secret', ...(value !== undefined ? { value } : {}) };
  }
  return Object.values(vars);
}

router.get(`${base}/env-status`, expressAuthenticate, route(async (env, req, access) => {
  const caps = await environmentCapabilities(req as AuthenticatedRequest, access.membership ?? null);
  const variables = await environmentCairnVariables(env, caps.canReadValues);
  return environmentVariableStatus(env, undefined, { variables, revealValues: caps.canReadValues });
}));

export default router;
