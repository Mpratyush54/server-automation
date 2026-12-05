/**
 * Two environments (or projects) that claim one ingress host: the deploy is refused up front with
 * the owner's name instead of waiting 3 minutes for "ArgoCD sync timed out".
 */
jest.mock('@kubernetes/client-node', () => ({ KubeConfig: class {}, NetworkingV1Api: class {} }));
jest.mock('../../../src/config/database', () => ({ getDb: jest.fn() }));

import {
  assertHostsFree, environmentHost, findHostConflicts, hostConflictMessage, HostConflictError, ingressHosts,
  normalizeHost, parseIngressHostClash, EnvironmentRow,
} from '../../../src/lib/host-conflicts';

const rows: EnvironmentRow[] = [
  { id: 'dev', name: 'development', domain: 'shop-dev.example.com', namespace: 'shop-dev', projectId: 'shop', projectName: 'shop' },
  { id: 'prod', name: 'production', domain: 'shop.example.com', namespace: 'shop-prod', projectId: 'shop', projectName: 'shop' },
  { id: 'blog', name: 'production', domain: 'blog.example.com', namespace: 'blog-prod', projectId: 'blog', projectName: 'blog' },
];
const ingress = (name: string, ...hosts: string[]) => ({ metadata: { name }, spec: { rules: hosts.map((host) => ({ host })) } });
const deps = (ingresses: Record<string, any[]> = {}, envs = rows) => ({
  loadEnvironments: jest.fn(async () => envs),
  listIngresses: jest.fn(async (ns: string) => { if (ns === 'broken') throw new Error('forbidden'); return ingresses[ns] || []; }),
});

it('normalizes hosts from domains and URLs', () => {
  expect(normalizeHost('HTTPS://Shop.Example.com:443/path')).toBe('shop.example.com');
  expect(normalizeHost('shop.example.com.')).toBe('shop.example.com');
  expect(normalizeHost('')).toBeNull();
  expect(normalizeHost('not a host')).toBeNull();
  expect(ingressHosts(ingress('web', 'A.example.com', ''))).toEqual(['a.example.com']);
});

it('derives the host a deploy routes to', () => {
  expect(environmentHost({ domain: 'Shop.example.com', namespace: 'shop-prod' } as any, null)).toBe('shop.example.com');
  expect(environmentHost({ domain: '', namespace: 'shop-dev' } as any, { domain: 'example.org' } as any)).toBe('shop-dev.example.org');
});

it('finds a host another environment of the same project has in the database', async () => {
  const conflicts = await findHostConflicts({ projectId: 'shop', environmentId: 'dev', hosts: ['shop.example.com'] }, deps());
  expect(conflicts).toEqual([expect.objectContaining({ host: 'shop.example.com', source: 'cairn', environmentName: 'production', projectId: 'shop' })]);
  expect(hostConflictMessage(conflicts[0], 'shop')).toBe(
    'Host shop.example.com is already used by the production environment of this project. Give this environment another domain, or remove the host from the other environment first.');
});

it('names the other project when the host belongs to another project', async () => {
  const d = deps();
  await expect(assertHostsFree({ projectId: 'shop', environmentId: 'dev', hosts: ['blog.example.com'] }, d))
    .rejects.toThrow('the production environment of project "blog"');
  const err = await assertHostsFree({ projectId: 'shop', environmentId: 'dev', hosts: ['blog.example.com'] }, d).catch((e) => e);
  expect(err).toBeInstanceOf(HostConflictError);
  expect(err.statusCode).toBe(409);
  expect(err.code).toBe('host_conflict');
});

it('finds Ingresses in other environments namespaces that claim the host', async () => {
  const d = deps({ 'blog-prod': [ingress('legacy', 'shop-dev.example.com')] });
  const conflicts = await findHostConflicts({ projectId: 'shop', environmentId: 'dev', hosts: ['shop-dev.example.com'] }, d);
  expect(conflicts).toEqual([expect.objectContaining({ source: 'cluster', namespace: 'blog-prod', ingress: 'legacy', environmentName: 'production', projectName: 'blog' })]);
  expect(hostConflictMessage(conflicts[0], 'shop')).toContain('(Ingress blog-prod/legacy)');
  // The environment's own namespace is never read as a clash.
  expect(d.listIngresses).not.toHaveBeenCalledWith('shop-dev');
});

it('does not report the environment itself or unreadable namespaces', async () => {
  const envs = [...rows, { id: 'x', name: 'staging', domain: null, namespace: 'broken', projectId: 'x', projectName: 'x' }];
  const d = deps({ 'shop-dev': [ingress('web', 'shop-dev.example.com')] }, envs);
  await expect(findHostConflicts({ projectId: 'shop', environmentId: 'dev', hosts: ['shop-dev.example.com'] }, d)).resolves.toEqual([]);
  expect(d.listIngresses).toHaveBeenCalledWith('broken');
});

it('ignores preview rows of the same project, which share a namespace per branch', async () => {
  const envs: EnvironmentRow[] = [
    { id: 'p1', name: 'preview', domain: 'feat.shop.example.com', namespace: 'preview-shop', projectId: 'shop', projectName: 'shop' },
    { id: 'p2', name: 'preview', domain: 'feat.shop.example.com', namespace: 'preview-shop-b', projectId: 'shop', projectName: 'shop' },
  ];
  await expect(findHostConflicts({ projectId: 'shop', environmentId: 'p1', hosts: ['feat.shop.example.com'] }, deps({}, envs))).resolves.toEqual([]);
});

it('never blocks a deploy when the environments cannot be read', async () => {
  const d = { loadEnvironments: jest.fn(async () => { throw new Error('db down'); }), listIngresses: jest.fn() };
  await expect(findHostConflicts({ projectId: 'shop', environmentId: 'dev', hosts: ['shop.example.com'] }, d as any)).resolves.toEqual([]);
  await expect(findHostConflicts({ projectId: 'shop', environmentId: 'dev', hosts: [null, ''] }, deps())).resolves.toEqual([]);
});

it('reads the ingress-nginx admission refusal Argo CD reports', () => {
  const message = 'admission webhook "validate.nginx.ingress.kubernetes.io" denied the request: host "shop.example.com" and path "/" is already defined in ingress shop-prod/web';
  expect(parseIngressHostClash(message)).toEqual({ host: 'shop.example.com', namespace: 'shop-prod', ingress: 'web' });
  expect(parseIngressHostClash('something else')).toBeNull();
});
