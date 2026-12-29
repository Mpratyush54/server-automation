/**
 * cairn-env (lib/env-secrets.ts): the environment's Cairn variables as a Secret that workloads load
 * with envFrom. Content and precedence, skipped names, checksum rolls of Cairn-generated workloads,
 * debounced sync, deletion, and that values never reach logs or status responses.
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
  ENV_CHECKSUM_ANNOTATION, ENV_SECRET_NAME, EnvSecretApi, WorkloadApi, buildEnvSecret, ensureEnvironmentEnvSecret,
  ensureEnvironmentSecrets, envChecksum, environmentEnvValues, environmentSecretsDrift, requestEnvSecretSync, revokeEnvironmentSdkSecret,
  rollGeneratedWorkloads, syncProjectEnvSecrets,
} from '../../../src/lib/env-secrets';
import { encryptValue } from '../../../src/lib/secrets-encryption';
import { generatedEnvFrom, sourceWorkload } from '../../../src/lib/source-deploy';
import { findOverrides, resolveInContainer } from '../../../src/lib/variable-overrides';
import { cairnEnvState } from '../../../src/lib/app-status';

const PROJECT = '11111111-1111-4111-8111-111111111111';
const ENV = { id: '22222222-2222-4222-8222-222222222222', name: 'production', namespace: 'shop-production-0123456789abcdef', projectName: 'shop' };
const NS = ENV.namespace;
const KEY = 'k'.repeat(64);
const SECRET_VALUE = 're_live_TESTONLY_secret_value';
const decode = (v: string) => Buffer.from(v, 'base64').toString('utf8');
const notFound = () => Object.assign(new Error('not found'), { code: 404 });

function fakeCore() {
  const secrets = new Map<string, any>();
  return {
    secrets,
    readNamespacedSecret: jest.fn(async ({ name, namespace }: any) => {
      const s = secrets.get(`${namespace}/${name}`);
      if (!s) throw notFound();
      return JSON.parse(JSON.stringify(s));
    }),
    createNamespacedSecret: jest.fn(async ({ namespace, body }: any) => { secrets.set(`${namespace}/${body.metadata.name}`, body); return body; }),
    replaceNamespacedSecret: jest.fn(async ({ name, namespace, body }: any) => { secrets.set(`${namespace}/${name}`, body); return body; }),
    deleteNamespacedSecret: jest.fn(async ({ name, namespace }: any) => { if (!secrets.delete(`${namespace}/${name}`)) throw notFound(); return {}; }),
    readNamespacedServiceAccount: jest.fn(async () => { throw notFound(); }),
    replaceNamespacedServiceAccount: jest.fn(),
  };
}

function fakeApps(items: any[]) {
  return {
    items,
    listNamespacedDeployment: jest.fn(async () => ({ items })),
    replaceNamespacedDeployment: jest.fn(async ({ name, body }: any) => { const i = items.findIndex(d => d.metadata.name === name); items[i] = body; return body; }),
  };
}

const config = (key: string, value: string, environmentId: string | null = null, isSecret = false) => repo('ProjectConfig').save({ projectId: PROJECT, key, value, environmentId, isSecret });
const secret = (key: string, value: string, environmentId: string | null = null) => repo('Secret').save({ projectId: PROJECT, key, encryptedValue: encryptValue(value, KEY), environmentId, isActive: true });

let core: ReturnType<typeof fakeCore>;
beforeEach(() => {
  repos.clear();
  core = fakeCore();
  process.env.SECRETS_ENCRYPTION_KEY = KEY;
});
afterAll(() => { delete process.env.SECRETS_ENCRYPTION_KEY; });
const client = () => core as unknown as EnvSecretApi;

describe('content and precedence', () => {
  it('serves what platform.config() serves: shared, then the environment, secrets after plain', async () => {
    await config('EMAIL_PROVIDER', 'ses');
    await config('EMAIL_PROVIDER', 'brevo', ENV.id);
    await config('REGION', 'eu', 'production'); // name-keyed row (older releases)
    await config('REGION', 'us', ENV.id); // id-keyed wins
    await config('OTHER_ENV_ONLY', 'x', 'staging-id');
    await config('API_KEY', 'plain-copy');
    await secret('API_KEY', SECRET_VALUE);
    await config('LEGACY', 'masked', null, true);
    process.env.JWT_SECRET = 'platform-jwt-secret';
    await secret('COPIED_PLATFORM_SECRET', 'platform-jwt-secret');
    try {
      const { values, skipped } = await environmentEnvValues(PROJECT, ENV);
      expect(values).toEqual({ API_KEY: SECRET_VALUE, EMAIL_PROVIDER: 'brevo', REGION: 'us' });
      expect(skipped).toEqual([]);
    } finally {
      delete process.env.JWT_SECRET;
    }
  });

  it('skips names that are not environment variable names and reports them', async () => {
    await config('database.pool_size', '5');
    await config('feature-flag', 'on');
    await config('9LIVES', 'x');
    await config('GOOD_NAME', 'ok');
    const r = await ensureEnvironmentEnvSecret(PROJECT, ENV, NS, client());
    expect(r.skipped).toEqual(['9LIVES', 'database.pool_size', 'feature-flag']);
    const written = core.secrets.get(`${NS}/${ENV_SECRET_NAME}`);
    expect(Object.keys(written.data)).toEqual(['GOOD_NAME']);
    const report = await ensureEnvironmentSecrets(PROJECT, ENV, NS, client());
    expect(report.envSkipped).toEqual(['9LIVES', 'database.pool_size', 'feature-flag']);
    expect(report.warnings.join(' ')).toContain('database.pool_size');
  });

  it('writes an Opaque, labelled Secret with a content checksum, and only rewrites it on change', async () => {
    await config('EMAIL_PROVIDER', 'ses');
    const first = await ensureEnvironmentEnvSecret(PROJECT, ENV, NS, client());
    expect(first.outcome).toBe('created');
    const s = core.secrets.get(`${NS}/${ENV_SECRET_NAME}`);
    expect(s.type).toBe('Opaque');
    expect(s.metadata.labels).toMatchObject({ 'app.kubernetes.io/managed-by': 'platform', 'platform.io/project': PROJECT, 'platform.io/env': 'production' });
    expect(decode(s.data.EMAIL_PROVIDER)).toBe('ses');
    expect(s.metadata.annotations[ENV_CHECKSUM_ANNOTATION]).toBe(envChecksum({ EMAIL_PROVIDER: 'ses' }));
    expect((await ensureEnvironmentEnvSecret(PROJECT, ENV, NS, client())).outcome).toBe('unchanged');
    expect(core.replaceNamespacedSecret).not.toHaveBeenCalled();
    await config('EMAIL_PROVIDER', 'brevo', ENV.id);
    const second = await ensureEnvironmentEnvSecret(PROJECT, ENV, NS, client());
    expect(second.outcome).toBe('updated');
    expect(second.checksum).not.toBe(first.checksum);
  });

  it('checksum depends on content only, not on order', () => {
    expect(envChecksum({ A: '1', B: '2' })).toBe(envChecksum({ B: '2', A: '1' }));
    expect(envChecksum({ A: '1' })).not.toBe(envChecksum({ A: '2' }));
    expect(buildEnvSecret(NS, PROJECT, 'production', { A: '1' }).metadata.name).toBe('cairn-env');
  });
});

describe('rolling Cairn-generated workloads', () => {
  const generated = (name: string, sum: string) => ({ metadata: { name }, spec: { template: { metadata: { annotations: { [ENV_CHECKSUM_ANNOTATION]: sum } }, spec: {} } } });
  const own = { metadata: { name: 'api' }, spec: { template: { metadata: { labels: { app: 'api' } }, spec: {} } } };

  it('rolls only annotated Deployments whose checksum differs; your own workloads are untouched', async () => {
    const apps = fakeApps([generated('source-a', 'old'), generated('source-b', 'new'), own]);
    expect(await rollGeneratedWorkloads(NS, 'new', apps as unknown as WorkloadApi)).toEqual(['source-a']);
    expect(apps.replaceNamespacedDeployment).toHaveBeenCalledTimes(1);
    expect(apps.items[0].spec.template.metadata.annotations[ENV_CHECKSUM_ANNOTATION]).toBe('new');
  });

  it('a variable change syncs every environment and rolls; an unchanged one does not roll', async () => {
    await repo('Environment').save({ id: ENV.id, projectId: PROJECT, name: 'production', namespace: NS, isActive: true });
    await repo('Environment').save({ id: 'e2', projectId: PROJECT, name: 'staging', namespace: null, isActive: true });
    await config('EMAIL_PROVIDER', 'ses');
    const apps = fakeApps([generated('source-a', '')]);
    expect(await syncProjectEnvSecrets(PROJECT, client(), apps as unknown as WorkloadApi)).toEqual({ production: 'created', staging: 'skipped' });
    expect(apps.replaceNamespacedDeployment).toHaveBeenCalledTimes(1);
    apps.replaceNamespacedDeployment.mockClear();
    expect((await syncProjectEnvSecrets(PROJECT, client(), apps as unknown as WorkloadApi)).production).toBe('unchanged');
    expect(apps.replaceNamespacedDeployment).not.toHaveBeenCalled();
  });

  it('reports namespaces it cannot write yet and keeps values out of the logs', async () => {
    await repo('Environment').save({ id: ENV.id, projectId: PROJECT, name: 'production', namespace: NS, isActive: true });
    await secret('API_KEY', SECRET_VALUE);
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      core.readNamespacedSecret.mockRejectedValueOnce(Object.assign(new Error('forbidden'), { code: 403 }));
      expect((await syncProjectEnvSecrets(PROJECT, client(), fakeApps([]) as unknown as WorkloadApi)).production).toBe('not-deployed');
      core.readNamespacedSecret.mockRejectedValueOnce(Object.assign(new Error('boom'), { code: 500 }));
      expect((await syncProjectEnvSecrets(PROJECT, client(), fakeApps([]) as unknown as WorkloadApi)).production).toBe('error');
      const report = await ensureEnvironmentSecrets(PROJECT, ENV, NS, { ...client(), createNamespacedSecret: jest.fn().mockRejectedValue(new Error('denied')) } as any);
      const logged = [...warn.mock.calls.flat(), ...report.warnings].map(String).join(' ');
      expect(logged).not.toContain(SECRET_VALUE);
      expect(logged).not.toContain(Buffer.from(SECRET_VALUE).toString('base64'));
    } finally {
      warn.mockRestore();
    }
  });

  it('debounces several writes into one sync per project', () => {
    jest.useFakeTimers();
    const previous = process.env.CAIRN_ENV_SECRET_SYNC;
    process.env.CAIRN_ENV_SECRET_SYNC = '';
    try {
      const sync = jest.fn().mockResolvedValue({});
      requestEnvSecretSync('p1', 100, sync);
      requestEnvSecretSync('p1', 100, sync);
      requestEnvSecretSync('p2', 100, sync);
      jest.advanceTimersByTime(99);
      expect(sync).not.toHaveBeenCalled();
      jest.advanceTimersByTime(1);
      expect(sync.mock.calls.map(c => c[0]).sort()).toEqual(['p1', 'p2']);
      process.env.CAIRN_ENV_SECRET_SYNC = 'off';
      requestEnvSecretSync('p1', 100, sync);
      jest.advanceTimersByTime(200);
      expect(sync).toHaveBeenCalledTimes(2);
    } finally {
      process.env.CAIRN_ENV_SECRET_SYNC = previous;
      jest.useRealTimers();
    }
  });
});

describe('concurrent writers (several API replicas, deploys, overlapping syncs)', () => {
  /** A Secret store that enforces resourceVersion like the API server: stale replace -> 409. */
  function versionedCore() {
    const base = fakeCore();
    let rv = 0;
    const conflict = () => Object.assign(new Error('the object has been modified'), { code: 409 });
    base.createNamespacedSecret.mockImplementation(async ({ namespace, body }: any) => {
      const key = `${namespace}/${body.metadata.name}`;
      if (base.secrets.has(key)) throw conflict();
      const stored = { ...body, metadata: { ...body.metadata, resourceVersion: String(++rv) } };
      base.secrets.set(key, stored);
      return stored;
    });
    base.replaceNamespacedSecret.mockImplementation(async ({ name, namespace, body }: any) => {
      const key = `${namespace}/${name}`;
      const cur = base.secrets.get(key);
      if (!cur) throw notFound();
      if (body.metadata.resourceVersion !== cur.metadata.resourceVersion) throw conflict();
      const stored = { ...body, metadata: { ...body.metadata, resourceVersion: String(++rv) } };
      base.secrets.set(key, stored);
      return stored;
    });
    return base;
  }

  it('an older read never overwrites cairn-env written from a newer one', async () => {
    const vcore = versionedCore();
    const api = vcore as unknown as EnvSecretApi;
    await config('EMAIL_PROVIDER', 'ses', ENV.id);
    await ensureEnvironmentEnvSecret(PROJECT, ENV, NS, api);

    // Writer A reads the Secret, then stalls; meanwhile the variable changes and writer B (another
    // replica) writes the new value. A then resumes with the version it read and must not win.
    const realRead = vcore.readNamespacedSecret.getMockImplementation()!;
    let releaseA!: () => void;
    const aPaused = new Promise<void>((r) => { releaseA = r; });
    let first = true;
    vcore.readNamespacedSecret.mockImplementation(async (p: any) => {
      const out = await realRead(p);
      if (first) { first = false; await aPaused; }
      return out;
    });
    const a = ensureEnvironmentEnvSecret(PROJECT, ENV, NS, api);
    await new Promise((r) => setImmediate(r));
    const row = repo('ProjectConfig').rows.find((c: any) => c.key === 'EMAIL_PROVIDER');
    row.value = 'brevo';
    const b = await ensureEnvironmentEnvSecret(PROJECT, ENV, NS, api);
    expect(b.outcome).toBe('updated');
    releaseA();
    const ra = await a;
    // A read the variables only after the Secret, so it saw 'brevo' too: nothing older is written.
    expect(['unchanged', 'updated']).toContain(ra.outcome);
    expect(decode(vcore.secrets.get(`${NS}/${ENV_SECRET_NAME}`).data.EMAIL_PROVIDER)).toBe('brevo');
  });

  it('retries on 409 with a fresh read of the Secret and the variables', async () => {
    const vcore = versionedCore();
    const api = vcore as unknown as EnvSecretApi;
    await config('EMAIL_PROVIDER', 'ses', ENV.id);
    await ensureEnvironmentEnvSecret(PROJECT, ENV, NS, api);
    const row = repo('ProjectConfig').rows.find((c: any) => c.key === 'EMAIL_PROVIDER');
    row.value = 'brevo';
    // Another writer bumps the Secret between our read and our replace, once.
    const realReplace = vcore.replaceNamespacedSecret.getMockImplementation()!;
    let raced = false;
    vcore.replaceNamespacedSecret.mockImplementation(async (p: any) => {
      if (!raced) {
        raced = true;
        const cur = vcore.secrets.get(`${NS}/${ENV_SECRET_NAME}`);
        await realReplace({ name: ENV_SECRET_NAME, namespace: NS, body: { ...cur, metadata: { ...cur.metadata } } });
      }
      return realReplace(p);
    });
    const r = await ensureEnvironmentEnvSecret(PROJECT, ENV, NS, api);
    expect(r.outcome).toBe('updated');
    expect(vcore.readNamespacedSecret.mock.calls.length).toBeGreaterThanOrEqual(3);
    expect(decode(vcore.secrets.get(`${NS}/${ENV_SECRET_NAME}`).data.EMAIL_PROVIDER)).toBe('brevo');
  });

  it('two first writes racing on create: the loser re-reads and does not fail', async () => {
    const vcore = versionedCore();
    const api = vcore as unknown as EnvSecretApi;
    await config('EMAIL_PROVIDER', 'ses', ENV.id);
    const [x, y] = await Promise.all([
      ensureEnvironmentEnvSecret(PROJECT, ENV, NS, api),
      ensureEnvironmentEnvSecret(PROJECT, ENV, NS, api),
    ]);
    expect([x.outcome, y.outcome].sort()).toEqual(['created', 'unchanged']);
  });

  it('gives up with the 409 after the attempt limit', async () => {
    const vcore = versionedCore();
    const api = vcore as unknown as EnvSecretApi;
    await config('EMAIL_PROVIDER', 'ses', ENV.id);
    await ensureEnvironmentEnvSecret(PROJECT, ENV, NS, api);
    repo('ProjectConfig').rows[0].value = 'brevo';
    vcore.replaceNamespacedSecret.mockImplementation(async () => { throw Object.assign(new Error('conflict'), { code: 409 }); });
    await expect(ensureEnvironmentEnvSecret(PROJECT, ENV, NS, api)).rejects.toMatchObject({ code: 409 });
    expect(vcore.replaceNamespacedSecret).toHaveBeenCalledTimes(5);
  });
});

describe('delete', () => {
  it('removes cairn-env with the environment', async () => {
    core.secrets.set(`${NS}/${ENV_SECRET_NAME}`, { metadata: { name: ENV_SECRET_NAME } });
    core.secrets.set(`${NS}/cairn-sdk`, { metadata: { name: 'cairn-sdk' } });
    await revokeEnvironmentSdkSecret(PROJECT, ENV, NS, client());
    expect(core.secrets.has(`${NS}/${ENV_SECRET_NAME}`)).toBe(false);
    expect(core.secrets.has(`${NS}/cairn-sdk`)).toBe(false);
  });
});

describe('generated workloads', () => {
  it('load cairn-env before cairn-sdk (PLATFORM_* wins a clash) and carry the checksum', () => {
    const dep: any = sourceWorkload('ns', 'source-x', 'img', 'p1', 'production', undefined, null, 'abc');
    expect(dep.spec.template.spec.containers[0].envFrom).toEqual([
      { secretRef: { name: 'cairn-env', optional: true } },
      { secretRef: { name: 'cairn-sdk', optional: true } },
    ]);
    expect(generatedEnvFrom()[0].secretRef.name).toBe('cairn-env');
    expect(dep.spec.template.metadata.annotations).toEqual({ [ENV_CHECKSUM_ANNOTATION]: 'abc' });
    // Explicit env still wins over both.
    expect(dep.spec.template.spec.containers[0].env).toEqual([{ name: 'PORT', value: '8080' }]);
  });
});

describe('override check with cairn-env', () => {
  const lookup = (cm: Record<string, string>, cairnKeys: string[] | null = ['EMAIL_PROVIDER']) => ({
    configMap: (n: string) => (n === 'cfg' ? cm : null),
    secretKeys: (n: string) => (n === 'cairn-env' ? cairnKeys : null),
  });
  const vars = [{ key: 'EMAIL_PROVIDER', type: 'plain' as const, value: 'ses' }];
  const dep = (ct: any) => [{ kind: 'Deployment', object: { metadata: { name: 'api' }, spec: { template: { spec: { containers: [{ name: 'app', ...ct }] } } } } }];

  it('treats cairn-env as Cairn and flags only sources that win over it', () => {
    // ConfigMap before cairn-env: cairn-env wins, nothing to flag.
    expect(findOverrides(vars, dep({ envFrom: [{ configMapRef: { name: 'cfg' } }, { secretRef: { name: 'cairn-env' } }] }), lookup({ EMAIL_PROVIDER: 'brevo' }))).toEqual([]);
    // ConfigMap after cairn-env wins.
    const [after] = findOverrides(vars, dep({ envFrom: [{ secretRef: { name: 'cairn-env' } }, { configMapRef: { name: 'cfg' } }] }), lookup({ EMAIL_PROVIDER: 'brevo' }));
    expect(after).toMatchObject({ overridden: true, findings: [{ via: 'envFrom', ref: 'cfg' }] });
    // Explicit env always wins.
    const [env] = findOverrides(vars, dep({ envFrom: [{ secretRef: { name: 'cairn-env' } }], env: [{ name: 'EMAIL_PROVIDER', value: 'brevo' }] }), lookup({}));
    expect(env).toMatchObject({ overridden: true, findings: [{ via: 'env', from: 'value' }] });
    // A name cairn-env skipped: the earlier ConfigMap is what the container gets.
    expect(resolveInContainer({ envFrom: [{ configMapRef: { name: 'cfg' } }, { secretRef: { name: 'cairn-env' } }] }, 'EMAIL_PROVIDER', lookup({ EMAIL_PROVIDER: 'x' }, [])))
      .toEqual([{ via: 'envFrom', from: 'configMap', ref: 'cfg', certain: true }]);
  });
});

describe('restart needed', () => {
  const secretObj = { metadata: { annotations: { [ENV_CHECKSUM_ANNOTATION]: 'new', 'platform.io/cairn-env-updated-at': '2026-12-06T10:00:00Z' } }, data: { EMAIL_PROVIDER: Buffer.from(SECRET_VALUE).toString('base64') } };
  const loads = { envFrom: [{ secretRef: { name: 'cairn-env' } }] };

  it('flags your own workloads with pods older than the last change, and generated ones with an old checksum', () => {
    const own = { kind: 'Deployment', object: { metadata: { name: 'api' }, spec: { selector: { matchLabels: { app: 'api' } }, template: { spec: { containers: [{ name: 'app', ...loads }] } } } } };
    const gen = { kind: 'Deployment', object: { metadata: { name: 'source-x' }, spec: { selector: { matchLabels: { app: 'source-x' } }, template: { metadata: { annotations: { [ENV_CHECKSUM_ANNOTATION]: 'old' } }, spec: { containers: [{ name: 'app', ...loads }] } } } } };
    const other = { kind: 'Deployment', object: { metadata: { name: 'worker' }, spec: { template: { spec: { containers: [{ name: 'w' }] } } } } };
    const pods = [{ metadata: { labels: { app: 'api' } }, status: { phase: 'Running', startTime: '2026-12-06T09:00:00Z' } }];
    const state = cairnEnvState(secretObj, [own, gen, other], pods, [{ key: 'EMAIL_PROVIDER', type: 'plain' }, { key: 'bad.name', type: 'plain' }]);
    expect(state).toMatchObject({ exists: true, checksum: 'new', keys: ['EMAIL_PROVIDER'], skipped: ['bad.name'] });
    expect(state.workloads).toEqual([
      { kind: 'Deployment', name: 'api', generated: false, restartNeeded: true },
      { kind: 'Deployment', name: 'source-x', generated: true, restartNeeded: true },
    ]);
    expect(JSON.stringify(state)).not.toContain(Buffer.from(SECRET_VALUE).toString('base64'));
    const fresh = cairnEnvState(secretObj, [own], [{ metadata: { labels: { app: 'api' } }, status: { phase: 'Running', startTime: '2026-12-06T11:00:00Z' } }]);
    expect(fresh.workloads[0].restartNeeded).toBe(false);
  });
});

describe('environmentSecretsDrift (namespace-baseline-reconcile)', () => {
  it('names missing and stale Secrets without writing anything, and none once they are written', async () => {
    await config('EMAIL_PROVIDER', 'ses', ENV.id);
    // Nothing written yet (and no managed token minted): cairn-sdk and cairn-env are out of date.
    expect(await environmentSecretsDrift(PROJECT, ENV, NS, client())).toEqual(['cairn-sdk', 'cairn-env']);
    expect(core.createNamespacedSecret).not.toHaveBeenCalled();
    expect(repo('SdkCredential').rows).toHaveLength(0);

    const report = await ensureEnvironmentSecrets(PROJECT, ENV, NS, client());
    expect(report).toMatchObject({ sdk: 'created', env: 'created', envChecksum: envChecksum({ EMAIL_PROVIDER: 'ses' }) });
    expect(await environmentSecretsDrift(PROJECT, ENV, NS, client())).toEqual([]);

    // A variable change whose debounced sync failed leaves cairn-env stale.
    await config('REGION', 'eu', ENV.id);
    const writes = core.replaceNamespacedSecret.mock.calls.length + core.createNamespacedSecret.mock.calls.length;
    expect(await environmentSecretsDrift(PROJECT, ENV, NS, client())).toEqual(['cairn-env']);
    // cairn-sdk deleted by hand.
    core.secrets.delete(`${NS}/cairn-sdk`);
    expect(await environmentSecretsDrift(PROJECT, ENV, NS, client())).toEqual(['cairn-sdk', 'cairn-env']);
    expect(core.replaceNamespacedSecret.mock.calls.length + core.createNamespacedSecret.mock.calls.length).toBe(writes);

    await ensureEnvironmentSecrets(PROJECT, ENV, NS, client());
    expect(await environmentSecretsDrift(PROJECT, ENV, NS, client())).toEqual([]);
  });

  it('reports a cairn-registry left behind after the credential was removed, and throws on read errors other than 404', async () => {
    await ensureEnvironmentSecrets(PROJECT, ENV, NS, client());
    core.secrets.set(`${NS}/cairn-registry`, { type: 'kubernetes.io/dockerconfigjson', metadata: { name: 'cairn-registry' }, data: { '.dockerconfigjson': 'e30=' } });
    expect(await environmentSecretsDrift(PROJECT, ENV, NS, client())).toEqual(['cairn-registry']);
    core.readNamespacedSecret.mockRejectedValueOnce(Object.assign(new Error('forbidden'), { code: 403 }));
    await expect(environmentSecretsDrift(PROJECT, ENV, NS, client())).rejects.toThrow('forbidden');
  });
});
