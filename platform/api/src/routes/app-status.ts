import { Router, Request, Response, NextFunction } from 'express';
import { getDb } from '../config/database';
import { Environment } from '../entities/Environment';
import { ProjectAccessRole } from '../entities/ProjectMember';
import { AuthenticatedRequest, expressAuthenticate } from '../middleware/auth';
import { requireProjectAccess } from '../lib/project-access';
import { AppStatusError, environmentVariableStatus, listEnvironmentEvents, listEnvironmentPods, readContainerLogs } from '../lib/app-status';

/**
 * Read-only runtime status of one environment (portal Runtime panel, MCP app-status tools).
 * Project viewers may read; agent tokens need projects:read, and logs:read for container logs.
 * Responses carry Secret and ConfigMap names and key names, never their values.
 */
const router = Router();
const base = '/projects/:projectId/environments/:environmentId';

type Handler = (env: Environment, req: Request) => Promise<unknown>;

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
      return res.json(await handler(env, req));
    } catch (e: any) {
      if (e instanceof AppStatusError) return res.status(e.status).json({ error: e.message });
      console.warn(`[app-status] ${e?.message || e}`);
      return res.status(503).json({ error: 'Cluster status is unavailable. Try again shortly.' });
    }
  };
}

const text = (v: unknown) => (typeof v === 'string' && v ? v : undefined);

router.get(`${base}/pods`, expressAuthenticate, route(env => listEnvironmentPods(env)));
router.get(`${base}/events`, expressAuthenticate, route((env, req) => listEnvironmentEvents(env, { object: text(req.query.object), type: text(req.query.type) })));
router.get(`${base}/pods/:podName/logs`, expressAuthenticate, route((env, req) => readContainerLogs(env, req.params.podName, {
  container: text(req.query.container),
  previous: req.query.previous === 'true' || req.query.previous === '1',
  tailLines: req.query.tailLines != null ? Number(req.query.tailLines) : undefined,
}), 'logs:read'));
router.get(`${base}/env-status`, expressAuthenticate, route(env => environmentVariableStatus(env)));

export default router;
