/**
 * Domain changes are checked before they are saved: a project domain change and an environment's
 * custom domain are refused (409 dns_not_ready) until DNS points at the cluster, unless the
 * caller confirms; custom domains go through the host-conflict check and move Cairn's Ingress.
 */
import 'reflect-metadata';
import express from 'express';
import request from 'supertest';

const mockRepos: Record<string, any> = {};
jest.mock('../../../src/config/database', () => ({ getDb: async () => ({ getRepository: (entity: any) => mockRepos[entity.name] }) }));
const mockAudit = jest.fn(async (..._a: any[]) => undefined);
jest.mock('../../../src/middleware/auth', () => ({
  expressAuthenticate: (req: any, _res: any, next: any) => { req.user = { id: 'caller', role: 'devops' }; next(); },
  expressRequireRole: () => (_req: any, _res: any, next: any) => next(),
  requireAgentScopeOrRole: () => (_req: any, _res: any, next: any) => next(),
  requireRecentMfa: () => (_req: any, _res: any, next: any) => next(),
  logAudit: (...a: any[]) => mockAudit(...a),
}));
jest.mock('@kubernetes/client-node', () => ({ KubeConfig: class {} }));
jest.mock('../../../src/lib/k8s', () => ({ argoAppName: () => 'app', operateProjectWorkloads: jest.fn() }));
jest.mock('../../../src/lib/gitlab', () => ({ triggerPipeline: jest.fn() }));
jest.mock('../../../src/lib/clickup', () => ({ extractTaskId: () => null }));
jest.mock('../../../src/config/mongoose', () => ({ connectMongo: jest.fn() }));
jest.mock('../../../src/lib/project-access', () => ({
  ...jest.requireActual('../../../src/lib/project-access'),
  requireProjectAccess: jest.fn(async () => ({ ok: true })),
}));
const mockCheckHosts = jest.fn();
jest.mock('../../../src/lib/dns-check', () => ({ ...jest.requireActual('../../../src/lib/dns-check'), checkHosts: (...a: any[]) => mockCheckHosts(...a) }));
const mockRetarget = jest.fn(async (..._a: any[]) => 1);
jest.mock('../../../src/lib/environment-domain', () => ({
  ...jest.requireActual('../../../src/lib/environment-domain'),
  retargetManagedIngresses: (...a: any[]) => mockRetarget(...a),
}));
const mockFindConflicts = jest.fn(async (..._a: any[]) => [] as any[]);
jest.mock('../../../src/lib/host-conflicts', () => ({ ...jest.requireActual('../../../src/lib/host-conflicts'), findHostConflicts: (...a: any[]) => mockFindConflicts(...a) }));
const mockReadCerts = jest.fn();
jest.mock('../../../src/lib/certificate-status', () => ({ ...jest.requireActual('../../../src/lib/certificate-status'), readCertificates: (...a: any[]) => mockReadCerts(...a) }));

import domainRoutes from '../../../src/routes/domains';
import projectRoutes from '../../../src/routes/projects';

const projectId = '11111111-1111-4111-8111-111111111111';
function repo(rows: any[]): any {
  return {
    findOne: jest.fn(async ({ where }: any) => rows.find((row) => Object.entries(where).every(([k, v]) => typeof v === 'object' || row[k] === v)) || null),
    find: jest.fn(async () => rows),
    create: jest.fn((x: any) => x),
    save: jest.fn(async (x: any) => x),
  };
}
const app = express();
app.use(express.json(), domainRoutes, projectRoutes);

const notReady = { checked: true, ok: false, checkedAt: '2026-12-06T00:00:00Z', expected: { ips: ['203.0.113.10'], hostnames: [] },
  rows: [{ host: 'shop-prod.new.dev', label: 'production', expected: ['203.0.113.10'], found: [], status: 'missing' }] };
const ready = { ...notReady, ok: true, rows: [{ ...notReady.rows[0], found: ['203.0.113.10'], status: 'ok' }] };
let prod: any;
let dev: any;

beforeEach(() => {
  jest.clearAllMocks();
  prod = { id: 'prod', projectId, name: 'production', namespace: 'shop-prod', domain: 'shop-prod.shop.dev', customDomain: null, isActive: true };
  dev = { id: 'dev', projectId, name: 'development', namespace: 'shop-dev', domain: 'shop-dev.shop.dev', customDomain: null, isActive: true };
  mockRepos.Environment = repo([prod, dev]);
  mockRepos.Project = repo([{ id: projectId, name: 'shop', domain: 'shop.dev', isActive: true, deletedAt: null, environments: [prod, dev] }]);
  mockRepos.ProjectMember = repo([]);
  mockCheckHosts.mockResolvedValue(ready);
  mockFindConflicts.mockResolvedValue([]);
});

describe('PUT /projects/:id (domain change)', () => {
  it('refuses the change while DNS for the new hosts is not ready, and saves nothing', async () => {
    mockCheckHosts.mockResolvedValue(notReady);
    const res = await request(app).put(`/projects/${projectId}`).send({ domain: 'New.dev' });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('dns_not_ready');
    expect(res.body.dns.rows[0]).toEqual(expect.objectContaining({ host: 'shop-prod.new.dev', status: 'missing' }));
    expect(mockCheckHosts).toHaveBeenCalledWith([{ host: 'shop-prod.new.dev', label: 'production' }, { host: 'shop-dev.new.dev', label: 'development' }]);
    expect(mockRepos.Project.save).not.toHaveBeenCalled();
  });

  it('saves when the user confirms, keeping environments that have a custom domain', async () => {
    prod.customDomain = 'app.shop.dev';
    prod.domain = 'app.shop.dev';
    const res = await request(app).put(`/projects/${projectId}`).send({ domain: 'new.dev', confirmDns: true });
    expect(res.status).toBe(200);
    expect(mockCheckHosts).not.toHaveBeenCalled();
    expect(prod.domain).toBe('app.shop.dev');
    expect(dev.domain).toBe('shop-dev.new.dev');
    expect(mockRetarget).toHaveBeenCalledWith('shop-dev', 'shop-dev.shop.dev', 'shop-dev.new.dev');
    expect(mockRetarget).not.toHaveBeenCalledWith('shop-prod', expect.anything(), expect.anything());
  });

  it('saves without asking when DNS was skipped (air-gapped)', async () => {
    mockCheckHosts.mockResolvedValue({ ...notReady, checked: false, ok: true, skippedReason: 'offline' });
    const res = await request(app).put(`/projects/${projectId}`).send({ domain: 'new.dev' });
    expect(res.status).toBe(200);
  });
});

describe('PUT /projects/:projectId/environments/:environmentId/domain', () => {
  const url = `/projects/${projectId}/environments/prod/domain`;

  it('rejects invalid domains and previews', async () => {
    expect((await request(app).put(url).send({ customDomain: '*.shop.dev' })).body.code).toBe('invalid_custom_domain');
    mockRepos.Environment = repo([{ ...prod, name: 'preview' }]);
    expect((await request(app).put(url).send({ customDomain: 'app.shop.dev' })).status).toBe(400);
  });

  it('refuses the platform\'s own hosts, even with confirmDns', async () => {
    const saved = process.env.DOMAIN;
    process.env.DOMAIN = 'cairn.acme.dev';
    try {
      for (const host of ['cairn.acme.dev', 'api.cairn.acme.dev', 'grafana.cairn.acme.dev']) {
        const res = await request(app).put(url).send({ customDomain: host, confirmDns: true });
        expect(res.status).toBe(400);
        expect(res.body.code).toBe('reserved_domain');
      }
      expect(mockRepos.Environment.save).not.toHaveBeenCalled();
      expect(mockCheckHosts).not.toHaveBeenCalled();
    } finally {
      if (saved === undefined) delete process.env.DOMAIN; else process.env.DOMAIN = saved;
    }
  });

  it('confirmDns does not skip the check against other projects', async () => {
    mockFindConflicts.mockResolvedValue([{ host: 'app.shop.dev', source: 'cairn', projectId: 'blog', projectName: 'blog', environmentId: 'b', environmentName: 'production' }]);
    const res = await request(app).put(url).send({ customDomain: 'app.shop.dev', confirmDns: true });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('host_conflict');
    expect(mockRepos.Environment.save).not.toHaveBeenCalled();
  });

  it('refuses a host another environment uses', async () => {
    mockFindConflicts.mockResolvedValue([{ host: 'app.shop.dev', source: 'cairn', projectId: 'blog', projectName: 'blog', environmentId: 'b', environmentName: 'production' }]);
    const res = await request(app).put(url).send({ customDomain: 'app.shop.dev' });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('host_conflict');
    expect(res.body.error).toContain('project "blog"');
    expect(mockRepos.Environment.save).not.toHaveBeenCalled();
  });

  it('asks for confirmation when DNS is not ready, then saves and moves the Ingress', async () => {
    mockCheckHosts.mockResolvedValue({ ...notReady, rows: [{ ...notReady.rows[0], host: 'app.shop.dev' }] });
    const refused = await request(app).put(url).send({ customDomain: 'App.Shop.dev' });
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('dns_not_ready');
    expect(mockCheckHosts).toHaveBeenCalledWith([{ host: 'app.shop.dev', label: 'production' }]);
    expect(mockRepos.Environment.save).not.toHaveBeenCalled();

    const saved = await request(app).put(url).send({ customDomain: 'app.shop.dev', confirmDns: true });
    expect(saved.status).toBe(200);
    expect(saved.body).toEqual(expect.objectContaining({ customDomain: 'app.shop.dev', domain: 'app.shop.dev', ingress: 'updated' }));
    expect(mockRepos.Environment.save).toHaveBeenCalledWith(expect.objectContaining({ id: 'prod', customDomain: 'app.shop.dev', domain: 'app.shop.dev' }));
    expect(mockRetarget).toHaveBeenCalledWith('shop-prod', 'shop-prod.shop.dev', 'app.shop.dev');
    expect(mockAudit).toHaveBeenCalledWith(expect.objectContaining({ action: 'environment.domain_changed' }));
  });

  it('clearing the custom domain goes back to <namespace>.<project domain>', async () => {
    prod.customDomain = 'app.shop.dev';
    prod.domain = 'app.shop.dev';
    const res = await request(app).put(url).send({ customDomain: '' });
    expect(res.status).toBe(200);
    expect(res.body).toEqual(expect.objectContaining({ customDomain: null, domain: 'shop-prod.shop.dev' }));
    expect(mockCheckHosts).toHaveBeenCalledWith([{ host: 'shop-prod.shop.dev', label: 'production' }]);
  });
});

describe('GET certificates and POST domain/check', () => {
  it('returns each host with its certificate state and DNS when not ready', async () => {
    prod.customDomain = 'app.shop.dev';
    mockReadCerts.mockResolvedValue({ certificates: [], challenges: [] });
    mockCheckHosts.mockResolvedValue({ ...notReady, rows: [{ ...notReady.rows[0], host: 'app.shop.dev', found: ['198.51.100.1'], status: 'wrong' }] });
    const res = await request(app).get(`/projects/${projectId}/environments/prod/certificates`);
    expect(res.status).toBe(200);
    expect(res.body.host).toBe('app.shop.dev');
    expect(res.body.certificates).toEqual([expect.objectContaining({ host: 'app.shop.dev', state: 'none', dns: expect.objectContaining({ status: 'wrong' }) })]);
    expect(mockReadCerts).toHaveBeenCalledWith('shop-prod');
  });

  it('checks the hosts a new project domain would produce', async () => {
    const res = await request(app).post(`/projects/${projectId}/domain/check`).send({ domain: 'new.dev' });
    expect(res.status).toBe(200);
    expect(mockCheckHosts).toHaveBeenCalledWith([{ host: 'shop-prod.new.dev', label: 'production' }, { host: 'shop-dev.new.dev', label: 'development' }]);
    expect((await request(app).post(`/projects/${projectId}/domain/check`).send({ domain: '' })).status).toBe(400);
  });
});
