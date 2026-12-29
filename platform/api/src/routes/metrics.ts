import { requireProjectAccess, listAccessibleProjectIds } from '../lib/project-access';
import { Router, Request, Response } from 'express';
import { contract } from '../lib/contract';
import type { HeartbeatAggregateDto, HeartbeatDto } from '../contracts';
import { connectMongo } from '../config/mongoose';
import { getDb } from '../config/database';
import { MetricsRawModel } from '../schemas/MetricsRaw';
import { expressAuthenticate, expressRequireRole, AuthenticatedRequest } from '../middleware/auth';
import { UserRole } from '../entities/User';
import { renderJobMetrics } from '../lib/job-metrics';
import { renderTelemetryMetrics } from '../lib/telemetry-queue';
import { renderSyntheticMetrics } from '../lib/synthetic-metrics';
import { projectIdMongoFilter, resolveProjectRef } from '../lib/project-resolve';
import { aggregateHeartbeats, HEARTBEAT_SAMPLE } from '../lib/heartbeat-aggregate';

const router = Router();

router.get('/metrics', expressAuthenticate, async (req: Request, res: Response) => {
  try {
    const { projectId } = req.query as Record<string, string>;
    await connectMongo();
    const ds = await getDb();
    const auth = req as AuthenticatedRequest;
    const ids = await listAccessibleProjectIds(auth.user, auth.agentToken);
    const filter: Record<string, any> = {};
    if (projectId) {
      const ref = await resolveProjectRef(ds, String(projectId));
      if (!ref) return res.status(404).json({ error: 'Project not found' });
      const access = await requireProjectAccess(auth, ref.id);
      if (access.ok === false) return res.status(access.status).json({ error: access.error });
      Object.assign(filter, await projectIdMongoFilter(ds, ref.id));
    } else if (ids !== null) {
      filter.$or = ids.length ? await Promise.all(ids.map(id => projectIdMongoFilter(ds, id))) : [{ projectId: { $in: [] } }];
    }


    const raw = await MetricsRawModel.find(filter).sort({ timestamp: -1 }).limit(100).lean();
    return res.json(contract<HeartbeatDto[]>(raw));
  } catch (err: any) {
    return res.status(400).json({ error: err.message });
  }
});

router.get('/metrics/aggregated', expressAuthenticate, async (req: Request, res: Response) => {
  try {
    const { projectId } = req.query as Record<string, string>;
    await connectMongo();
    const ds = await getDb();
    const auth = req as AuthenticatedRequest;
    const ids = await listAccessibleProjectIds(auth.user, auth.agentToken);
    const filter: Record<string, any> = {};
    if (projectId) {
      const ref = await resolveProjectRef(ds, String(projectId));
      if (!ref) return res.status(404).json({ error: 'Project not found' });
      const access = await requireProjectAccess(auth, ref.id);
      if (access.ok === false) return res.status(access.status).json({ error: access.error });
      Object.assign(filter, await projectIdMongoFilter(ds, ref.id));
    } else if (ids !== null) {
      filter.$or = ids.length ? await Promise.all(ids.map(id => projectIdMongoFilter(ds, id))) : [{ projectId: { $in: [] } }];
    }


    // Optional: one environment's heartbeats (the SDK reports its environment name).
    const environment = typeof req.query.environment === 'string' ? req.query.environment.trim() : '';
    if (environment) filter.environment = environment;
    const raw = await MetricsRawModel.find(filter).sort({ timestamp: -1 }).limit(HEARTBEAT_SAMPLE).lean();
    return res.json(contract<HeartbeatAggregateDto>(aggregateHeartbeats(raw)));
  } catch (err: any) {
    return res.status(400).json({ error: err.message });
  }
});

/**
 * Background job metrics of the replica serving the request, in Prometheus
 * text format: platform_job_runs_total{job,result},
 * platform_job_last_success_timestamp_seconds{job}, platform_api_leader, plus the
 * telemetry queue (platform_telemetry_*: depth, pending, lag, enqueued/rejected/dropped; #49).
 * Scrape every API pod and sum the counters across them.
 */
router.get('/metrics/jobs', expressAuthenticate, expressRequireRole([UserRole.DEVOPS]), async (_req: Request, res: Response) => {
  let telemetry = '';
  try {
    telemetry = await renderTelemetryMetrics();
  } catch {
    /* never fail the scrape */
  }
  let synthetics = '';
  try {
    synthetics = await renderSyntheticMetrics(); // #42: per-check gauges from the leader only
  } catch {
    /* never fail the scrape */
  }
  res.type('text/plain; version=0.0.4').send(renderJobMetrics() + telemetry + synthetics);
});

export default router;
