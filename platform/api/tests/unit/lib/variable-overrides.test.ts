jest.mock('@kubernetes/client-node', () => ({}));
import { findOverrides, resolveInContainer, OverrideLookup } from '../../../src/lib/variable-overrides';
import { environmentVariableStatus } from '../../../src/lib/app-status';

const SECRET_VALUE = 'cairn-secret-value-123';
const CM_SECRETISH = 'configmap-value-xyz';

function lookup(configMaps: Record<string, Record<string, string> | null> = {}, secrets: Record<string, string[] | null> = {}): OverrideLookup {
  return {
    configMap: name => (name in configMaps ? configMaps[name] : null),
    secretKeys: name => (name in secrets ? secrets[name] : null),
  };
}

const deployment = (containers: any[], name = 'api') => ({ kind: 'Deployment', object: { metadata: { name }, spec: { template: { spec: { containers } } } } });

describe('resolveInContainer (Kubernetes precedence)', () => {
  it('lets an explicit env entry win over envFrom, and the last duplicate win', () => {
    const ct = {
      envFrom: [{ configMapRef: { name: 'cfg' } }],
      env: [{ name: 'EMAIL_PROVIDER', value: 'ses' }, { name: 'EMAIL_PROVIDER', value: 'brevo' }],
    };
    expect(resolveInContainer(ct, 'EMAIL_PROVIDER', lookup({ cfg: { EMAIL_PROVIDER: 'x' } }))).toEqual([
      { via: 'env', from: 'value', certain: true, literal: 'brevo' },
    ]);
  });

  it('takes the last envFrom source that has the key and honours prefixes', () => {
    const ct = { envFrom: [{ configMapRef: { name: 'a' } }, { configMapRef: { name: 'b' } }, { prefix: 'APP_', configMapRef: { name: 'c' } }] };
    const l = lookup({ a: { MODE: '1' }, b: { MODE: '2' }, c: { MODE: '3' } });
    expect(resolveInContainer(ct, 'MODE', l)).toEqual([{ via: 'envFrom', from: 'configMap', ref: 'b', certain: true }]);
    expect(resolveInContainer(ct, 'APP_MODE', l)).toEqual([{ via: 'envFrom', from: 'configMap', ref: 'c', refKey: 'MODE', certain: true }]);
    expect(resolveInContainer(ct, 'OTHER', l)).toEqual([]);
  });

  it('reports a Secret Cairn cannot read as possible, not certain', () => {
    const ct = { envFrom: [{ secretRef: { name: 'app-secrets' } }] };
    expect(resolveInContainer(ct, 'EMAIL_PROVIDER', lookup())).toEqual([{ via: 'envFrom', from: 'secret', ref: 'app-secrets', certain: false }]);
    expect(resolveInContainer(ct, 'EMAIL_PROVIDER', lookup({}, { 'app-secrets': [] }))).toEqual([]);
  });
});

describe('findOverrides', () => {
  it('detects a literal env value and shows the value in use to readers of plain values', () => {
    const [o] = findOverrides(
      [{ key: 'EMAIL_PROVIDER', type: 'plain', value: 'ses' }],
      [deployment([{ name: 'app', env: [{ name: 'EMAIL_PROVIDER', value: 'brevo' }] }])],
      lookup(), { revealValues: true },
    );
    expect(o).toMatchObject({ key: 'EMAIL_PROVIDER', overridden: true });
    expect(o.findings).toEqual([{ workload: { kind: 'Deployment', name: 'api' }, container: 'app', via: 'env', from: 'value', certain: true, valueInUse: 'brevo', same: false }]);
    expect(o.summary).toContain('Deployment api sets it in env');
    expect(o.summary).toContain("platform.config('EMAIL_PROVIDER')");
    expect(o.fix).toContain('Remove EMAIL_PROVIDER from the env of Deployment api');
  });

  it('hides the value in use from callers who may not read values', () => {
    const [o] = findOverrides([{ key: 'EMAIL_PROVIDER', type: 'plain' }],
      [deployment([{ name: 'app', env: [{ name: 'EMAIL_PROVIDER', value: 'brevo' }] }])], lookup());
    expect(o.findings[0]).not.toHaveProperty('valueInUse');
    expect(o.findings[0].same).toBeNull();
    expect(o.overridden).toBe(true);
  });

  it('detects valueFrom secretKeyRef and configMapKeyRef', () => {
    const out = findOverrides(
      [{ key: 'API_KEY', type: 'secret', value: SECRET_VALUE }, { key: 'LOG_LEVEL', type: 'plain', value: 'info' }],
      [deployment([{ name: 'app', env: [
        { name: 'API_KEY', valueFrom: { secretKeyRef: { name: 'api', key: 'token' } } },
        { name: 'LOG_LEVEL', valueFrom: { configMapKeyRef: { name: 'cfg', key: 'level' } } },
      ] }])],
      lookup({ cfg: { level: 'debug' } }), { revealValues: true },
    );
    expect(out[0]).toMatchObject({ key: 'API_KEY', overridden: true, findings: [{ via: 'env', from: 'secret', ref: 'api', refKey: 'token', certain: true, same: null }] });
    expect(out[0].findings[0]).not.toHaveProperty('valueInUse');
    expect(out[1]).toMatchObject({ key: 'LOG_LEVEL', findings: [{ via: 'env', from: 'configMap', ref: 'cfg', refKey: 'level', valueInUse: 'debug', same: false }] });
  });

  it('detects an envFrom ConfigMap, and treats the same value as not overridden', () => {
    const vars = [{ key: 'REGION', type: 'plain' as const, value: 'eu' }];
    const cm = deployment([{ name: 'app', envFrom: [{ configMapRef: { name: 'cfg' } }] }]);
    const [same] = findOverrides(vars, [cm], lookup({ cfg: { REGION: 'eu' } }), { revealValues: true });
    expect(same).toMatchObject({ overridden: false, findings: [{ via: 'envFrom', from: 'configMap', ref: 'cfg', valueInUse: 'eu', same: true }] });
    expect(same.summary).toContain('same value');
    const [diff] = findOverrides(vars, [cm], lookup({ cfg: { REGION: 'us' } }), { revealValues: true });
    expect(diff).toMatchObject({ overridden: true, findings: [{ valueInUse: 'us', same: false }] });
    expect(diff.fix).toContain('Remove REGION from ConfigMap cfg');
  });

  it('names an envFrom Secret it cannot read without claiming an override', () => {
    const [o] = findOverrides([{ key: 'EMAIL_PROVIDER', type: 'plain', value: 'ses' }],
      [deployment([{ name: 'app', envFrom: [{ secretRef: { name: 'app-secrets' } }] }])], lookup(), { revealValues: true });
    expect(o).toMatchObject({ overridden: false, findings: [{ via: 'envFrom', from: 'secret', ref: 'app-secrets', certain: false, same: null }] });
    expect(o.summary).toContain("Secret app-secrets (envFrom), which may set it (Cairn can't read it)");
  });

  it('never returns a Cairn secret value or a value for a secret variable', () => {
    const out = findOverrides(
      [{ key: 'TOKEN', type: 'secret', value: SECRET_VALUE }, { key: 'DSN', type: 'secret', value: 'x' }],
      [deployment([{ name: 'app', env: [{ name: 'TOKEN', value: SECRET_VALUE }], envFrom: [{ configMapRef: { name: 'cfg' } }] }])],
      lookup({ cfg: { DSN: CM_SECRETISH } }), { revealValues: true },
    );
    const text = JSON.stringify(out);
    expect(text).not.toContain(SECRET_VALUE);
    expect(text).not.toContain(CM_SECRETISH);
    expect(out.find(o => o.key === 'TOKEN')).toMatchObject({ overridden: false, findings: [{ same: true }] });
    expect(out.find(o => o.key === 'DSN')).toMatchObject({ overridden: true, findings: [{ same: false }] });
  });

  it('ignores init containers and variables nobody else sets', () => {
    const w = { kind: 'StatefulSet', object: { metadata: { name: 'db' }, spec: { template: { spec: {
      initContainers: [{ name: 'init', env: [{ name: 'A', value: '1' }] }], containers: [{ name: 'main' }] } } } } };
    expect(findOverrides([{ key: 'A', type: 'plain', value: '2' }], [w], lookup())).toEqual([]);
  });
});

describe('environmentVariableStatus overrides', () => {
  function cluster() {
    const workload = { metadata: { name: 'api' }, spec: { template: { spec: { containers: [{ name: 'app',
      envFrom: [{ secretRef: { name: 'cairn-sdk' } }, { configMapRef: { name: 'app-config' } }, { secretRef: { name: 'app-secrets' } }],
      env: [{ name: 'EMAIL_PROVIDER', value: 'brevo' }, { name: 'SES_KEY', valueFrom: { secretKeyRef: { name: 'mail', key: 'ses' } } }] }] } } } };
    return {
      core: {
        readNamespace: jest.fn().mockResolvedValue({ metadata: { labels: { 'platform.io/project': 'p1', 'platform.io/env': 'production' } } }),
        listNamespacedPod: jest.fn().mockResolvedValue({ items: [] }),
        listNamespacedEvent: jest.fn().mockResolvedValue({ items: [] }),
        readNamespacedSecret: jest.fn(async ({ name }: any) => {
          if (name === 'cairn-sdk') return { data: { PLATFORM_URL: Buffer.from('http://x').toString('base64') } };
          throw new Error(`must not read ${name}`);
        }),
        readNamespacedConfigMap: jest.fn().mockResolvedValue({ data: { LOG_LEVEL: 'debug', DB_HOST: CM_SECRETISH } }),
      },
      apps: {
        listNamespacedDeployment: jest.fn().mockResolvedValue({ items: [workload] }),
        listNamespacedStatefulSet: jest.fn().mockResolvedValue({ items: [] }),
      },
    } as any;
  }
  const env = { id: 'env-1', projectId: 'p1', name: 'production', namespace: 'p1-production' };
  const variables = [
    { key: 'EMAIL_PROVIDER', type: 'plain' as const, value: 'ses' },
    { key: 'SES_KEY', type: 'secret' as const, value: SECRET_VALUE },
    { key: 'LOG_LEVEL', type: 'plain' as const, value: 'info' },
    { key: 'DB_HOST', type: 'secret' as const, value: SECRET_VALUE },
    { key: 'UNUSED', type: 'plain' as const, value: 'u' },
  ];

  it('reports every source and keeps secret values out', async () => {
    const c = cluster();
    const result: any = await environmentVariableStatus(env, c, { variables, revealValues: true });
    const byKey = Object.fromEntries(result.overrides.map((o: any) => [o.key, o]));
    expect(Object.keys(byKey).sort()).toEqual(['DB_HOST', 'EMAIL_PROVIDER', 'LOG_LEVEL', 'SES_KEY', 'UNUSED']);
    expect(byKey.EMAIL_PROVIDER.findings[0]).toMatchObject({ via: 'env', from: 'value', valueInUse: 'brevo', same: false });
    expect(byKey.SES_KEY.findings[0]).toMatchObject({ via: 'env', from: 'secret', ref: 'mail', same: null });
    expect(byKey.LOG_LEVEL.findings).toEqual([
      expect.objectContaining({ via: 'envFrom', from: 'secret', ref: 'app-secrets', certain: false }),
      expect.objectContaining({ via: 'envFrom', from: 'configMap', ref: 'app-config', valueInUse: 'debug', same: false }),
    ]);
    // Only the Secret it may not read could set UNUSED.
    expect(byKey.UNUSED).toMatchObject({ overridden: false, findings: [{ ref: 'app-secrets', certain: false }] });
    const text = JSON.stringify(result);
    expect(text).not.toContain(SECRET_VALUE);
    expect(text).not.toContain(CM_SECRETISH);
    expect(c.core.readNamespacedSecret.mock.calls.map((call: any) => call[0].name)).toEqual(['cairn-sdk', 'cairn-env']);
  });

  it('returns no values at all without revealValues (viewers, agent tokens)', async () => {
    const result: any = await environmentVariableStatus(env, cluster(), { variables: variables.map(({ key, type }) => ({ key, type })) });
    const text = JSON.stringify(result);
    for (const v of ['brevo', 'debug', CM_SECRETISH, SECRET_VALUE]) expect(text).not.toContain(v);
    expect(result.overrides.find((o: any) => o.key === 'EMAIL_PROVIDER')).toMatchObject({ overridden: true });
  });

  it('omits overrides when no variables are given', async () => {
    const result: any = await environmentVariableStatus(env, cluster());
    expect(result).not.toHaveProperty('overrides');
  });
});
