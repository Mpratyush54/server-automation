/**
 * Per-environment secrets (lib/env-secrets.ts): the cairn-sdk Secret with an environment-bound
 * SDK token (created, reused without minting, rewritten when stale, rotated, revoked), the
 * cairn-registry dockerconfigjson Secret with the default ServiceAccount's imagePullSecrets, and
 * encryption at rest of the stored registry token. The Kubernetes client is a fake.
 */
jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('../../../src/lib/kube-config', () => ({ loadKubeConfig: jest.fn() }));

import { MemoryRepo } from '../../helpers/memory-repo';

const repos = new Map<string, MemoryRepo<any>>();
const repo = (name: string) => {
  if (!repos.has(name)) repos.set(name, new MemoryRepo<any>());
  return repos.get(name)!;
};
jest.mock('../../../src/config/database', () => ({
  getDb: jest.fn(async () => ({ getRepository: (e: any) => repo(typeof e === 'string' ? e : e.name) })),
}));

import {
  DEFAULT_PLATFORM_SDK_URL,
  EnvSecretApi,
  REGISTRY_ALIAS_LABEL,
  REGISTRY_SECRET_NAME,
  SDK_SECRET_NAME,
  applyRegistrySecret,
  parseExtraSecretNames,
  buildRegistrySecret,
  ensureEnvironmentSdkSecret,
  ensureEnvironmentSecrets,
  envChecksum,
  ensureServiceAccountPullSecret,
  loadRegistryCredential,
  platformSdkUrl,
  publicRegistryView,
  revokeEnvironmentSdkSecret,
  rotateEnvironmentSdkSecret,
  saveRegistryCredential,
  syncProjectRegistrySecrets,
  validateRegistryInput,
} from '../../../src/lib/env-secrets';

const PROJECT = '11111111-1111-4111-8111-111111111111';
const ENV = { id: '22222222-2222-4222-8222-222222222222', name: 'development', namespace: 'shop-development-0123456789abcdef', projectName: 'shop' };
const NS = ENV.namespace;
const READ_PACKAGES_TOKEN = 'ghp_TESTONLYnotarealtoken0000000000000';

const notFound = () => Object.assign(new Error('not found'), { code: 404 });
const decode = (v: string) => Buffer.from(v, 'base64').toString('utf8');

/** In-memory Secrets and ServiceAccounts keyed by namespace/name. */
function fakeApi() {
  const secrets = new Map<string, any>();
  const sas = new Map<string, any>();
  let rv = 1;
  const key = (ns: string, name: string) => `${ns}/${name}`;
  const api = {
    secrets, sas,
    readNamespacedSecret: jest.fn(async ({ name, namespace }: any) => {
      const s = secrets.get(key(namespace, name));
      if (!s) throw notFound();
      return JSON.parse(JSON.stringify(s));
    }),
    createNamespacedSecret: jest.fn(async ({ namespace, body }: any) => {
      if (secrets.has(key(namespace, body.metadata.name))) throw Object.assign(new Error('exists'), { code: 409 });
      secrets.set(key(namespace, body.metadata.name), { ...body, metadata: { ...body.metadata, resourceVersion: String(rv++) } });
      return body;
    }),
    replaceNamespacedSecret: jest.fn(async ({ name, namespace, body }: any) => {
      if (!secrets.has(key(namespace, name))) throw notFound();
      secrets.set(key(namespace, name), { ...body, metadata: { ...body.metadata, resourceVersion: String(rv++) } });
      return body;
    }),
    deleteNamespacedSecret: jest.fn(async ({ name, namespace }: any) => {
      if (!secrets.delete(key(namespace, name))) throw notFound();
      return {};
    }),
    readNamespacedServiceAccount: jest.fn(async ({ name, namespace }: any) => {
      const sa = sas.get(key(namespace, name));
      if (!sa) throw notFound();
      return JSON.parse(JSON.stringify(sa));
    }),
    replaceNamespacedServiceAccount: jest.fn(async ({ name, namespace, body }: any) => {
      sas.set(key(namespace, name), body);
      return body;
    }),
  };
  return api;
}

let api: ReturnType<typeof fakeApi>;
beforeEach(() => {
  repos.clear();
  api = fakeApi();
  api.sas.set(`${NS}/default`, { metadata: { name: 'default', namespace: NS, resourceVersion: '7' }, secrets: [], imagePullSecrets: [{ name: 'other-pull' }] });
  process.env.SECRETS_ENCRYPTION_KEY = 'e'.repeat(64);
  delete process.env.PLATFORM_SDK_URL;
});
afterAll(() => { delete process.env.SECRETS_ENCRYPTION_KEY; });

const client = () => api as unknown as EnvSecretApi;

describe('cairn-sdk', () => {
  it('mints one environment-bound server token and writes the URL, token, project and environment', async () => {
    const r = await ensureEnvironmentSdkSecret(PROJECT, ENV, NS, client());
    expect(r).toMatchObject({ outcome: 'created', minted: true });
    const tokens = repo('SdkCredential').rows;
    expect(tokens).toHaveLength(1);
    expect(tokens[0]).toMatchObject({ projectId: PROJECT, environmentId: ENV.id, managed: true, kind: 'server', status: 'active' });
    expect(tokens[0].token).toMatch(/^sdk_live_[0-9a-f]{32}$/);
    const secret = api.secrets.get(`${NS}/${SDK_SECRET_NAME}`);
    expect(secret.type).toBe('Opaque');
    expect(Object.keys(secret.data).sort()).toEqual(['PLATFORM_ENVIRONMENT', 'PLATFORM_PROJECT_NAME', 'PLATFORM_SDK_TOKEN', 'PLATFORM_URL']);
    expect(decode(secret.data.PLATFORM_PROJECT_NAME)).toBe('shop');
    expect(decode(secret.data.PLATFORM_ENVIRONMENT)).toBe('development');
    expect(decode(secret.data.PLATFORM_URL)).toBe(DEFAULT_PLATFORM_SDK_URL);
    expect(decode(secret.data.PLATFORM_SDK_TOKEN)).toBe(tokens[0].token);
    expect(secret.metadata.labels).toMatchObject({ 'app.kubernetes.io/managed-by': 'platform', 'platform.io/project': PROJECT, 'platform.io/env': 'development' });
  });

  it('reuses the active token on later deploys: no new token and no write when nothing changed', async () => {
    await ensureEnvironmentSdkSecret(PROJECT, ENV, NS, client());
    api.createNamespacedSecret.mockClear();
    const r = await ensureEnvironmentSdkSecret(PROJECT, ENV, NS, client());
    expect(r).toMatchObject({ outcome: 'unchanged', minted: false });
    expect(repo('SdkCredential').rows).toHaveLength(1);
    expect(api.createNamespacedSecret).not.toHaveBeenCalled();
    expect(api.replaceNamespacedSecret).not.toHaveBeenCalled();
  });

  it('rewrites a Secret whose URL or token went stale, keeping the token', async () => {
    await ensureEnvironmentSdkSecret(PROJECT, ENV, NS, client());
    process.env.PLATFORM_SDK_URL = 'https://api.example.test/';
    expect(platformSdkUrl()).toBe('https://api.example.test');
    const r = await ensureEnvironmentSdkSecret(PROJECT, ENV, NS, client());
    expect(r.outcome).toBe('updated');
    expect(repo('SdkCredential').rows).toHaveLength(1);
    const secret = api.secrets.get(`${NS}/${SDK_SECRET_NAME}`);
    expect(decode(secret.data.PLATFORM_URL)).toBe('https://api.example.test');
    expect(api.replaceNamespacedSecret.mock.calls[0][0].body.metadata.resourceVersion).toBeDefined();
  });

  it('rewrites PLATFORM_PROJECT_NAME after a rename without minting a token', async () => {
    await ensureEnvironmentSdkSecret(PROJECT, ENV, NS, client());
    const r = await ensureEnvironmentSdkSecret(PROJECT, { ...ENV, projectName: 'shop-renamed' }, NS, client());
    expect(r).toMatchObject({ outcome: 'updated', minted: false });
    expect(decode(api.secrets.get(`${NS}/${SDK_SECRET_NAME}`).data.PLATFORM_PROJECT_NAME)).toBe('shop-renamed');
  });

  it('mints a new token when the managed one was revoked (e.g. deleted in the portal)', async () => {
    await ensureEnvironmentSdkSecret(PROJECT, ENV, NS, client());
    repo('SdkCredential').rows[0].status = 'revoked';
    const r = await ensureEnvironmentSdkSecret(PROJECT, ENV, NS, client());
    expect(r).toMatchObject({ outcome: 'updated', minted: true });
    const active = repo('SdkCredential').rows.filter((t) => t.status === 'active');
    expect(active).toHaveLength(1);
    expect(decode(api.secrets.get(`${NS}/${SDK_SECRET_NAME}`).data.PLATFORM_SDK_TOKEN)).toBe(active[0].token);
  });

  it('does not reuse portal-made or other environments\' tokens', async () => {
    repo('SdkCredential').rows.push({ id: 'p', projectId: PROJECT, environmentId: null, managed: false, token: 'sdk_live_portal', status: 'active' });
    repo('SdkCredential').rows.push({ id: 'o', projectId: PROJECT, environmentId: 'other-env', managed: true, token: 'sdk_live_other', status: 'active' });
    const r = await ensureEnvironmentSdkSecret(PROJECT, ENV, NS, client());
    expect(r.minted).toBe(true);
    expect(decode(api.secrets.get(`${NS}/${SDK_SECRET_NAME}`).data.PLATFORM_SDK_TOKEN)).not.toMatch(/portal|other/);
  });

  it('rotation revokes the old token, mints a new one and rewrites the Secret', async () => {
    await ensureEnvironmentSdkSecret(PROJECT, ENV, NS, client());
    const old = repo('SdkCredential').rows[0].token;
    const r = await rotateEnvironmentSdkSecret(PROJECT, ENV, NS, client());
    expect(r.outcome).toBe('updated');
    const rows = repo('SdkCredential').rows;
    expect(rows.find((t) => t.token === old)!.status).toBe('revoked');
    const fresh = rows.find((t) => t.status === 'active')!;
    expect(fresh.id).toBe(r.tokenId);
    expect(fresh.token).not.toBe(old);
    expect(decode(api.secrets.get(`${NS}/${SDK_SECRET_NAME}`).data.PLATFORM_SDK_TOKEN)).toBe(fresh.token);
  });

  it('rotation reports a namespace that cannot be written without throwing (token already rotated)', async () => {
    api.readNamespacedSecret.mockRejectedValueOnce(Object.assign(new Error('forbidden'), { code: 403 }));
    const r = await rotateEnvironmentSdkSecret(PROJECT, ENV, NS, client());
    expect(r.outcome).toBe('error');
    expect(r.error).toContain('403');
    expect(repo('SdkCredential').rows.filter((t) => t.status === 'active')).toHaveLength(1);
  });

  it('revocation revokes the managed token and deletes the Secret; a missing Secret is fine', async () => {
    await ensureEnvironmentSdkSecret(PROJECT, ENV, NS, client());
    expect(await revokeEnvironmentSdkSecret(PROJECT, ENV, NS, client())).toEqual({ revoked: 1, secret: 'deleted' });
    expect(api.secrets.has(`${NS}/${SDK_SECRET_NAME}`)).toBe(false);
    expect(await revokeEnvironmentSdkSecret(PROJECT, ENV, NS, client())).toEqual({ revoked: 0, secret: 'absent' });
  });
});

describe('registry credential', () => {
  it('validates input and defaults the host to ghcr.io', () => {
    expect(validateRegistryInput({ username: 'octo', token: 't0k' })).toEqual({ ok: true, value: { registryHost: 'ghcr.io', username: 'octo', token: 't0k' } });
    expect(validateRegistryInput({ registryHost: 'https://Registry.Example.com:5000/', username: 'u', token: 't' }))
      .toEqual({ ok: true, value: { registryHost: 'registry.example.com:5000', username: 'u', token: 't' } });
    expect(validateRegistryInput({ registryHost: 'evil host/x', username: 'u', token: 't' }).ok).toBe(false);
    expect(validateRegistryInput({ username: 'a:b', token: 't' }).ok).toBe(false);
    expect(validateRegistryInput({ username: 'u' }).ok).toBe(false);
    expect(validateRegistryInput({ username: 'u', token: 'has space' }).ok).toBe(false);
  });

  it('stores the token encrypted and never exposes it in the public view', async () => {
    const row = await saveRegistryCredential(PROJECT, { registryHost: 'ghcr.io', username: 'octo', token: READ_PACKAGES_TOKEN }, 'user-1');
    const stored = repo('ProjectRegistryCredential').rows[0];
    expect(stored.tokenEnc).not.toContain(READ_PACKAGES_TOKEN);
    expect(stored.tokenEnc.split(':')).toHaveLength(3); // iv:tag:ciphertext (aes-256-gcm)
    expect(JSON.stringify(publicRegistryView(row as any))).not.toContain(READ_PACKAGES_TOKEN);
    expect(JSON.stringify(publicRegistryView(row as any))).not.toContain(stored.tokenEnc);
    expect(await loadRegistryCredential(PROJECT)).toEqual({ registryHost: 'ghcr.io', username: 'octo', token: READ_PACKAGES_TOKEN, extraSecretNames: [] });
    // Saving again replaces the single row of the project.
    await saveRegistryCredential(PROJECT, { registryHost: 'ghcr.io', username: 'octo2', token: 'second' }, 'user-1');
    expect(repo('ProjectRegistryCredential').rows).toHaveLength(1);
    expect((await loadRegistryCredential(PROJECT))!.username).toBe('octo2');
  });

  it('builds a dockerconfigjson Secret for the registry host', () => {
    const s = buildRegistrySecret(NS, PROJECT, 'development', { registryHost: 'ghcr.io', username: 'octo', token: 'abc' });
    expect(s.type).toBe('kubernetes.io/dockerconfigjson');
    expect(Object.keys(s.data)).toEqual(['.dockerconfigjson']);
    const cfg = JSON.parse(decode(s.data['.dockerconfigjson']));
    expect(cfg.auths['ghcr.io']).toEqual({ username: 'octo', password: 'abc', auth: Buffer.from('octo:abc').toString('base64') });
  });

  it('writes cairn-registry and adds it to the default ServiceAccount, keeping other entries', async () => {
    const cred = { registryHost: 'ghcr.io', username: 'octo', token: 'abc' };
    expect(await applyRegistrySecret(PROJECT, ENV, cred, NS, client())).toEqual({ secret: 'created', serviceAccount: 'added' });
    const sa = api.sas.get(`${NS}/default`);
    expect(sa.imagePullSecrets).toEqual([{ name: 'other-pull' }, { name: REGISTRY_SECRET_NAME }]);
    expect(sa.secrets).toEqual([]);
    expect(sa.metadata.resourceVersion).toBe('7');
    // Second apply: nothing to do.
    api.replaceNamespacedServiceAccount.mockClear();
    expect(await applyRegistrySecret(PROJECT, ENV, cred, NS, client())).toEqual({ secret: 'unchanged', serviceAccount: 'unchanged' });
    expect(api.replaceNamespacedServiceAccount).not.toHaveBeenCalled();
    // New token: the Secret is replaced.
    expect((await applyRegistrySecret(PROJECT, ENV, { ...cred, token: 'new' }, NS, client())).secret).toBe('updated');
  });

  it('replaces a hand-made Opaque cairn-registry (type is immutable) by delete + create', async () => {
    api.secrets.set(`${NS}/${REGISTRY_SECRET_NAME}`, { type: 'Opaque', metadata: { name: REGISTRY_SECRET_NAME, namespace: NS }, data: { x: 'eQ==' } });
    const r = await applyRegistrySecret(PROJECT, ENV, { registryHost: 'ghcr.io', username: 'o', token: 't' }, NS, client());
    expect(r.secret).toBe('updated');
    expect(api.deleteNamespacedSecret).toHaveBeenCalled();
    expect(api.secrets.get(`${NS}/${REGISTRY_SECRET_NAME}`).type).toBe('kubernetes.io/dockerconfigjson');
  });

  it('without a credential removes the Secret and only the cairn-registry ServiceAccount entry', async () => {
    await applyRegistrySecret(PROJECT, ENV, { registryHost: 'ghcr.io', username: 'o', token: 't' }, NS, client());
    expect(await applyRegistrySecret(PROJECT, ENV, null, NS, client())).toEqual({ secret: 'deleted', serviceAccount: 'removed' });
    expect(api.secrets.has(`${NS}/${REGISTRY_SECRET_NAME}`)).toBe(false);
    expect(api.sas.get(`${NS}/default`).imagePullSecrets).toEqual([{ name: 'other-pull' }]);
    expect(await applyRegistrySecret(PROJECT, ENV, null, NS, client())).toEqual({ secret: 'absent', serviceAccount: 'unchanged' });
  });

  it('waits for the default ServiceAccount of a new namespace, then reports it missing', async () => {
    api.sas.clear();
    expect(await ensureServiceAccountPullSecret(NS, true, client(), [0, 0])).toBe('missing');
    expect(api.readNamespacedServiceAccount).toHaveBeenCalledTimes(3);
    api.readNamespacedServiceAccount.mockRejectedValueOnce(notFound());
    api.sas.set(`${NS}/default`, { metadata: { name: 'default' } });
    expect(await ensureServiceAccountPullSecret(NS, true, client(), [0])).toBe('added');
    expect(api.sas.get(`${NS}/default`).imagePullSecrets).toEqual([{ name: REGISTRY_SECRET_NAME }]);
  });

  it('syncs every active environment and skips namespaces not deployed yet', async () => {
    repo('Environment').rows.push(
      { id: ENV.id, projectId: PROJECT, name: 'development', namespace: NS, isActive: true },
      { id: 'e2', projectId: PROJECT, name: 'production', namespace: 'shop-production-x', isActive: true },
    );
    await saveRegistryCredential(PROJECT, { registryHost: 'ghcr.io', username: 'o', token: 't' }, null);
    api.readNamespacedSecret.mockImplementation(async ({ name, namespace }: any) => {
      if (namespace === 'shop-production-x') throw Object.assign(new Error('namespaces "x" not found'), { code: 404 });
      const s = api.secrets.get(`${namespace}/${name}`);
      if (!s) throw notFound();
      return s;
    });
    api.createNamespacedSecret.mockImplementation(async ({ namespace, body }: any) => {
      if (namespace === 'shop-production-x') throw Object.assign(new Error('namespaces "x" not found'), { code: 404 });
      api.secrets.set(`${namespace}/${body.metadata.name}`, body);
      return body;
    });
    expect(await syncProjectRegistrySecrets(PROJECT, client())).toEqual({ development: 'created', production: 'not-deployed' });
  });
});

describe('deploy hook', () => {
  it('writes both Secrets and never throws; failures become value-free warnings', async () => {
    await saveRegistryCredential(PROJECT, { registryHost: 'ghcr.io', username: 'octo', token: READ_PACKAGES_TOKEN }, null);
    const ok = await ensureEnvironmentSecrets(PROJECT, ENV, NS, client());
    expect(ok).toEqual({ sdk: 'created', env: 'created', envChecksum: envChecksum({}), registry: 'created', serviceAccount: 'added', warnings: [] });

    api.readNamespacedSecret.mockRejectedValue(Object.assign(new Error('secrets "cairn-sdk" is forbidden'), { code: 403 }));
    const bad = await ensureEnvironmentSecrets(PROJECT, ENV, NS, client());
    expect(bad.warnings).toHaveLength(3);
    const text = bad.warnings.join(' ');
    expect(text).toContain('HTTP 403');
    expect(text).not.toContain(READ_PACKAGES_TOKEN);
    expect(text).not.toContain(repo('SdkCredential').rows[0].token);
  });

  it('removes a stale cairn-registry when the project has no credential', async () => {
    api.secrets.set(`${NS}/${REGISTRY_SECRET_NAME}`, { type: 'kubernetes.io/dockerconfigjson', metadata: { name: REGISTRY_SECRET_NAME }, data: {} });
    const r = await ensureEnvironmentSecrets(PROJECT, ENV, NS, client());
    expect(r.registry).toBe('deleted');
  });
});

describe('registry aliases (manifests that name their own imagePullSecrets)', () => {
  const CRED = { registryHost: 'ghcr.io', username: 'octo', token: READ_PACKAGES_TOKEN, extraSecretNames: ['ghcr-pull'] };
  /** The platform-project-secrets admission policy: only labeled aliases (or fixed names) may be replaced or deleted. */
  function withAdmission() {
    const isOurs = (s: any) => ['cairn-registry', 'cairn-sdk', 'source-registry'].includes(s?.metadata?.name) || s?.metadata?.labels?.[REGISTRY_ALIAS_LABEL] === 'true';
    const replace = api.replaceNamespacedSecret.getMockImplementation()!;
    const del = api.deleteNamespacedSecret.getMockImplementation()!;
    api.replaceNamespacedSecret.mockImplementation(async (p: any) => {
      const cur = api.secrets.get(`${p.namespace}/${p.name}`);
      if (cur && !isOurs(cur)) throw Object.assign(new Error('denied by admission policy'), { code: 422 });
      return replace(p);
    });
    api.deleteNamespacedSecret.mockImplementation(async (p: any) => {
      const cur = api.secrets.get(`${p.namespace}/${p.name}`);
      if (cur && !isOurs(cur)) throw Object.assign(new Error('denied by admission policy'), { code: 422 });
      return del(p);
    });
  }

  it('parses and validates extra names', () => {
    expect(parseExtraSecretNames(undefined)).toEqual({ ok: true, value: undefined });
    expect(parseExtraSecretNames(null)).toEqual({ ok: true, value: [] });
    expect(parseExtraSecretNames('ghcr-pull, regcred ghcr-pull')).toEqual({ ok: true, value: ['ghcr-pull', 'regcred'] });
    expect(parseExtraSecretNames(['ghcr-pull'])).toEqual({ ok: true, value: ['ghcr-pull'] });
    expect(parseExtraSecretNames(['Bad_Name']).ok).toBe(false);
    expect(parseExtraSecretNames(['cairn-sdk']).ok).toBe(false);
    expect(parseExtraSecretNames(['a', 'b', 'c', 'd', 'e', 'f']).ok).toBe(false);
    expect(parseExtraSecretNames([1]).ok).toBe(false);
    expect(validateRegistryInput({ username: 'octo', token: 't', extraSecretNames: ['ghcr-pull'] }))
      .toEqual({ ok: true, value: { registryHost: 'ghcr.io', username: 'octo', token: 't', extraSecretNames: ['ghcr-pull'] } });
    expect(validateRegistryInput({ username: 'octo', token: 't', extraSecretNames: ['cairn-registry'] }).ok).toBe(false);
  });

  it('stores the list; a save without extraSecretNames keeps it and an empty list clears it', async () => {
    await saveRegistryCredential(PROJECT, CRED, null);
    expect((await loadRegistryCredential(PROJECT))!.extraSecretNames).toEqual(['ghcr-pull']);
    await saveRegistryCredential(PROJECT, { registryHost: 'ghcr.io', username: 'octo', token: 'next' }, null);
    expect((await loadRegistryCredential(PROJECT))!.extraSecretNames).toEqual(['ghcr-pull']);
    expect(publicRegistryView(repo('ProjectRegistryCredential').rows[0])).toMatchObject({ extraSecretNames: ['ghcr-pull'] });
    await saveRegistryCredential(PROJECT, { registryHost: 'ghcr.io', username: 'octo', token: 'next', extraSecretNames: [] }, null);
    expect((await loadRegistryCredential(PROJECT))!.extraSecretNames).toEqual([]);
  });

  it('writes the same dockerconfigjson under each extra name, labeled, and keeps the ServiceAccount on cairn-registry', async () => {
    withAdmission();
    const r = await applyRegistrySecret(PROJECT, ENV, CRED, NS, client());
    expect(r).toEqual({ secret: 'created', serviceAccount: 'added', aliases: { 'ghcr-pull': 'created' } });
    const alias = api.secrets.get(`${NS}/ghcr-pull`);
    const main = api.secrets.get(`${NS}/${REGISTRY_SECRET_NAME}`);
    expect(alias.type).toBe('kubernetes.io/dockerconfigjson');
    expect(alias.data).toEqual(main.data);
    expect(alias.metadata.labels).toMatchObject({ [REGISTRY_ALIAS_LABEL]: 'true', 'app.kubernetes.io/managed-by': 'platform', 'platform.io/env': 'development' });
    expect(main.metadata.labels[REGISTRY_ALIAS_LABEL]).toBeUndefined();
    expect(api.sas.get(`${NS}/default`).imagePullSecrets).toEqual([{ name: 'other-pull' }, { name: REGISTRY_SECRET_NAME }]);
    // The alias is never read (no get rights on arbitrary names): an existing one is replaced.
    const again = await applyRegistrySecret(PROJECT, ENV, { ...CRED, token: 'rotated' }, NS, client());
    expect(again.aliases).toEqual({ 'ghcr-pull': 'updated' });
    expect(decode(api.secrets.get(`${NS}/ghcr-pull`).data['.dockerconfigjson'])).toContain('rotated');
    expect(api.readNamespacedSecret.mock.calls.some(([p]: any) => p.name === 'ghcr-pull')).toBe(false);
  });

  it('leaves a Secret of that name it did not create alone and says so in the deploy warnings', async () => {
    withAdmission();
    api.secrets.set(`${NS}/ghcr-pull`, { type: 'kubernetes.io/dockerconfigjson', metadata: { name: 'ghcr-pull' }, data: { '.dockerconfigjson': 'dXNlcg==' } });
    expect((await applyRegistrySecret(PROJECT, ENV, CRED, NS, client())).aliases).toEqual({ 'ghcr-pull': 'conflict' });
    expect(api.secrets.get(`${NS}/ghcr-pull`).data['.dockerconfigjson']).toBe('dXNlcg==');
    await saveRegistryCredential(PROJECT, CRED, null);
    const report = await ensureEnvironmentSecrets(PROJECT, ENV, NS, client());
    expect(report.warnings.join(' ')).toContain('ghcr-pull');
    expect(report.warnings.join(' ')).not.toContain(READ_PACKAGES_TOKEN);
  });

  it('deletes dropped names it created, never a user Secret, and all of them with the credential', async () => {
    withAdmission();
    await applyRegistrySecret(PROJECT, ENV, { ...CRED, extraSecretNames: ['ghcr-pull', 'old-pull'] }, NS, client());
    api.secrets.set(`${NS}/user-pull`, { type: 'kubernetes.io/dockerconfigjson', metadata: { name: 'user-pull' }, data: {} });
    const r = await applyRegistrySecret(PROJECT, ENV, CRED, NS, client(), undefined, ['old-pull', 'user-pull', 'ghcr-pull']);
    expect(r.aliases).toEqual({ 'old-pull': 'deleted', 'user-pull': 'kept', 'ghcr-pull': 'updated' });
    expect(api.secrets.has(`${NS}/old-pull`)).toBe(false);
    expect(api.secrets.has(`${NS}/user-pull`)).toBe(true);
    const gone = await applyRegistrySecret(PROJECT, ENV, null, NS, client(), undefined, ['ghcr-pull']);
    expect(gone).toMatchObject({ secret: 'deleted', aliases: { 'ghcr-pull': 'deleted' } });
    expect(api.secrets.has(`${NS}/ghcr-pull`)).toBe(false);
  });
});
