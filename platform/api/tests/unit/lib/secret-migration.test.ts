/**
 * Detection of hand-made Secrets that duplicate Cairn's (lib/secret-migration.ts): from workload
 * pod templates only, never from Secret reads.
 */
jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('../../../src/lib/kube-config', () => ({ loadKubeConfig: jest.fn() }));

import { detectFromWorkloads, environmentSecretMigration, imageHost } from '../../../src/lib/secret-migration';

const PROJECT = '11111111-1111-4111-8111-111111111111';
const NS = 'shop-production-0123456789abcdef';

const web = {
  kind: 'Deployment', name: 'web', spec: {
    imagePullSecrets: [{ name: 'ghcr-pull' }, { name: 'cairn-registry' }],
    containers: [{
      name: 'app', image: 'ghcr.io/acme/web:1.2',
      envFrom: [{ secretRef: { name: 'app-env' } }, { secretRef: { name: 'cairn-sdk' } }],
      env: [
        { name: 'PLATFORM_URL', valueFrom: { secretKeyRef: { name: 'app-sdk', key: 'PLATFORM_URL' } } },
        { name: 'PLATFORM_SDK_TOKEN', valueFrom: { secretKeyRef: { name: 'app-sdk', key: 'PLATFORM_SDK_TOKEN' } } },
        { name: 'DB_URL', valueFrom: { secretKeyRef: { name: 'db', key: 'url' } } },
      ],
    }],
  },
};
const worker = {
  kind: 'StatefulSet', name: 'worker', spec: {
    imagePullSecrets: [{ name: 'hub-pull' }],
    containers: [{ name: 'w', image: 'redis:7', envFrom: [{ secretRef: { name: 'app-sdk' } }] }],
  },
};

describe('imageHost', () => {
  it.each([
    ['ghcr.io/acme/web:1', 'ghcr.io'],
    ['GHCR.IO/acme/web', 'ghcr.io'],
    ['registry.example.com:5000/app', 'registry.example.com:5000'],
    ['localhost/app', 'localhost'],
    ['redis:7', 'docker.io'],
    ['library/redis', 'docker.io'],
    ['index.docker.io/library/redis', 'docker.io'],
  ])('%s -> %s', (image, host) => expect(imageHost(image)).toBe(host));
});

describe('detectFromWorkloads', () => {
  it('finds pull secrets for the stored registry host and SDK secrets read with secretKeyRef', () => {
    const r = detectFromWorkloads([web, worker], { registryHost: 'ghcr.io', aliases: [] });
    expect(r.items).toEqual([
      { kind: 'registry', secret: 'ghcr-pull', workloads: ['Deployment/web'], hosts: ['ghcr.io'], status: 'adopt', replacement: 'cairn-registry under the name ghcr-pull' },
      expect.objectContaining({ kind: 'sdk', secret: 'app-sdk', keys: ['PLATFORM_SDK_TOKEN', 'PLATFORM_URL'], workloads: ['Deployment/web', 'StatefulSet/worker'], replacement: 'cairn-sdk' }),
    ]);
    const sdk: any = r.items[1];
    expect(sdk.manifest.join('\n')).toContain('Deployment/web, container app: secretKeyRef { name: app-sdk, key: PLATFORM_SDK_TOKEN } -> { name: cairn-sdk, key: PLATFORM_SDK_TOKEN }');
    expect(sdk.manifest.join('\n')).toContain('StatefulSet/worker: envFrom secretRef app-sdk -> cairn-sdk');
    // hub-pull serves docker.io images: not a duplicate of the ghcr.io credential.
    expect(r.items.some((i) => i.secret === 'hub-pull')).toBe(false);
    // Loaded whole with envFrom and not otherwise known: keys unknown to the API.
    expect(r.unverified).toEqual([{ secret: 'app-env', workloads: ['Deployment/web'] }]);
    // Cairn's own Secrets and unrelated keys are never findings.
    expect(JSON.stringify(r)).not.toMatch(/"secret":"(cairn-sdk|cairn-registry|db)"/);
  });

  it('never lists cairn-env, which Cairn writes and generated workloads load with envFrom', () => {
    const app = { kind: 'Deployment', name: 'app', spec: { containers: [{ name: 'app', image: 'redis:7', envFrom: [{ secretRef: { name: 'cairn-env' } }, { secretRef: { name: 'cairn-sdk' } }] }] } };
    expect(detectFromWorkloads([app], { registryHost: null, aliases: [] })).toEqual({ items: [], unverified: [] });
  });

  it('marks names already listed as aliases and asks for a credential when none is stored', () => {
    expect(detectFromWorkloads([web], { registryHost: 'ghcr.io', aliases: ['ghcr-pull'] }).items[0]).toMatchObject({ secret: 'ghcr-pull', status: 'listed' });
    const none = detectFromWorkloads([web, worker], { registryHost: null, aliases: [] });
    expect(none.items.filter((i) => i.kind === 'registry').map((i: any) => [i.secret, i.status, i.hosts])).toEqual([
      ['ghcr-pull', 'no-credential', ['ghcr.io']],
      ['hub-pull', 'no-credential', ['docker.io']],
    ]);
  });
});

describe('environmentSecretMigration', () => {
  const env = { id: 'e1', name: 'production', namespace: NS, projectId: PROJECT };
  const clients = (labels: Record<string, string>) => ({
    core: {
      readNamespace: jest.fn(async () => ({ metadata: { name: NS, labels } })),
      readNamespacedSecret: jest.fn(async () => { throw new Error('no'); }),
    },
    apps: {
      listNamespacedDeployment: jest.fn(async () => ({ items: [{ metadata: { name: 'web' }, spec: { template: { spec: web.spec } } }] })),
      listNamespacedStatefulSet: jest.fn(async () => { throw Object.assign(new Error('forbidden'), { code: 403 }); }),
    },
  });

  it('reads workloads of the verified namespace only', async () => {
    const c = clients({ 'platform.io/project': PROJECT, 'platform.io/env': 'production' });
    const r = await environmentSecretMigration(env, { registryHost: 'ghcr.io', aliases: [] }, c as any);
    expect(r.deployed).toBe(true);
    expect(r.items.map((i) => i.secret)).toEqual(['ghcr-pull', 'app-sdk']);
    expect(r.command).toBe(`platformctl secrets migrate --dry-run --namespace ${NS}`);
    expect(c.core.readNamespacedSecret).not.toHaveBeenCalled();
  });

  it('refuses a namespace owned by another project', async () => {
    const c = clients({ 'platform.io/project': 'someone-else', 'platform.io/env': 'production' });
    await expect(environmentSecretMigration(env, { registryHost: 'ghcr.io', aliases: [] }, c as any)).rejects.toThrow('ownership');
    expect(c.apps.listNamespacedDeployment).not.toHaveBeenCalled();
  });

  it('reports an environment that is not deployed', async () => {
    const c = clients({});
    c.core.readNamespace.mockRejectedValueOnce(Object.assign(new Error('nf'), { code: 404 }));
    const r = await environmentSecretMigration(env, { registryHost: null, aliases: [] }, c as any);
    expect(r).toMatchObject({ deployed: false, items: [], unverified: [] });
  });
});
