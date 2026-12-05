jest.mock('../../../src/lib/namespace-baseline', () => ({ ensureProjectNamespace: jest.fn().mockResolvedValue({}) }));
const mockStoredResources = jest.fn();
jest.mock('../../../src/lib/app-resources-store', () => ({ storedEnvironmentResources: (...a: unknown[]) => mockStoredResources(...a) }));
const mockApi: any = {
  readNamespacedDeployment: jest.fn(),
  getNamespacedCustomObject: jest.fn(), replaceNamespacedCustomObject: jest.fn(),
  listNamespacedDeployment: jest.fn(), patchNamespacedDeployment: jest.fn(), patchNamespacedDeploymentScale: jest.fn(),
  deleteNamespacedDeployment: jest.fn(), deleteNamespacedCustomObject: jest.fn(),
  deleteNamespacedService: jest.fn(), deleteNamespacedIngress: jest.fn(),
  createNamespace: jest.fn(), createNamespacedDeployment: jest.fn(), createNamespacedService: jest.fn(), createNamespacedIngress: jest.fn(),
};
jest.mock('@kubernetes/client-node', () => ({ KubeConfig: class { loadFromCluster() {} makeApiClient() { return mockApi; } }, CoreV1Api: class {}, AppsV1Api: class {}, CustomObjectsApi: class {}, NetworkingV1Api: class {} }));
import { operateProjectWorkloads, deployK8sPreview, terminateK8sPreview, previewResourceName, previewNamespace } from '../../../src/lib/k8s';
beforeEach(() => {
  jest.clearAllMocks();
  for (const method of Object.values(mockApi) as jest.Mock[]) method.mockResolvedValue({});
  mockApi.readNamespacedDeployment.mockResolvedValue({ metadata: { labels: { 'platform-project-id': 'id-a' } } });
  mockApi.getNamespacedCustomObject.mockResolvedValue({ spec: {} });
  mockApi.listNamespacedDeployment.mockResolvedValue({ items: [{ metadata: { name: 'web' } }] });
});
it('restarts the discovered workload using the Kubernetes API', async () => {
  await operateProjectWorkloads('project-ns', 'project-app', 'restart');
  expect(mockApi.patchNamespacedDeployment).toHaveBeenCalledWith(expect.objectContaining({ name: 'web', namespace: 'project-ns', body: expect.any(Array) }), expect.anything());
});
it('scales the discovered workload using the Kubernetes scale API', async () => {
  await operateProjectWorkloads('project-ns', 'project-app', 'scale', 3);
  expect(mockApi.replaceNamespacedCustomObject).toHaveBeenCalledWith(expect.objectContaining({ body: expect.objectContaining({ spec: expect.objectContaining({ ignoreDifferences: expect.arrayContaining([expect.objectContaining({ jsonPointers: ['/spec/replicas'] })]) }) }) }));
  expect(mockApi.patchNamespacedDeploymentScale).toHaveBeenCalledWith({ name: 'web', namespace: 'project-ns', body: { spec: { replicas: 3 } } });
});
it('deletes the Argo reconciler and workload when terminating', async () => {
  await operateProjectWorkloads('project-ns', 'project-app', 'terminate');
  expect(mockApi.deleteNamespacedCustomObject).toHaveBeenCalledWith(expect.objectContaining({ name: 'project-app', plural: 'applications' }));
  expect(mockApi.deleteNamespacedDeployment).toHaveBeenCalledWith({ name: 'web', namespace: 'project-ns' });
});
it('propagates API failure instead of claiming termination', async () => {
  mockApi.deleteNamespacedCustomObject.mockRejectedValueOnce(new Error('forbidden'));
  await expect(operateProjectWorkloads('project-ns', 'project-app', 'terminate')).rejects.toThrow('forbidden');
  expect(mockApi.deleteNamespacedDeployment).not.toHaveBeenCalled();
});
it('gives identical branches in different projects distinct preview workload names', async () => {
  await deployK8sPreview('alpha.beta', 'feature/test', 'nginx:alpine', 'id-a');
  expect(mockApi.createNamespacedDeployment.mock.calls[0][0].body.spec.template.spec.containers[0].resources).toEqual({ requests: { cpu: '100m', memory: '128Mi' }, limits: { cpu: '500m', memory: '512Mi' } });
  expect(mockApi.createNamespacedDeployment.mock.calls[0][0].body.spec.template.spec.containers[0].readinessProbe).toEqual({ tcpSocket: { port: 8080 }, periodSeconds: 2, failureThreshold: 30 });
  // Non-root containers without capabilities cannot bind 80: the app listens on $PORT.
  expect(mockApi.createNamespacedDeployment.mock.calls[0][0].body.spec.template.spec.containers[0].env).toEqual(expect.arrayContaining([{ name: 'PORT', value: '8080' }]));
  expect(mockApi.createNamespacedService.mock.calls[0][0].body.spec.ports).toEqual([{ port: 80, targetPort: 8080 }]);
  expect(mockApi.createNamespacedDeployment.mock.calls[0][0].body.spec.template.spec.imagePullSecrets).toBeUndefined();
  await deployK8sPreview('alpha-beta', 'feature/test', 'nginx:alpine', 'id-b');
  const names = mockApi.createNamespacedDeployment.mock.calls.map((call: any) => call[0].body.metadata.name);
  expect(names[0]).not.toBe(names[1]);
  const namespaces = mockApi.createNamespacedDeployment.mock.calls.map((call: any) => call[0].namespace);
  expect(namespaces[0]).not.toBe(namespaces[1]);
  expect(namespaces[0]).not.toBe('preview');
  expect(mockApi.createNamespacedDeployment.mock.calls[0][0].body.spec.template.spec.securityContext.runAsNonRoot).toBe(true);
  expect(previewResourceName('id-a', 'feature/a.b')).not.toBe(previewResourceName('id-a', 'feature/a-b'));
});
it('uses the stored preview name and finds the preview in the project preview namespace', async () => {
  expect(await terminateK8sPreview('feature/test', 'id-a', 'preview-recorded')).toBe(true);
  expect(mockApi.deleteNamespacedDeployment).toHaveBeenCalledWith({ name: 'preview-recorded', namespace: previewNamespace('id-a') });
  expect(mockApi.deleteNamespacedIngress).toHaveBeenCalled();
});
it('falls back to the legacy shared preview namespace for existing infrastructure', async () => {
  mockApi.readNamespacedDeployment.mockRejectedValueOnce({ code: 404 });
  expect(await terminateK8sPreview('feature/test', 'id-a', 'preview-legacy-recorded')).toBe(true);
  expect(mockApi.deleteNamespacedDeployment).toHaveBeenCalledWith({ name: 'preview-legacy-recorded', namespace: 'preview' });
});
it('treats a preview that is already gone as terminated, without touching the shared namespace', async () => {
  mockApi.readNamespacedDeployment.mockRejectedValue({ code: 404 });
  expect(await terminateK8sPreview('feature/test', 'id-a', 'preview-gone')).toBe(true);
  expect(mockApi.deleteNamespacedDeployment).not.toHaveBeenCalled();
  expect(mockApi.deleteNamespacedService).toHaveBeenCalledTimes(1);
  expect(mockApi.deleteNamespacedService).toHaveBeenCalledWith({ name: 'preview-gone', namespace: previewNamespace('id-a') });
});
it('uses an explicitly recorded namespace only', async () => {
  expect(await terminateK8sPreview('feature/test', 'id-a', 'preview-recorded', 'recorded-ns')).toBe(true);
  expect(mockApi.readNamespacedDeployment).toHaveBeenCalledTimes(1);
  expect(mockApi.deleteNamespacedDeployment).toHaveBeenCalledWith({ name: 'preview-recorded', namespace: 'recorded-ns' });
});
it('replaces an existing preview Service with its resourceVersion and clusterIP (port change)', async () => {
  mockApi.createNamespacedService.mockRejectedValueOnce({ code: 409 });
  mockApi.readNamespacedService = jest.fn().mockResolvedValue({ metadata: { resourceVersion: '7' }, spec: { clusterIP: '10.43.0.9', clusterIPs: ['10.43.0.9'] } });
  mockApi.replaceNamespacedService = jest.fn().mockResolvedValue({});
  await deployK8sPreview('alpha', 'feature/test', 'nginx:alpine', 'id-a');
  const body = mockApi.replaceNamespacedService.mock.calls[0][0].body;
  expect(body.metadata.resourceVersion).toBe('7');
  expect(body.spec).toEqual(expect.objectContaining({ clusterIP: '10.43.0.9', ports: [{ port: 80, targetPort: 8080 }] }));
});
it('fails closed for unrecorded legacy previews and for API errors', async () => {
  await expect(terminateK8sPreview('feature/test', 'id-a')).rejects.toThrow(/Recorded/);
  mockApi.deleteNamespacedDeployment.mockRejectedValueOnce(new Error('offline'));
  expect(await terminateK8sPreview('feature/test', 'id-a', previewResourceName('id-a', 'feature/test'))).toBe(false);
});

it('rejects stored preview names owned by another project', async () => {
  mockApi.readNamespacedDeployment.mockResolvedValueOnce({ metadata: { labels: { 'platform-project-id': 'foreign' } } });
  expect(await terminateK8sPreview('feature/test', 'id-a', 'preview-foreign')).toBe(false);
  expect(mockApi.deleteNamespacedDeployment).not.toHaveBeenCalled();
});

it('applies the stored container resources of the preview environment', async () => {
  const stored = { requests: { cpu: '50m', memory: '64Mi' }, limits: { cpu: '250m', memory: '256Mi' } };
  mockStoredResources.mockResolvedValueOnce(stored);
  await deployK8sPreview('alpha', 'feature/sized', 'nginx:alpine', 'id-a');
  expect(mockStoredResources).toHaveBeenCalledWith('id-a', 'preview');
  expect(mockApi.createNamespacedDeployment.mock.calls[0][0].body.spec.template.spec.containers[0].resources).toEqual(stored);
});
