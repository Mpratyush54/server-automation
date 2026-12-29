/**
 * Custom domain per environment: precedence over the project domain, what a project domain
 * change moves, host-conflict checks that see custom domains, and Cairn-managed Ingresses
 * following a new host.
 */
jest.mock('@kubernetes/client-node', () => ({ KubeConfig: class {}, NetworkingV1Api: class {} }));
jest.mock('../../../src/config/database', () => ({ getDb: jest.fn() }));

import {
  CustomDomainError, ReservedDomainError, platformHosts, defaultEnvironmentHost, hostsForProjectDomain, normalizeCustomDomain, resolveEnvironmentHost, retargetManagedIngresses, IngressApi,
} from '../../../src/lib/environment-domain';
import { EnvironmentRow, environmentHost, findHostConflicts } from '../../../src/lib/host-conflicts';

describe('normalizeCustomDomain', () => {
  it('accepts hosts and URLs, and clears with empty values', () => {
    expect(normalizeCustomDomain('App.Shop.dev')).toBe('app.shop.dev');
    expect(normalizeCustomDomain('https://app.shop.dev/')).toBe('app.shop.dev');
    expect(normalizeCustomDomain('')).toBeNull();
    expect(normalizeCustomDomain('  ')).toBeNull();
    expect(normalizeCustomDomain(null)).toBeNull();
  });

  it.each([['localhost'], ['*.shop.dev'], ['203.0.113.10'], ['app.example.com'], ['not a host'], [42]])('refuses %p', (value) => {
    expect(() => normalizeCustomDomain(value)).toThrow(CustomDomainError);
  });
});

describe('platform hosts are reserved', () => {
  const env = { DOMAIN: 'cairn.acme.dev', PORTAL_URL: 'https://portal.acme.dev/', API_PUBLIC_URL: 'https://api-public.acme.dev' } as NodeJS.ProcessEnv;

  it.each([
    ['cairn.acme.dev'], ['CAIRN.acme.dev.'], ['https://cairn.acme.dev/login'],
    ['api.cairn.acme.dev'], ['argocd.cairn.acme.dev'], ['grafana.cairn.acme.dev'], ['portainer.cairn.acme.dev'],
    ['minio.cairn.acme.dev'], ['otel.cairn.acme.dev'], ['portal.acme.dev'], ['api-public.acme.dev'],
  ])('refuses %p', (value) => {
    expect(() => normalizeCustomDomain(value, env)).toThrow(ReservedDomainError);
    try { normalizeCustomDomain(value, env); } catch (err: any) { expect(err.code).toBe('reserved_domain'); }
  });

  it('still accepts app hosts, including other names under the platform domain', () => {
    expect(normalizeCustomDomain('shop.acme.dev', env)).toBe('shop.acme.dev');
    expect(normalizeCustomDomain('shop.cairn.acme.dev', env)).toBe('shop.cairn.acme.dev');
    expect(normalizeCustomDomain('api.shop.dev', env)).toBe('api.shop.dev');
  });

  it('lists nothing extra when DOMAIN and PORTAL_URL are unset', () => {
    expect([...platformHosts({} as NodeJS.ProcessEnv)]).toEqual([]);
  });
});

describe('environment host precedence', () => {
  const project = { domain: 'shop.dev' };
  const saved = process.env.DOMAIN;
  afterEach(() => { if (saved === undefined) delete process.env.DOMAIN; else process.env.DOMAIN = saved; });

  it('custom domain first, then <namespace>.<project domain>, then the install domain', () => {
    process.env.DOMAIN = 'cairn.example.net';
    expect(resolveEnvironmentHost({ namespace: 'shop-prod', customDomain: 'App.Shop.dev' }, project)).toBe('app.shop.dev');
    expect(resolveEnvironmentHost({ namespace: 'shop-prod', customDomain: null }, project)).toBe('shop-prod.shop.dev');
    expect(resolveEnvironmentHost({ namespace: 'shop-prod' }, { domain: null })).toBe('shop-prod.cairn.example.net');
    delete process.env.DOMAIN;
    expect(resolveEnvironmentHost({ namespace: 'shop-prod' }, null)).toBe('shop-prod.sslip.io');
    expect(defaultEnvironmentHost({ namespace: null }, project)).toBeNull();
  });

  it('the deploy and host checks route the custom domain too', () => {
    expect(environmentHost({ domain: 'shop-prod.shop.dev', namespace: 'shop-prod', customDomain: 'app.shop.dev' } as any, project as any)).toBe('app.shop.dev');
    expect(environmentHost({ domain: 'shop-prod.shop.dev', namespace: 'shop-prod', customDomain: null } as any, project as any)).toBe('shop-prod.shop.dev');
  });

  it('a project domain change moves only environments without a custom domain, never previews', () => {
    const envs = [
      { id: 'prod', name: 'production', namespace: 'shop-prod', customDomain: 'app.shop.dev' },
      { id: 'dev', name: 'development', namespace: 'shop-dev', customDomain: null },
      { id: 'pr', name: 'preview', namespace: 'preview-shop', customDomain: null },
      { id: 'old', name: 'staging', namespace: 'shop-staging', isActive: false },
    ];
    expect(hostsForProjectDomain(envs, 'New.dev')).toEqual([{ environmentId: 'dev', environmentName: 'development', host: 'shop-dev.new.dev' }]);
  });
});

describe('host conflicts with custom domains', () => {
  const rows: EnvironmentRow[] = [
    { id: 'shop-prod', name: 'production', domain: 'app.shop.dev', customDomain: 'app.shop.dev', namespace: 'shop-prod', projectId: 'shop', projectName: 'shop' },
    { id: 'shop-dev', name: 'development', domain: 'shop-dev.shop.dev', customDomain: null, namespace: 'shop-dev', projectId: 'shop', projectName: 'shop' },
    // Stale assigned host in `domain`; the custom domain is what this environment routes.
    { id: 'blog-prod', name: 'production', domain: 'blog-prod.shop.dev', customDomain: 'blog.shop.dev', namespace: 'blog-prod', projectId: 'blog', projectName: 'blog' },
  ];
  const deps = { loadEnvironments: async () => rows, listIngresses: async () => [] };

  it('refuses a custom domain another environment already uses', async () => {
    const conflicts = await findHostConflicts({ projectId: 'shop', environmentId: 'shop-dev', hosts: ['APP.shop.dev'], cluster: false }, deps);
    expect(conflicts).toEqual([expect.objectContaining({ host: 'app.shop.dev', environmentId: 'shop-prod', source: 'cairn' })]);
    const blog = await findHostConflicts({ projectId: 'shop', environmentId: 'shop-dev', hosts: ['blog.shop.dev'], cluster: false }, deps);
    expect(blog).toEqual([expect.objectContaining({ host: 'blog.shop.dev', projectName: 'blog' })]);
  });

  it('frees the assigned host of an environment that moved to a custom domain', async () => {
    expect(await findHostConflicts({ projectId: 'shop', environmentId: 'shop-dev', hosts: ['blog-prod.shop.dev'], cluster: false }, deps)).toEqual([]);
  });

  it('does not count the environment itself', async () => {
    expect(await findHostConflicts({ projectId: 'shop', environmentId: 'shop-prod', hosts: ['app.shop.dev'], cluster: false }, deps)).toEqual([]);
  });
});

describe('retargetManagedIngresses', () => {
  const managed = (name: string, host: string) => ({
    metadata: { name, labels: { 'app.kubernetes.io/managed-by': 'platform' } },
    spec: { tls: [{ hosts: [host], secretName: `${name}-tls` }], rules: [{ host, http: {} }] },
  });

  it('moves Cairn-managed Ingresses on the old host and leaves the rest alone', async () => {
    const own = { metadata: { name: 'user-ingress', labels: {} }, spec: { rules: [{ host: 'shop-prod.shop.dev' }] } };
    const api: IngressApi = {
      list: jest.fn(async () => [managed('web', 'shop-prod.shop.dev'), managed('other', 'unrelated.shop.dev'), own]),
      replace: jest.fn(async () => undefined),
    };
    expect(await retargetManagedIngresses('shop-prod', 'shop-prod.shop.dev', 'app.shop.dev', api)).toBe(1);
    expect(api.replace).toHaveBeenCalledTimes(1);
    const [ns, name, body] = (api.replace as jest.Mock).mock.calls[0];
    expect([ns, name]).toEqual(['shop-prod', 'web']);
    expect(body.spec.rules[0].host).toBe('app.shop.dev');
    expect(body.spec.tls[0]).toEqual({ hosts: ['app.shop.dev'], secretName: 'web-tls' });
  });

  it('does nothing when the host does not change', async () => {
    const api: IngressApi = { list: jest.fn(), replace: jest.fn() };
    expect(await retargetManagedIngresses('ns', 'a.shop.dev', 'A.shop.dev', api)).toBe(0);
    expect(api.list).not.toHaveBeenCalled();
  });
});
