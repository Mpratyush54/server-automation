import { Router, Request, Response } from 'express';
import { getDb } from '../config/database';
import { Environment } from '../entities/Environment';
import { AppCommandRun } from '../entities/AppCommandRun';
import { ProjectAccessRole } from '../entities/ProjectMember';
import { UserRole } from '../entities/User';
import { AuthenticatedRequest, expressAuthenticate, expressRequireRole, logAudit, requireRecentMfa } from '../middleware/auth';
import { requireProjectAccess } from '../lib/project-access';
import { CommandRunError, parseCommandInput } from '../lib/app-command';
import { cancelCommandRun, commandTargets, reconcileCommandRun, startCommandRun } from '../lib/app-command-k8s';

/**
 * "Run command": one-off commands in an app's container, run as a Kubernetes Job built from the
 * app's Deployment (lib/app-command.ts explains why a Job and not exec).
 *
 * People only (agent tokens are refused by expressRequireRole) with the DevOps or Tech Lead role
 * (admins included), developer access or more to the project, and for starting or stopping a run
 * a recent MFA step-up, as for other destructive actions. Every start and finish is audit-logged.
 */
const router = Router();
const base = '/projects/:projectId/environments/:environmentId/commands';
const roles = expressRequireRole([UserRole.DEVOPS, UserRole.TECH_LEAD]);

type Ctx = { env: Environment; repo: any; req: AuthenticatedRequest };

function route(handler: (ctx: Ctx, res: Response) => Promise<unknown>) {
  return async (req: Request, res: Response) => {
    try {
      const authReq = req as AuthenticatedRequest;
      const access = await requireProjectAccess(authReq, req.params.projectId, ProjectAccessRole.DEVELOPER);
      if (access.ok === false) return res.status(access.status).json({ error: access.error });
      const ds = await getDb();
      const env = await ds.getRepository(Environment).findOne({ where: { id: req.params.environmentId, projectId: req.params.projectId } });
      if (!env) return res.status(404).json({ error: 'Environment not found' });
      return await handler({ env, repo: ds.getRepository(AppCommandRun), req: authReq }, res);
    } catch (e: any) {
      if (e instanceof CommandRunError) return res.status(e.status).json({ error: e.message });
      console.warn(`[app-commands] ${e?.message || e}`);
      return res.status(503).json({ error: 'The cluster is unavailable. Try again shortly.' });
    }
  };
}

/** List view: no output, to keep the history light. */
const summary = (r: AppCommandRun) => ({
  id: r.id, workload: r.workload, container: r.container, argv: r.argv, shell: r.shell, status: r.status, exitCode: r.exitCode,
  reason: r.reason, userEmail: r.userEmail, timeoutSeconds: r.timeoutSeconds, startedAt: r.startedAt, finishedAt: r.finishedAt, createdAt: r.createdAt,
});
const detail = (r: AppCommandRun) => ({ ...summary(r), image: r.image, logs: r.logs, truncated: r.truncated });

const finished = (req: AuthenticatedRequest) => async (run: AppCommandRun) => {
  await logAudit({ userId: run.userId || undefined, action: 'app.command.finished', targetType: 'Environment', targetId: run.environmentId,
    metadata: { runId: run.id, workload: run.workload, container: run.container, status: run.status, exitCode: run.exitCode }, ip: req.ip });
};

router.get(`${base}/targets`, expressAuthenticate, roles, route(async ({ env }, res) => res.json(await commandTargets(env))));

router.get(base, expressAuthenticate, roles, route(async ({ env, repo, req }, res) => {
  const runs: AppCommandRun[] = await repo.find({ where: { environmentId: env.id }, order: { createdAt: 'DESC' }, take: 50 });
  for (const run of runs) {
    if (run.status === 'pending' || run.status === 'running') {
      try { await reconcileCommandRun(run, repo, undefined, finished(req)); } catch { /* shown as last known */ }
    }
  }
  return res.json({ runs: runs.map(summary) });
}));

router.get(`${base}/:runId`, expressAuthenticate, roles, route(async ({ env, repo, req }, res) => {
  const run: AppCommandRun | null = await repo.findOne({ where: { id: req.params.runId, environmentId: env.id } });
  if (!run) return res.status(404).json({ error: 'Command run not found' });
  try { await reconcileCommandRun(run, repo, undefined, finished(req)); } catch { /* shown as last known */ }
  return res.json(detail(run));
}));

router.post(base, expressAuthenticate, roles, requireRecentMfa(), route(async ({ env, repo, req }, res) => {
  const input = parseCommandInput(req.body);
  const run = await startCommandRun(env, input, { id: req.user?.id, email: req.user?.email }, repo);
  await logAudit({ userId: req.user?.id, action: 'app.command.run', targetType: 'Environment', targetId: env.id,
    metadata: { runId: run.id, workload: run.workload, container: run.container, argv: run.argv, shell: run.shell, timeoutSeconds: run.timeoutSeconds, status: run.status }, ip: req.ip });
  // A run that could not start is saved with its reason; the reason is also the error text.
  if (run.status === 'error') return res.status(502).json({ ...detail(run), error: run.reason || 'The command could not be started.' });
  return res.status(202).json(detail(run));
}));

router.post(`${base}/:runId/cancel`, expressAuthenticate, roles, requireRecentMfa(), route(async ({ env, repo, req }, res) => {
  const run: AppCommandRun | null = await repo.findOne({ where: { id: req.params.runId, environmentId: env.id } });
  if (!run) return res.status(404).json({ error: 'Command run not found' });
  await cancelCommandRun(run, repo);
  await logAudit({ userId: req.user?.id, action: 'app.command.cancelled', targetType: 'Environment', targetId: env.id, metadata: { runId: run.id, status: run.status }, ip: req.ip });
  return res.json(detail(run));
}));

export default router;
