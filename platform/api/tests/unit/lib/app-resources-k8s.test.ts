jest.mock('@kubernetes/client-node', () => ({}));
import { applyEnvironmentResources, isCairnWorkload, readEnvironmentResources } from '../../../src/lib/app-resources-k8s';
import { SOURCE_DEFAULT_RESOURCES } from '../../../src/lib/app-resources';

const env: any = { id: 'env-1', projectId: 'p1', name: 'staging', namespace: 'p1-staging', autoscaling: null, resources: null };
const settings = { requests: { cpu: '200m', memory: '256Mi' }, limits: { cpu: '1', memory: '768Mi' } };

function deployment(name: string, labels: Record<string, string>, resources: any = SOURCE_DEFAULT_RESOURCES) {
  return { metadata: { name, labels }, spec: { replicas: 1, selector: { matchLabels: { app: name } },
    template: { metadata: { labels: { app: name } }, spec: { containers: [{ name: 'app', resources: structuredClone(resources) }] } } } };
}

function cluster(opts: { quota?: any; namespace?: boolean } = {}) {
  const source = deployment('source-env-1', { app: 'source-env-1', 'platform.io/project': 'p1' });
  const repo = deployment('web', { app: 'web' }, { requests: { cpu: '50m', memory: '64Mi' }, limits: { cpu: '200m', memory: '128Mi' } });
  const c: any = {
    core: {
      readNamespace: jest.fn(async () => {
        if (opts.namespace === false) throw { code: 404 };
        return { metadata: { labels: { 'platform.io/project': 'p1', 'platform.io/env': 'staging' } } };
      }),
      listNamespacedResourceQuota: jest.fn().mockResolvedValue({ items: opts.quota ? [opts.quota] : [] }),
      listNamespacedLimitRange: jest.fn().mockResolvedValue({ items: [{ metadata: { name: 'project-defaults' }, spec: { limits: [{ type: 'Container', max: { memory: '2Gi' } }] } }] }),
      listNamespacedPod: jest.fn().mockResolvedValue({ items: [] }),
    },
    apps: { listNamespacedDeployment: jest.fn().mockResolvedValue({ items: [source, repo] }), replaceNamespacedDeployment: jest.fn().mockResolvedValue({}) },
  };
  return { c, source, repo };
}

it('recognises Cairn source workloads and previews only', () => {
  expect(isCairnWorkload(env, { metadata: { name: 'source-env-1', labels: { 'platform.io/project': 'p1' } } })).toBe(true);
  expect(isCairnWorkload(env, { metadata: { name: 'source-env-1', labels: { 'platform.io/project': 'other' } } })).toBe(false);
  expect(isCairnWorkload(env, { metadata: { name: 'web', labels: {} } })).toBe(false);
  expect(isCairnWorkload({ ...env, name: 'preview' }, { metadata: { name: 'pv-x', labels: { 'platform-project-id': 'p1' } } })).toBe(true);
});

it('rolls only Cairn-generated workloads onto the new values and leaves repository workloads alone', async () => {
  const { c } = cluster();
  const result = await applyEnvironmentResources(env, settings, c);
  expect(result).toEqual({ updated: 1, validated: true });
  expect(c.apps.replaceNamespacedDeployment).toHaveBeenCalledTimes(1);
  const call = c.apps.replaceNamespacedDeployment.mock.calls[0][0];
  expect(call.name).toBe('source-env-1');
  expect(call.namespace).toBe('p1-staging');
  expect(call.body.spec.template.spec.containers[0].resources).toEqual(settings);
});

it('does not roll a workload that already has the values', async () => {
  const { c } = cluster();
  await applyEnvironmentResources(env, null, c);
  expect(c.apps.replaceNamespacedDeployment).not.toHaveBeenCalled();
});

it('refuses values above the quota before changing anything', async () => {
  const { c } = cluster({ quota: { metadata: { name: 'project-quota' }, spec: { hard: { 'limits.memory': '1Gi' } }, status: { used: { 'limits.memory': '640Mi' } } } });
  await expect(applyEnvironmentResources(env, settings, c)).rejects.toMatchObject({ status: 409, message: expect.stringContaining('ResourceQuota "project-quota"') });
  expect(c.apps.replaceNamespacedDeployment).not.toHaveBeenCalled();
});

it('stores without validation when the environment has no namespace yet', async () => {
  const { c } = cluster({ namespace: false });
  expect(await applyEnvironmentResources(env, settings, c)).toEqual({ updated: 0, validated: false });
});

it('refuses a namespace owned by another project', async () => {
  const { c } = cluster();
  c.core.readNamespace.mockResolvedValue({ metadata: { labels: { 'platform.io/project': 'other', 'platform.io/env': 'staging' } } });
  await expect(applyEnvironmentResources(env, settings, c)).rejects.toMatchObject({ status: 409 });
});

it('reports repository workloads as set in the repo, with their live values', async () => {
  const { c } = cluster();
  const read = await readEnvironmentResources(env, c);
  expect(read.effective).toEqual(SOURCE_DEFAULT_RESOURCES);
  expect(read.workloads.map((w: any) => [w.name, w.managedBy])).toEqual([['source-env-1', 'cairn'], ['web', 'repo']]);
  expect(read.workloads[1].containers[0].limits).toEqual({ cpu: '200m', memory: '128Mi' });
  expect(read.limitRange).toEqual({ max: { memory: '2Gi' }, min: null, maxLimitRequestRatio: null });
});
