/**
 * Routes for per-environment secrets: the project registry credential (GET/PUT/DELETE) and
 * cairn-sdk rotation. Checks authentication, the platform role gate on writes, project access,
 * that no response carries a token, and that saving writes the Secret into deployed namespaces.
 */
jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('../../../src/lib/kube-config', () => ({ loadKubeConfig: jest.fn() }));
const mockStatusClients = jest.fn();
jest.mock('../../../src/lib/app-status', () => ({
  ...jest.requireActual('../../../src/lib/app-status'),
  statusClients: (...a: any[]) => mockStatusClients(...a),
}));
const mockAccess = jest.fn();
jest.mock('../../../src/lib/project-access', () => ({
  requireProjectAccess: (...a: any[]) => mockAccess(...a),
}));
const mockEnsureBaselines = jest.fn(async (..._a: any[]): Promise<any[]> => []);
jest.mock('../../../src/lib/environment-baselines', () => ({
  ensureProjectEnvironmentBaselines: (...a: any[]) => mockEnsureBaselines(...a),
}));

import { MemoryRepo } from '../../helpers/memory-repo';

/** findOne also accepts an array of where clauses (OR), as TypeORM does. */
class OrRepo<T extends Record<string, any>> extends MemoryRepo<T> {
  async findOne(opts: { where?: any } = {}): Promise<T | null> {
    const clauses = Array.isArray(opts.where) ? opts.where : [opts.where];
    for (const where of clauses) {
      const row = await super.findOne({ where });
      if (row) return row;
    }
    return null;
  }
}
const repos = new Map<string, OrRepo<any>>();
const repo = (name: string) => {
  if (!repos.has(name)) repos.set(name, new OrRepo<any>());
  return repos.get(name)!;
};
jest.mock('../../../src/config/database', () => ({
  getDb: jest.fn(async () => ({ getRepository: (e: any) => repo(typeof e === 'string' ? e : e.name), query: jest.fn(async () => []) })),
}));

import express from 'express';
import request from 'supertest';
import router from '../../../src/routes/env-secrets';
import { signSessionToken } from '../../../src/lib/session-token';
import { setEnvSecretApiForTests } from '../../../src/lib/env-secrets';

const PROJECT = '11111111-1111-4111-8111-111111111111';
const ENV_ID = '22222222-2222-4222-8222-222222222222';
const NS = 'shop-development-0123456789abcdef';
const TOKEN = 'ghp_TESTONLYnotarealtoken0000000000000';
const DEVOPS = { id: 'u-devops', email: 'ops@example.test', name: 'Ops', role: 'devops' };
const DEV = { id: 'u-dev', email: 'dev@example.test', name: 'Dev', role: 'developer' };

const secrets = new Map<string, any>();
const sas = new Map<string, any>();
const notFound = () => Object.assign(new Error('not found'), { code: 404 });
const fake = {
  readNamespacedSecret: jest.fn(async ({ name, namespace }: any) => { const s = secrets.get(`${namespace}/${name}`); if (!s) throw notFound(); return s; }),
  createNamespacedSecret: jest.fn(async ({ namespace, body }: any) => { secrets.set(`${namespace}/${body.metadata.name}`, body); return body; }),
  replaceNamespacedSecret: jest.fn(async ({ name, namespace, body }: any) => { secrets.set(`${namespace}/${name}`, body); return body; }),
  deleteNamespacedSecret: jest.fn(async ({ name, namespace }: any) => { if (!secrets.delete(`${namespace}/${name}`)) throw notFound(); return {}; }),
  readNamespacedServiceAccount: jest.fn(async ({ name, namespace }: any) => { const s = sas.get(`${namespace}/${name}`); if (!s) throw notFound(); return JSON.parse(JSON.stringify(s)); }),
  replaceNamespacedServiceAccount: jest.fn(async ({ name, namespace, body }: any) => { sas.set(`${namespace}/${name}`, body); return body; }),
};

let app: express.Express;
let devopsToken = '';
let devToken = '';
const now = () => Math.floor(Date.now() / 1000);

beforeAll(() => {
  process.env.JWT_SECRET = 'env-secrets-route-test';
  process.env.SECRETS_ENCRYPTION_KEY = 's'.repeat(64);
  devopsToken = signSessionToken(DEVOPS as any, { amr: ['pwd'], authTime: now() });
  devToken = signSessionToken(DEV as any, { amr: ['pwd'], authTime: now() });
  setEnvSecretApiForTests(fake as any);
  app = express();
  app.use(express.json());
  app.use('/api', router);
});
afterAll(() => {
  setEnvSecretApiForTests(null);
  delete process.env.SECRETS_ENCRYPTION_KEY;
});
beforeEach(() => {
  repos.clear();
  secrets.clear();
  sas.clear();
  jest.clearAllMocks();
  for (const u of [DEVOPS, DEV]) repo('User').rows.push({ ...u, isActive: true, roleId: null });
  repo('Environment').rows.push({ id: ENV_ID, projectId: PROJECT, name: 'development', namespace: NS, isActive: true });
  repo('Project').rows.push({ id: PROJECT, name: 'shop', isActive: true });
  sas.set(`${NS}/default`, { metadata: { name: 'default', namespace: NS } });
  mockAccess.mockResolvedValue({ ok: true });
});

const as = (t: string) => ({ Authorization: `Bearer ${t}` });
const credUrl = `/api/projects/${PROJECT}/registry-credential`;

describe('registry credential', () => {
  it('requires authentication', async () => {
    expect((await request(app).get(credUrl)).status).toBe(401);
    expect((await request(app).put(credUrl).send({ username: 'u', token: TOKEN })).status).toBe(401);
  });

  it('refuses writes from users without the DevOps or Tech Lead role', async () => {
    const res = await request(app).put(credUrl).set(as(devToken)).send({ username: 'octo', token: TOKEN });
    expect(res.status).toBe(403);
    expect(repo('ProjectRegistryCredential').rows).toHaveLength(0);
    expect((await request(app).delete(credUrl).set(as(devToken))).status).toBe(403);
  });

  it('refuses callers without DevOps access to the project', async () => {
    mockAccess.mockResolvedValue({ ok: false, status: 403, error: 'Forbidden' });
    expect((await request(app).put(credUrl).set(as(devopsToken)).send({ username: 'octo', token: TOKEN })).status).toBe(403);
    expect((await request(app).get(credUrl).set(as(devopsToken))).status).toBe(403);
    expect(mockAccess).toHaveBeenCalledWith(expect.anything(), PROJECT, 'devops');
    expect(repo('ProjectRegistryCredential').rows).toHaveLength(0);
  });

  it('validates the body', async () => {
    const res = await request(app).put(credUrl).set(as(devopsToken)).send({ username: 'octo' });
    expect(res.status).toBe(400);
  });

  it('saves encrypted, writes cairn-registry into deployed namespaces and never returns the token', async () => {
    const res = await request(app).put(credUrl).set(as(devopsToken)).send({ registryHost: 'ghcr.io', username: 'octo', token: TOKEN });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ configured: true, registryHost: 'ghcr.io', username: 'octo', secretName: 'cairn-registry', environments: { development: 'created' } });
    expect(JSON.stringify(res.body)).not.toContain(TOKEN);
    const row = repo('ProjectRegistryCredential').rows[0];
    expect(row.tokenEnc).not.toContain(TOKEN);
    expect(row.updatedBy).toBe(DEVOPS.id);
    const secret = secrets.get(`${NS}/cairn-registry`);
    expect(secret.type).toBe('kubernetes.io/dockerconfigjson');
    expect(sas.get(`${NS}/default`).imagePullSecrets).toEqual([{ name: 'cairn-registry' }]);
    expect(repo('AuditLog').rows.some((a: any) => a.action === 'registry_credential.saved' && !JSON.stringify(a).includes(TOKEN))).toBe(true);

    const get = await request(app).get(credUrl).set(as(devopsToken));
    expect(get.status).toBe(200);
    expect(get.body).toMatchObject({ configured: true, registryHost: 'ghcr.io', username: 'octo' });
    expect(JSON.stringify(get.body)).not.toContain(TOKEN);
    expect(JSON.stringify(get.body)).not.toContain(row.tokenEnc);
  });

  it('delete removes the row, the Secret and the ServiceAccount entry', async () => {
    await request(app).put(credUrl).set(as(devopsToken)).send({ username: 'octo', token: TOKEN });
    const res = await request(app).delete(credUrl).set(as(devopsToken));
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ configured: false, environments: { development: 'deleted' } });
    expect(repo('ProjectRegistryCredential').rows).toHaveLength(0);
    expect(secrets.has(`${NS}/cairn-registry`)).toBe(false);
    expect(sas.get(`${NS}/default`).imagePullSecrets).toEqual([]);
    expect((await request(app).delete(credUrl).set(as(devopsToken))).status).toBe(404);
    expect((await request(app).get(credUrl).set(as(devopsToken))).body).toMatchObject({ configured: false });
  });

  it('writes extra names right away, deletes a dropped one, and returns the list', async () => {
    const res = await request(app).put(credUrl).set(as(devopsToken)).send({ username: 'octo', token: TOKEN, extraSecretNames: ['ghcr-pull', 'regcred'] });
    expect(res.status).toBe(200);
    expect(res.body.extraSecretNames).toEqual(['ghcr-pull', 'regcred']);
    expect(secrets.get(`${NS}/ghcr-pull`).metadata.labels['platform.io/registry-alias']).toBe('true');
    expect(secrets.has(`${NS}/regcred`)).toBe(true);
    // No token: the stored one is kept (only the extra names change).
    const next = await request(app).put(credUrl).set(as(devopsToken)).send({ username: 'octo', extraSecretNames: 'ghcr-pull' });
    expect(next.status).toBe(200);
    expect(next.body.extraSecretNames).toEqual(['ghcr-pull']);
    expect(secrets.has(`${NS}/regcred`)).toBe(false);
    expect(secrets.has(`${NS}/ghcr-pull`)).toBe(true);
    expect((await request(app).put(credUrl).set(as(devopsToken)).send({ username: 'octo', token: TOKEN, extraSecretNames: ['cairn-sdk'] })).status).toBe(400);
    await request(app).delete(credUrl).set(as(devopsToken));
    expect(secrets.has(`${NS}/ghcr-pull`)).toBe(false);
  });

  it('applies the baseline of an environment whose namespace cannot be written yet, then reports its outcome', async () => {
    const STAGING_NS = 'shop-staging-0123456789abcdef';
    repo('Environment').rows.push({ id: 'env-staging', projectId: PROJECT, name: 'staging', namespace: STAGING_NS, isActive: true });
    fake.readNamespacedSecret.mockImplementation(async ({ name, namespace }: any) => {
      if (namespace === STAGING_NS) throw Object.assign(new Error('forbidden'), { code: 403 });
      const s = secrets.get(`${namespace}/${name}`); if (!s) throw notFound(); return s;
    });
    mockEnsureBaselines.mockResolvedValueOnce([{ environment: 'staging', namespace: STAGING_NS, baseline: 'applied', secrets: { registry: 'created', warnings: [] } }]);
    const res = await request(app).put(credUrl).set(as(devopsToken)).send({ username: 'octo', token: TOKEN });
    expect(res.status).toBe(200);
    expect(mockEnsureBaselines).toHaveBeenCalledWith(PROJECT, undefined, ['staging']);
    expect(res.body.environments).toEqual({ development: 'created', staging: 'created' });
    fake.readNamespacedSecret.mockImplementation(async ({ name, namespace }: any) => { const s = secrets.get(`${namespace}/${name}`); if (!s) throw notFound(); return s; });
  });

  it('rejects a malformed project id', async () => {
    expect((await request(app).get('/api/projects/not-a-uuid/registry-credential').set(as(devopsToken))).status).toBe(404);
  });
});

describe('cairn-sdk rotation', () => {
  const rotateUrl = `/api/projects/${PROJECT}/environments/${ENV_ID}/sdk-secret/rotate`;

  it('is limited to the DevOps / Tech Lead role and project access', async () => {
    expect((await request(app).post(rotateUrl)).status).toBe(401);
    expect((await request(app).post(rotateUrl).set(as(devToken))).status).toBe(403);
    mockAccess.mockResolvedValue({ ok: false, status: 404, error: 'Project not found' });
    expect((await request(app).post(rotateUrl).set(as(devopsToken))).status).toBe(404);
    expect(repo('SdkCredential').rows).toHaveLength(0);
  });

  it('revokes the old token, mints a new one, writes the Secret and returns no token', async () => {
    repo('SdkCredential').rows.push({ id: 'old', projectId: PROJECT, environmentId: ENV_ID, managed: true, status: 'active', token: 'sdk_live_oldtoken0000000000000000000000' });
    const res = await request(app).post(rotateUrl).set(as(devopsToken));
    expect(res.status).toBe(200);
    expect(res.body.secret).toBe('created');
    const rows = repo('SdkCredential').rows;
    expect(rows.find((t: any) => t.id === 'old').status).toBe('revoked');
    const fresh = rows.find((t: any) => t.status === 'active');
    expect(res.body.tokenId).toBe(fresh.id);
    expect(JSON.stringify(res.body)).not.toContain(fresh.token);
    expect(Buffer.from(secrets.get(`${NS}/cairn-sdk`).data.PLATFORM_SDK_TOKEN, 'base64').toString()).toBe(fresh.token);
    expect(Buffer.from(secrets.get(`${NS}/cairn-sdk`).data.PLATFORM_PROJECT_NAME, 'base64').toString()).toBe('shop');
    expect(Buffer.from(secrets.get(`${NS}/cairn-sdk`).data.PLATFORM_ENVIRONMENT, 'base64').toString()).toBe('development');

    const status = await request(app).get(`/api/projects/${PROJECT}/environments/development/sdk-secret`).set(as(devopsToken));
    expect(status.status).toBe(200);
    expect(status.body).toMatchObject({ secretName: 'cairn-sdk', environmentId: ENV_ID, token: { id: fresh.id } });
    expect(JSON.stringify(status.body)).not.toContain(fresh.token);
  });

  it('answers 404 for an unknown environment', async () => {
    const res = await request(app).post(`/api/projects/${PROJECT}/environments/33333333-3333-4333-8333-333333333333/sdk-secret/rotate`).set(as(devopsToken));
    expect(res.status).toBe(404);
  });
});

describe('moving to Cairn-managed secrets', () => {
  const adoptUrl = `/api/projects/${PROJECT}/secret-migration/adopt-aliases`;
  const detectUrl = `/api/projects/${PROJECT}/environments/${ENV_ID}/secret-migration`;

  /** The user's own Secret exists: create says 409 and the admission policy refuses the replace. */
  function userSecretExists(name: string) {
    secrets.set(`${NS}/${name}`, { metadata: { name, namespace: NS }, type: 'kubernetes.io/dockerconfigjson', data: { '.dockerconfigjson': 'dXNlcg==' } });
    fake.createNamespacedSecret.mockImplementation(async ({ namespace, body }: any) => {
      if (secrets.has(`${namespace}/${body.metadata.name}`)) throw Object.assign(new Error('exists'), { code: 409 });
      secrets.set(`${namespace}/${body.metadata.name}`, body); return body;
    });
    fake.replaceNamespacedSecret.mockImplementation(async ({ name, namespace, body }: any) => {
      const cur = secrets.get(`${namespace}/${name}`);
      if (cur && !['cairn-registry', 'cairn-sdk'].includes(name) && cur.metadata?.labels?.['platform.io/registry-alias'] !== 'true') {
        throw Object.assign(new Error('denied by platform-project-secrets'), { code: 403 });
      }
      secrets.set(`${namespace}/${name}`, body); return body;
    });
  }
  afterEach(() => {
    fake.createNamespacedSecret.mockImplementation(async ({ namespace, body }: any) => { secrets.set(`${namespace}/${body.metadata.name}`, body); return body; });
    fake.replaceNamespacedSecret.mockImplementation(async ({ name, namespace, body }: any) => { secrets.set(`${namespace}/${name}`, body); return body; });
    mockStatusClients.mockReset();
  });

  it('adopt is limited to writers and needs a stored credential', async () => {
    expect((await request(app).post(adoptUrl).send({ names: ['ghcr-pull'] })).status).toBe(401);
    expect((await request(app).post(adoptUrl).set(as(devToken)).send({ names: ['ghcr-pull'] })).status).toBe(403);
    expect((await request(app).post(adoptUrl).set(as(devopsToken)).send({ names: ['ghcr-pull'] })).status).toBe(409);
    expect((await request(app).post(adoptUrl).set(as(devopsToken)).send({ names: [] })).status).toBe(400);
    expect((await request(app).post(adoptUrl).set(as(devopsToken)).send({ names: ['cairn-sdk'] })).status).toBe(400);
  });

  it('dry run reports the change and writes nothing', async () => {
    await request(app).put(credUrl).set(as(devopsToken)).send({ username: 'octo', token: TOKEN });
    jest.clearAllMocks();
    const res = await request(app).post(adoptUrl).set(as(devopsToken)).send({ names: ['ghcr-pull'], dryRun: true });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ dryRun: true, added: ['ghcr-pull'], extraSecretNames: ['ghcr-pull'] });
    expect(repo('ProjectRegistryCredential').rows[0].extraSecretNames).toBeNull();
    expect(fake.createNamespacedSecret).not.toHaveBeenCalled();
    expect(repo('AuditLog').rows.some((a: any) => a.action === 'secret_migration.aliases_adopted')).toBe(false);
  });

  it("lists the name, leaves the user's own Secret alone, reports it as pending and audits", async () => {
    await request(app).put(credUrl).set(as(devopsToken)).send({ username: 'octo', token: TOKEN });
    userSecretExists('ghcr-pull');
    const res = await request(app).post(adoptUrl).set(as(devopsToken)).send({ names: ['ghcr-pull'] });
    expect(res.status).toBe(200);
    expect(res.body.extraSecretNames).toEqual(['ghcr-pull']);
    expect(res.body.pending).toEqual([{ environment: 'development', secret: 'ghcr-pull' }]);
    expect(res.body.next).toContain('platformctl secrets migrate --dry-run');
    expect(secrets.get(`${NS}/ghcr-pull`).data['.dockerconfigjson']).toBe('dXNlcg==');
    expect(fake.deleteNamespacedSecret).not.toHaveBeenCalledWith(expect.objectContaining({ name: 'ghcr-pull' }));
    const audit = repo('AuditLog').rows.find((a: any) => a.action === 'secret_migration.aliases_adopted');
    expect(audit).toBeTruthy();
    expect(JSON.stringify(audit)).not.toContain(TOKEN);
    expect(JSON.stringify(res.body)).not.toContain(TOKEN);
  });

  it('writes the alias at once when no Secret of that name exists', async () => {
    await request(app).put(credUrl).set(as(devopsToken)).send({ username: 'octo', token: TOKEN });
    const res = await request(app).post(adoptUrl).set(as(devopsToken)).send({ names: 'regcred' });
    expect(res.status).toBe(200);
    expect(res.body.pending).toEqual([]);
    expect(res.body.next).toBeUndefined();
    expect(secrets.get(`${NS}/regcred`).metadata.labels['platform.io/registry-alias']).toBe('true');
  });

  it('detection reads only workloads and classifies their Secret references', async () => {
    await request(app).put(credUrl).set(as(devopsToken)).send({ registryHost: 'ghcr.io', username: 'octo', token: TOKEN });
    const core = {
      readNamespace: jest.fn(async () => ({ metadata: { name: NS, labels: { 'platform.io/project': PROJECT, 'platform.io/env': 'development' } } })),
      readNamespacedSecret: jest.fn(async () => { throw new Error('must not read Secrets'); }),
      listNamespacedSecret: jest.fn(async () => { throw new Error('must not list Secrets'); }),
    };
    const apps = {
      listNamespacedDeployment: jest.fn(async () => ({ items: [{ metadata: { name: 'web' }, spec: { template: { spec: {
        imagePullSecrets: [{ name: 'ghcr-pull' }],
        containers: [{ name: 'app', image: 'ghcr.io/acme/web:1', envFrom: [{ secretRef: { name: 'app-env' } }],
          env: [{ name: 'PLATFORM_SDK_TOKEN', valueFrom: { secretKeyRef: { name: 'app-sdk', key: 'PLATFORM_SDK_TOKEN' } } }] }],
      } } } }] })),
      listNamespacedStatefulSet: jest.fn(async () => ({ items: [] })),
    };
    mockStatusClients.mockReturnValue({ core, apps });
    const res = await request(app).get(detectUrl).set(as(devopsToken));
    expect(res.status).toBe(200);
    expect(res.body.registryHost).toBe('ghcr.io');
    expect(res.body.items).toEqual([
      expect.objectContaining({ kind: 'registry', secret: 'ghcr-pull', status: 'adopt', workloads: ['Deployment/web'] }),
      expect.objectContaining({ kind: 'sdk', secret: 'app-sdk', keys: ['PLATFORM_SDK_TOKEN'], replacement: 'cairn-sdk' }),
    ]);
    expect(res.body.unverified).toEqual([{ secret: 'app-env', workloads: ['Deployment/web'] }]);
    expect(res.body.command).toBe(`platformctl secrets migrate --dry-run --namespace ${NS}`);
    expect(core.readNamespacedSecret).not.toHaveBeenCalled();
    expect(core.listNamespacedSecret).not.toHaveBeenCalled();
  });
});
