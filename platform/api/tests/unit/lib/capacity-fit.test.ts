/**
 * Fit warnings for a deploy, a CPU/memory change and an autoscaling maximum (#17): extra requests
 * at the rollout peak against the cluster's free allocatable. Quota problems are reported, not thrown.
 */
jest.mock('@kubernetes/client-node', () => ({ KubeConfig: class {}, CoreV1Api: class {}, AppsV1Api: class {} }));
const mockFit = jest.fn();
jest.mock('../../../src/lib/cluster-capacity', () => ({
  ...jest.requireActual('../../../src/lib/cluster-capacity'),
  checkFit: (...a: any[]) => mockFit(...a),
}));

import { autoscalingFitCheck, deployDemand, resourcesDemand, resourcesFitCheck, scalingDemand, usageOf } from '../../../src/lib/capacity-fit';

const MI = 1024 ** 2;
const labels = { app: 'web' };
const deployment = (replicas: number, cpu = '500m', memory = '256Mi', extra: any = {}) => ({
  metadata: { name: 'source-env-1', labels: { 'platform.io/project': 'p1' } },
  spec: {
    replicas, selector: { matchLabels: labels }, strategy: extra.strategy,
    template: { metadata: { labels }, spec: { containers: [{ name: 'app', resources: { requests: { cpu, memory }, limits: { cpu: '1', memory: '512Mi' } } }] } },
  },
});
const runningPod = (cpu = '500m', memory = '256Mi') => ({
  metadata: { name: `web-${Math.random()}`, labels },
  spec: { containers: [{ name: 'app', resources: { requests: { cpu, memory }, limits: { cpu: '1', memory: '512Mi' } } }] },
  status: { phase: 'Running' },
});

beforeEach(() => mockFit.mockReset());

it('reads what running pods of a workload hold', () => {
  expect(usageOf(deployment(1), [runningPod(), runningPod(), { ...runningPod(), metadata: { name: 'other', labels: { app: 'db' } } }]))
    .toEqual({ cpu: 1, memory: 512 * MI });
});

it('autoscaling to 6 replicas: 6 + 2 surge pods, minus the one running', () => {
  const d = scalingDemand({ enabled: true, maxReplicas: 6 }, [deployment(1)], [runningPod()]);
  expect(d.pods).toBe(8);
  expect(d.extra.cpu).toBeCloseTo(3.5);
  expect(d.extra.memory).toBe(7 * 256 * MI);
  expect(scalingDemand({ enabled: false, maxReplicas: 6 }, [deployment(1)], [runningPod()]).extra).toEqual({ cpu: 0, memory: 0 });
});

it('a CPU/memory change restarts every replica at the new size, with surge', () => {
  const settings = { requests: { cpu: '1', memory: '512Mi' }, limits: { cpu: '2', memory: '1Gi' } };
  // 2 replicas + 1 surge at 1 CPU, minus 2 × 500m running: 2 CPU more.
  const d = resourcesDemand(settings, [deployment(2)], [runningPod(), runningPod()]);
  expect(d.pods).toBe(3);
  expect(d.extra.cpu).toBeCloseTo(2);
  // Recreate: no surge.
  expect(resourcesDemand(settings, [deployment(2, '500m', '256Mi', { strategy: { type: 'Recreate' } })], [runningPod(), runningPod()]).extra.cpu).toBeCloseTo(1);
  // Before the first deploy: one pod.
  expect(resourcesDemand(settings, [], []).extra).toEqual({ cpu: 1, memory: 512 * MI });
});

it('a deploy needs room for the surge pod; a first deploy for one pod', () => {
  const d = deployDemand([deployment(4)], [runningPod(), runningPod(), runningPod(), runningPod()], { cpu: 0.1, memory: 128 * MI });
  expect(d.pods).toBe(5);
  expect(d.extra.cpu).toBeCloseTo(0.5);
  expect(deployDemand([], [], { cpu: 0.1, memory: 128 * MI }).extra).toEqual({ cpu: 0.1, memory: 128 * MI });
});

function clients(deployments: any[], pods: any[], quotas: any[] = []) {
  return {
    core: {
      readNamespace: async () => ({ metadata: { labels: { 'platform.io/project': 'p1', 'platform.io/env': 'development' } } }),
      listNamespacedResourceQuota: async () => ({ items: quotas }),
      listNamespacedLimitRange: async () => ({ items: [] }),
      listNamespacedPod: async () => ({ items: pods }),
    },
    apps: { listNamespacedDeployment: async () => ({ items: deployments }) },
  } as any;
}
const env = { id: 'env-1', name: 'development', namespace: 'p1-dev', projectId: 'p1', resources: null, autoscaling: null } as any;

it('returns the capacity warning and the quota problem without throwing', async () => {
  mockFit.mockResolvedValue({ fits: false, message: "Won't fit: needs 3.5 CPU more, 920m CPU free." });
  const quota = { metadata: { name: 'q' }, spec: { hard: { 'requests.cpu': '2' } }, status: { used: { 'requests.cpu': '500m' } } };
  const result = await autoscalingFitCheck(env, { enabled: true, minReplicas: 1, maxReplicas: 6, targetCpuPercent: 70 }, clients([deployment(1)], [runningPod()], [quota]));
  expect(result.quotaError).toContain('ResourceQuota');
  expect(result.capacity?.message).toContain("Won't fit");
  expect(mockFit.mock.calls[0][0].pods).toBe(8);
  expect(await autoscalingFitCheck(env, { enabled: false, minReplicas: 1, maxReplicas: 3 }, clients([], []))).toEqual({ quotaError: null, capacity: null });
});

it('checks container resources against the Cairn workload only', async () => {
  mockFit.mockResolvedValue({ fits: true, message: null });
  const repoWorkload = { ...deployment(3), metadata: { name: 'repo-app', labels: {} } };
  const result = await resourcesFitCheck(env, { requests: { cpu: '1', memory: '512Mi' }, limits: { cpu: '2', memory: '1Gi' } }, clients([deployment(1), repoWorkload], [runningPod()]));
  expect(result).toEqual({ quotaError: null, capacity: { fits: true, message: null } });
  expect(mockFit.mock.calls[0][0].pods).toBe(2);
});
