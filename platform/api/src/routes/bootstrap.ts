import * as crypto from 'crypto';
import { Router, Request, Response } from 'express';
import { contract } from '../lib/contract';
import type { BootstrapStatusDto } from '../contracts';
import { getDb } from '../config/database';
import mongoose from 'mongoose';
import { connectMongo } from '../config/mongoose';
import { ClickupTaskLink } from '../entities/ClickupTaskLink';
import { UserRole } from '../entities/User';
import { expressAuthenticate, expressRequireRole, requireAgentScopeOrRole, logAudit, AuthenticatedRequest } from '../middleware/auth';
import { triggerPipeline } from '../lib/gitlab';
import { getK8sNodes, getK8sNodeMetrics, getK8sNamespaces, getK8sPods, getPodLogs, deletePod, checkK8sConnection } from '../lib/k8s';
import { withTimeout } from '../lib/with-timeout';
import { resolveIntegrations } from '../lib/integrations';
import { resolveEmailConfig } from '../lib/email-config';
import { PodLike, servicesHealth, ServiceHealth } from '../lib/service-health';

const router = Router();

router.post('/bootstrap/init', expressAuthenticate, expressRequireRole([UserRole.DEVOPS]), async (req: Request, res: Response) => {
  try {
    const { hostname, components } = req.body;
    const log = [
      `[${new Date().toISOString()}] Bootstrap initiated for hostname: ${hostname}`,
      ...(components || []).map((c: string) => `[${new Date().toISOString()}] Component "${c}" registered`),
      `[${new Date().toISOString()}] Bootstrap completed`,
    ].join('\n');
    return res.status(201).json({ status: 'completed', log });
  } catch (err: any) {
    return res.status(400).json({ error: err.message });
  }
});

const PROBE_TIMEOUT_MS = Number(process.env.STATUS_PROBE_TIMEOUT_MS) || 2500;

router.get('/bootstrap/status', expressAuthenticate, async (req: Request, res: Response) => {
  const probePostgres = async (): Promise<string> => {
    const ds = await getDb();
    if (!ds.isInitialized) return 'offline';
    await ds.query('SELECT 1');
    return 'running';
  };

  const probeMongo = async (): Promise<string> => {
    // A function, not an inline check: readyState changes across the await.
    const connected = () => Number(mongoose.connection?.readyState) === 1;
    if (connected()) return 'running';
    await connectMongo();
    return connected() ? 'running' : 'offline';
  };

  // Pods per namespace, fetched in parallel; null when a namespace could not be read.
  const probeK8s = async (): Promise<{ ok: boolean; podCounts: Record<string, number>; pods: Record<string, PodLike[] | null> }> => {
    const podCounts: Record<string, number> = {};
    const pods: Record<string, PodLike[] | null> = {};
    if (!(await checkK8sConnection())) return { ok: false, podCounts, pods };
    // Reuse lib/k8s's shared client: loading @kubernetes/client-node and
    // building a KubeConfig inside the request was slow and synchronous.
    const namespaces = ['platform', 'databases', 'monitoring', 'storage', 'argocd', 'portainer', 'cert-manager', 'ingress-nginx'];
    await Promise.all(namespaces.map(async (ns) => {
      try {
        const list = await getK8sPods(ns);
        pods[ns] = list;
        podCounts[ns] = list.filter((p: any) => p.status === 'Running').length;
      } catch {
        pods[ns] = null;
        podCounts[ns] = 0;
      }
    }));
    return { ok: true, podCounts, pods };
  };

  // Saved integration settings live in the same Postgres the probe uses.
  // Statically imported: a request-time import() compiles the module on first
  // use, which blocks the event loop (and these timeouts) on a cold start.
  const probeIntegrations = () => resolveIntegrations();
  // Settings > Email first, then SMTP_* env (lib/email-config.ts).
  const probeEmail = async (): Promise<boolean> => Boolean(await resolveEmailConfig());

  // Every lookup runs concurrently and each is bounded, so the endpoint
  // answers within ~PROBE_TIMEOUT_MS even when every dependency is down.
  const [pgStatus, mongoStatus, k8s, cfg, emailOk] = await Promise.all([
    withTimeout(probePostgres(), PROBE_TIMEOUT_MS, 'offline'),
    withTimeout(probeMongo(), PROBE_TIMEOUT_MS, 'offline'),
    withTimeout(probeK8s(), PROBE_TIMEOUT_MS, { ok: false, podCounts: {} as Record<string, number>, pods: {} as Record<string, PodLike[] | null> }),
    withTimeout(probeIntegrations(), PROBE_TIMEOUT_MS, null),
    withTimeout(probeEmail(), PROBE_TIMEOUT_MS, false),
  ]);
  const k8sOk = k8s.ok;
  const podCounts = k8s.podCounts;

  // Each built-in service by its chart labels (lib/service-health.ts).
  const health: Record<string, ServiceHealth> = k8sOk ? servicesHealth(k8s.pods) : {};
  const svc = (key: string) => (k8sOk ? health[key]?.status || 'unknown' : 'unknown');

  // ── Integration presence (saved settings, then env vars) ─────────────────
  // A connected GitHub App / GitLab application (#35) counts as configured.
  const githubOk = Boolean(cfg?.githubToken ?? process.env.GITHUB_TOKEN) || cfg?.githubSource === 'app';
  const gitlabOk = Boolean(cfg?.gitlabToken ?? process.env.GITLAB_TOKEN) || cfg?.gitlabSource === 'app';
  const clickupOk = Boolean(cfg?.clickupToken ?? process.env.CLICKUP_API_TOKEN);

  // External object storage (#176): there are no bundled MinIO pods to report.
  const externalObjectStorage = process.env.OBJECT_STORAGE_MODE === 'external';
  const integrations = {
    github:    githubOk,
    gitlab:    gitlabOk,
    clickup:   clickupOk,
    smtp:      emailOk,
    argocd:    !!(process.env.ARGOCD_URL || process.env.ARGOCD_TOKEN || k8sOk),
    minio:     externalObjectStorage || !!(process.env.MINIO_ENDPOINT || process.env.MINIO_ACCESS_KEY),
    grafana:   !!(process.env.GRAFANA_URL || svc('grafana') === 'running'),
  };

  // ── Build services map ────────────────────────────────────────────────────
  const services: BootstrapStatusDto['services'] = {
    'platform-api':       pgStatus === 'running' ? 'running' : 'degraded',
    'platform-portal':    'running',  // if this API responded, portal is up
    'postgresql':     pgStatus,
    'mongodb':        mongoStatus,
    'redis':          svc('redis'),
    ...(externalObjectStorage ? {} : { 'minio': svc('minio') }),
    'argocd':         svc('argocd'),
    'grafana':        svc('grafana'),
    'prometheus':     svc('prometheus'),
    'loki':           svc('loki'),
    'portainer':      svc('portainer'),
    'cert-manager':   svc('cert-manager'),
    'ingress-nginx':  svc('ingress-nginx'),
  };

  const overallHealthy = pgStatus === 'running' && mongoStatus === 'running';
  return res.json(contract<BootstrapStatusDto>({
    platformName: process.env.PLATFORM_NAME?.trim() || process.env.DOMAIN?.trim() || null,
    status: overallHealthy ? 'healthy' : 'degraded',
    postgres: pgStatus,
    mongodb: mongoStatus,
    k8s: k8sOk ? 'connected' : 'disconnected',
    objectStorage: externalObjectStorage ? 'external' : 'bundled',
    podCounts,
    services,
    // Ready / total pods per built-in service (the status page's "Copies running").
    servicePods: Object.fromEntries(Object.entries(health)
      .filter(([key]) => key in services)
      .map(([key, h]) => [key, { ready: h.ready, total: h.total }])),
    integrations,
  }));
});

router.get('/bootstrap/history', expressAuthenticate, expressRequireRole([UserRole.DEVOPS]), async (req: Request, res: Response) => {
  // Bootstrap history is not persisted yet.
  return res.json([]);
});

router.get('/bootstrap/nodes', expressAuthenticate, requireAgentScopeOrRole(['cluster:read', 'bootstrap:read'], [UserRole.DEVOPS]), async (req: Request, res: Response) => {
  const isConnected = await checkK8sConnection();
  const nodes = await getK8sNodes();
  return res.json({ k8sConnected: isConnected, nodes });
});

router.get('/bootstrap/node-metrics', expressAuthenticate, requireAgentScopeOrRole(['cluster:read', 'bootstrap:read'], [UserRole.DEVOPS]), async (_req: Request, res: Response) => {
  const k8sConnected = await checkK8sConnection();
  if (!k8sConnected) {
    return res.json({ k8sConnected: false, metricsAvailable: false, nodes: [] });
  }
  const { metricsAvailable, nodes } = await getK8sNodeMetrics();
  return res.json({ k8sConnected: true, metricsAvailable, nodes });
});

router.get('/bootstrap/namespaces', expressAuthenticate, requireAgentScopeOrRole(['cluster:read', 'bootstrap:read'], [UserRole.DEVOPS]), async (req: Request, res: Response) => {
  const isConnected = await checkK8sConnection();
  const namespaces = await getK8sNamespaces();
  return res.json({ k8sConnected: isConnected, namespaces });
});

router.get('/bootstrap/pods', expressAuthenticate, requireAgentScopeOrRole(['cluster:read', 'bootstrap:read'], [UserRole.DEVOPS]), async (req: Request, res: Response) => {
  const isConnected = await checkK8sConnection();
  if (!isConnected) {
    return res.json({ k8sConnected: false, pods: [] });
  }

  try {
    const ns = req.query.namespace as string | undefined;
    const pods = await getK8sPods(ns);
    return res.json({ k8sConnected: true, pods });
  } catch (err: any) {
    return res.status(400).json({ error: err.message, k8sConnected: false, pods: [] });
  }
});

router.get('/bootstrap/pods/:namespace/:podName/logs', expressAuthenticate, requireAgentScopeOrRole(['cluster:read', 'bootstrap:read', 'logs:read'], [UserRole.DEVOPS]), async (req: Request, res: Response) => {
  try {
    const { namespace, podName } = req.params;
    const logs = await getPodLogs(namespace, podName);
    return res.json({ logs });
  } catch (err: any) {
    return res.status(400).json({ error: err.message });
  }
});

router.delete('/bootstrap/pods/:namespace/:podName', expressAuthenticate, expressRequireRole([UserRole.DEVOPS]), async (req: Request, res: Response) => {
  try {
    const { namespace, podName } = req.params;
    await deletePod(namespace, podName);
    
    await logAudit({
      userId: (req as AuthenticatedRequest).user?.id,
      action: 'pod.deleted',
      targetType: 'Pod',
      targetId: `${namespace}/${podName}`,
      ip: req.ip,
    });

    return res.json({ success: true, message: `Pod ${podName} in namespace ${namespace} deleted` });
  } catch (err: any) {
    return res.status(400).json({ error: err.message });
  }
});

router.post('/integrations/clickup/webhook', async (req: Request, res: Response) => {
  try {
    const secret = process.env.CLICKUP_WEBHOOK_SECRET;
    const signature = req.get('x-signature');
    const raw = (req as any).rawBody;
    if (!secret || !Buffer.isBuffer(raw) || !signature || !/^[a-f0-9]{64}$/.test(signature)) {
      return res.status(401).json({ error: 'Invalid signature' });
    }
    const expected = crypto.createHmac('sha256', secret).update(raw).digest('hex');
    if (!crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(signature))) {
      return res.status(401).json({ error: 'Invalid signature' });
    }

    const { task_id, status } = req.body;
    if (status === 'In Review') {
      const ds = await getDb();
      const link = await ds.getRepository(ClickupTaskLink).findOne({ where: { clickupTaskId: task_id } });
      if (link) {
        await triggerPipeline(link.projectId, link.branch);
        return res.json({ success: true, message: 'GitLab CI pipeline triggered' });
      }
    }
    return res.json({ success: false, message: 'No linked deployment found' });
  } catch (err: any) {
    return res.status(400).json({ error: err.message });
  }
});

router.get('/integrations/clickup/status', expressAuthenticate, async (req: Request, res: Response) => {
  return res.json({ integration: 'ClickUp', status: 'active', webhooksRegistered: 1 });
});

export default router;
