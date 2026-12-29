/**
 * GET /bootstrap/status: mail from Settings > Email counts as configured, and each built-in
 * service is found by its chart labels (not "any pod in the namespace"), with optional
 * services that are absent reported as not_installed.
 */
import 'reflect-metadata';
import express from 'express';
import request from 'supertest';
import { serviceHealth, servicesHealth, SERVICE_SPECS } from '../../../src/lib/service-health';

const mockPods = jest.fn();
const mockEmail = jest.fn();

jest.mock('../../../src/config/database', () => ({
  getDb: jest.fn(async () => ({ isInitialized: true, query: jest.fn(async () => [{ '?column?': 1 }]) })),
}));
jest.mock('../../../src/config/mongoose', () => ({ connectMongo: jest.fn() }));
jest.mock('../../../src/lib/integrations', () => ({ resolveIntegrations: jest.fn(async () => null) }));
jest.mock('../../../src/lib/email-config', () => ({ resolveEmailConfig: (...a: any[]) => mockEmail(...a) }));
jest.mock('../../../src/lib/gitlab', () => ({ triggerPipeline: jest.fn() }));
jest.mock('../../../src/middleware/auth', () => ({
  expressAuthenticate: (req: any, _res: any, next: any) => { req.user = { id: 'u1', role: 'developer' }; next(); },
  expressRequireRole: () => (_req: any, _res: any, next: any) => next(),
  requireAgentScopeOrRole: () => (_req: any, _res: any, next: any) => next(),
  logAudit: jest.fn(),
}));
jest.mock('../../../src/lib/k8s', () => ({
  checkK8sConnection: jest.fn(async () => true),
  getK8sPods: (...a: any[]) => mockPods(...a),
  getK8sNodeMetrics: jest.fn(),
  getK8sNodes: jest.fn(),
  getK8sNamespaces: jest.fn(),
  getPodLogs: jest.fn(),
  deletePod: jest.fn(),
}));

import bootstrap from '../../../src/routes/bootstrap';

const pod = (labels: Record<string, string>, status = 'Running', ready = true) => ({ status, ready, labels });

// A standard install without Portainer, Loki or Argo CD; Redis is down while Postgres runs.
const cluster: Record<string, any[]> = {
  databases: [pod({ 'app.kubernetes.io/name': 'postgresql' }), pod({ 'app.kubernetes.io/name': 'mongodb' }), pod({ 'app.kubernetes.io/name': 'redis' }, 'Pending', false)],
  monitoring: [
    pod({ 'app.kubernetes.io/name': 'grafana' }),
    pod({ 'app.kubernetes.io/name': 'prometheus' }, 'Running', false),
    pod({ 'app.kubernetes.io/name': 'kube-state-metrics' }),
  ],
  storage: [pod({ 'app.kubernetes.io/name': 'minio' })],
  'ingress-nginx': [pod({ 'app.kubernetes.io/name': 'ingress-nginx' }), pod({ job: 'admission-create' }, 'Succeeded', false)],
  'cert-manager': [pod({ app: 'cert-manager' })],
};

function app() {
  const a = express();
  a.use(bootstrap);
  return a;
}

beforeEach(() => {
  jest.clearAllMocks();
  delete process.env.SMTP_HOST;
  delete process.env.SMTP_PROVIDER;
  delete process.env.SENDGRID_API_KEY;
  delete process.env.OBJECT_STORAGE_MODE;
  mockPods.mockImplementation(async (ns: string) => cluster[ns] || []);
  mockEmail.mockResolvedValue(null);
});

describe('GET /bootstrap/status', () => {
  it('reports mail configured in Settings > Email without SMTP_* env vars', async () => {
    mockEmail.mockResolvedValue({ host: 'smtp.example.com', port: 587, fromEmail: 'cairn@example.com' });
    const r = await request(app()).get('/bootstrap/status');
    expect(r.status).toBe(200);
    expect(r.body.integrations.smtp).toBe(true);
  });

  it('reports mail not configured when there is no saved row and no env', async () => {
    const r = await request(app()).get('/bootstrap/status');
    expect(r.body.integrations.smtp).toBe(false);
  });

  it('checks each service by its labels and marks absent optional services', async () => {
    const r = await request(app()).get('/bootstrap/status');
    expect(r.body.services).toMatchObject({
      // Postgres and MongoDB pods in `databases` do not make Redis look healthy.
      redis: 'offline',
      minio: 'running',
      grafana: 'running',
      // Prometheus' pod runs but is not ready; kube-state-metrics does not count for it.
      prometheus: 'offline',
      loki: 'not_installed',
      portainer: 'not_installed',
      argocd: 'not_installed',
      'cert-manager': 'running',
      // The finished admission Job pod is left out.
      'ingress-nginx': 'running',
    });
    expect(r.body.servicePods.grafana).toEqual({ ready: 1, total: 1 });
    expect(r.body.servicePods.loki).toEqual({ ready: 0, total: 0 });
    // Kept for older portals.
    expect(r.body.podCounts.monitoring).toBe(3);
  });

  it('reports Argo CD configured only when its pods run', async () => {
    let r = await request(app()).get('/bootstrap/status');
    // The cluster is reachable, but this install has no Argo CD.
    expect(r.body.integrations.argocd).toBe(false);

    mockPods.mockImplementation(async (ns: string) => (ns === 'argocd'
      ? [pod({ 'app.kubernetes.io/part-of': 'argocd', 'app.kubernetes.io/name': 'argocd-server' })]
      : cluster[ns] || []));
    r = await request(app()).get('/bootstrap/status');
    expect(r.body.services.argocd).toBe('running');
    expect(r.body.integrations.argocd).toBe(true);
  });

  it('reports unknown when the cluster cannot be read', async () => {
    mockPods.mockRejectedValue(new Error('forbidden'));
    const r = await request(app()).get('/bootstrap/status');
    expect(r.body.services.redis).toBe('unknown');
    expect(r.body.services.portainer).toBe('unknown');
  });
});

describe('serviceHealth', () => {
  const spec = (key: string) => SERVICE_SPECS.find((s) => s.key === key)!;

  it('matches Loki from both charts', () => {
    expect(serviceHealth(spec('loki'), [pod({ app: 'loki', release: 'loki' })]).status).toBe('running');
    expect(serviceHealth(spec('loki'), [pod({ 'app.kubernetes.io/name': 'loki' })]).status).toBe('running');
    expect(serviceHealth(spec('loki'), [pod({ app: 'promtail' })]).status).toBe('not_installed');
  });

  it('is degraded when only some copies are ready', () => {
    const h = serviceHealth(spec('redis'), [pod({ 'app.kubernetes.io/name': 'redis' }), pod({ 'app.kubernetes.io/name': 'redis' }, 'Running', false)]);
    expect(h).toEqual({ status: 'degraded', ready: 1, total: 2 });
  });

  it('a required service with no pods is offline, not "not installed"', () => {
    expect(serviceHealth(spec('redis'), []).status).toBe('offline');
    expect(serviceHealth(spec('ingress-nginx'), []).status).toBe('offline');
  });

  it('only failed pods left means offline even for optional services', () => {
    expect(serviceHealth(spec('portainer'), [pod({}, 'Failed', false)]).status).toBe('offline');
  });

  it('unreadable namespaces are unknown', () => {
    expect(servicesHealth({ databases: null }).redis.status).toBe('unknown');
    expect(servicesHealth({}).grafana.status).toBe('unknown');
  });
});
