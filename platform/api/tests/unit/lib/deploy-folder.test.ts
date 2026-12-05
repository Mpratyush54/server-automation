/**
 * Per-environment deploy folder: validated as a relative repository path, used for the
 * environment's Argo CD Application on every create, update and sync, never reset to k8s.
 */
jest.mock('../../../src/lib/namespace-baseline', () => ({ ensureProjectNamespace: jest.fn().mockResolvedValue({}) }));
const mockApi: any = {
  getNamespacedCustomObject: jest.fn(), replaceNamespacedCustomObject: jest.fn(), createNamespacedCustomObject: jest.fn(),
  patchNamespacedCustomObject: jest.fn(),
};
jest.mock('@kubernetes/client-node', () => ({
  KubeConfig: class { loadFromCluster() {} loadFromDefault() {} makeApiClient() { return mockApi; } },
  CoreV1Api: class {}, AppsV1Api: class {}, CustomObjectsApi: class {}, NetworkingV1Api: class {},
  setHeaderOptions: () => ({}), PatchStrategy: { MergePatch: 'application/merge-patch+json' },
}));

import {
  argoSourcePath, defaultDeployFolder, deployFolderProblem, normalizeDeployFolder, resolveDeployFolder,
} from '../../../src/lib/deploy-folder';
import { ensureAndSyncArgoApp } from '../../../src/lib/k8s';
import { setArgoSourcePath } from '../../../src/lib/argocd';

describe('normalizeDeployFolder', () => {
  it('accepts relative repository paths and normalizes them', () => {
    expect(normalizeDeployFolder('k8s-preview')).toBe('k8s-preview');
    expect(normalizeDeployFolder(' ./deploy/preview/ ')).toBe('deploy/preview');
    expect(normalizeDeployFolder('apps//web')).toBe('apps/web');
    expect(normalizeDeployFolder('.')).toBe('.');
    expect(normalizeDeployFolder('charts/web@v2')).toBe('charts/web@v2');
  });

  it('treats empty values as unset', () => {
    expect(normalizeDeployFolder(undefined)).toBeNull();
    expect(normalizeDeployFolder(null)).toBeNull();
    expect(normalizeDeployFolder('   ')).toBeNull();
  });

  it.each([
    ['/k8s', 'relative'],
    ['C:/k8s', 'relative'],
    ['~/k8s', 'relative'],
    ['../other-repo', 'no ..'],
    ['k8s/../../etc', 'no ..'],
    ['k8s\\preview', 'forward slashes'],
    ['k8s preview', 'may only contain'],
    ['k8s;rm', 'may only contain'],
  ])('refuses %s', (value, message) => {
    expect(() => normalizeDeployFolder(value)).toThrow(message);
    expect(deployFolderProblem(value)).toContain(message);
  });

  it('refuses non-strings and overlong paths', () => {
    expect(() => normalizeDeployFolder(42)).toThrow('string');
    expect(() => normalizeDeployFolder('a'.repeat(256))).toThrow('at most 255');
    expect(deployFolderProblem('k8s')).toBeNull();
  });
});

describe('resolveDeployFolder', () => {
  it('prefers the request, then the environment, then the deployment record', () => {
    expect(resolveDeployFolder({ requested: 'k8s-preview', environmentFolder: 'k8s', deploymentFolder: 'old' })).toBe('k8s-preview');
    expect(resolveDeployFolder({ environmentFolder: 'k8s-preview', deploymentFolder: 'k8s' })).toBe('k8s-preview');
    expect(resolveDeployFolder({ deploymentFolder: 'k8s-preview' })).toBe('k8s-preview');
  });

  it('returns null when nothing names a folder, and skips invalid stored values', () => {
    expect(resolveDeployFolder({})).toBeNull();
    expect(resolveDeployFolder({ environmentFolder: '../x', deploymentFolder: 'k8s-preview' })).toBe('k8s-preview');
  });

  it('falls back to the existing Application path before the default', () => {
    expect(argoSourcePath(null, 'k8s-preview')).toBe('k8s-preview');
    expect(argoSourcePath('k8s', 'k8s-preview')).toBe('k8s');
    expect(argoSourcePath(null, undefined)).toBe('k8s');
    expect(defaultDeployFolder('https://github.com/acme/server-automation')).toBe('examples/sdk-demo/k8s');
    expect(defaultDeployFolder('https://github.com/acme/shop')).toBe('k8s');
  });
});

describe('ensureAndSyncArgoApp', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    for (const m of Object.values(mockApi) as jest.Mock[]) m.mockResolvedValue({});
  });
  const base = { projectId: 'p', environmentName: 'development', appName: 'shop-dev', repoURL: 'https://github.com/acme/shop', targetRevision: 'main', namespace: 'shop-dev' };

  it('keeps the path of an existing Application when the deploy names none', async () => {
    mockApi.getNamespacedCustomObject.mockResolvedValue({ metadata: { resourceVersion: '7' }, spec: { source: { path: 'k8s-preview' } } });
    const result = await ensureAndSyncArgoApp(base);
    expect(result).toEqual({ ok: true, path: 'k8s-preview' });
    const body = mockApi.replaceNamespacedCustomObject.mock.calls[0][0].body;
    expect(body.spec.source.path).toBe('k8s-preview');
  });

  it('writes the environment folder on update and on create', async () => {
    mockApi.getNamespacedCustomObject.mockResolvedValue({ metadata: { resourceVersion: '7' }, spec: { source: { path: 'k8s' } } });
    await ensureAndSyncArgoApp({ ...base, path: 'k8s-preview' });
    expect(mockApi.replaceNamespacedCustomObject.mock.calls[0][0].body.spec.source.path).toBe('k8s-preview');

    mockApi.getNamespacedCustomObject.mockRejectedValue(Object.assign(new Error('not found'), { code: 404 }));
    await ensureAndSyncArgoApp({ ...base, path: 'k8s-preview' });
    expect(mockApi.createNamespacedCustomObject.mock.calls[0][0].body.spec.source.path).toBe('k8s-preview');
  });

  it('uses the default only for a new Application without a folder', async () => {
    mockApi.getNamespacedCustomObject.mockRejectedValue(Object.assign(new Error('not found'), { code: 404 }));
    const result = await ensureAndSyncArgoApp({ ...base, defaultPath: 'examples/sdk-demo/k8s' });
    expect(result.path).toBe('examples/sdk-demo/k8s');
  });
});

describe('setArgoSourcePath', () => {
  beforeEach(() => jest.clearAllMocks());

  it('patches the path of a Cairn-managed Application with a resourceVersion precondition', async () => {
    mockApi.getNamespacedCustomObject.mockResolvedValue({ metadata: { resourceVersion: '9', labels: { 'app.kubernetes.io/managed-by': 'platform' } }, spec: { source: { path: 'k8s' } } });
    mockApi.patchNamespacedCustomObject.mockResolvedValue({});
    await expect(setArgoSourcePath(mockApi, 'shop-dev', 'k8s-preview')).resolves.toBe(true);
    expect(mockApi.patchNamespacedCustomObject.mock.calls[0][0].body).toEqual([
      { op: 'test', path: '/metadata/resourceVersion', value: '9' },
      { op: 'add', path: '/spec/source/path', value: 'k8s-preview' },
    ]);
  });

  it('leaves missing, foreign and multi-source Applications alone', async () => {
    mockApi.getNamespacedCustomObject.mockRejectedValueOnce(Object.assign(new Error('nf'), { code: 404 }));
    await expect(setArgoSourcePath(mockApi, 'x', 'k8s')).resolves.toBe(false);
    mockApi.getNamespacedCustomObject.mockResolvedValueOnce({ metadata: { labels: {} }, spec: { source: { path: 'k8s' } } });
    await expect(setArgoSourcePath(mockApi, 'x', 'k8s-preview')).resolves.toBe(false);
    mockApi.getNamespacedCustomObject.mockResolvedValueOnce({ metadata: { labels: { 'app.kubernetes.io/managed-by': 'platform' } }, spec: { source: { path: 'a' }, sources: [] } });
    await expect(setArgoSourcePath(mockApi, 'x', 'k8s-preview')).resolves.toBe(false);
    expect(mockApi.patchNamespacedCustomObject).not.toHaveBeenCalled();
  });
});
