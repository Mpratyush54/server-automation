/**
 * Cluster capacity (#17): allocatable vs requested vs limits per node, pods waiting for room, and
 * "won't fit" warnings that count replicas and the rolling-update surge.
 */
import {
  capacityDetail, capacitySummary, checkFit, clusterCapacity, demand, fitDemand, freeOnNodes, limitRangeDefaults,
  peakReplicas, podAmount, readClusterCapacity, resetCapacityCacheForTests, shortResources, unschedulableMessage, CAPACITY_CACHE_MS,
} from '../../../src/lib/cluster-capacity';

beforeEach(() => resetCapacityCacheForTests());

const GI = 1024 ** 3;
const MI = 1024 ** 2;

const node = (name: string, cpu: string, memory: string, extra: any = {}) => ({
  metadata: { name },
  spec: extra.spec || {},
  status: { allocatable: { cpu, memory, pods: '110' }, conditions: [{ type: 'Ready', status: extra.ready === false ? 'False' : 'True' }] },
});
const pod = (name: string, nodeName: string | null, requests: any, limits: any = {}, extra: any = {}) => ({
  metadata: { name, namespace: extra.namespace || 'shop-dev', creationTimestamp: '2026-12-01T10:00:00Z' },
  spec: { nodeName: nodeName || undefined, containers: [{ name: 'app', resources: { requests, limits } }], ...(extra.spec || {}) },
  status: { phase: extra.phase || (nodeName ? 'Running' : 'Pending'), conditions: extra.conditions || [] },
});
const unschedulable = (message: string) => [{ type: 'PodScheduled', status: 'False', reason: 'Unschedulable', message }];

describe('podAmount', () => {
  it('sums app containers, takes the largest init container and adds the overhead', () => {
    const spec = {
      containers: [{ resources: { requests: { cpu: '250m', memory: '256Mi' } } }, { resources: { requests: { cpu: '250m', memory: '128Mi' } } }],
      initContainers: [{ resources: { requests: { cpu: '1', memory: '64Mi' } } }],
      overhead: { cpu: '10m' },
    };
    const amount = podAmount(spec, 'requests');
    expect(amount.cpu).toBeCloseTo(1.01);
    expect(amount.memory).toBe(384 * MI);
  });
  it('uses the limit as the request when only a limit is set, then LimitRange defaults', () => {
    expect(podAmount({ containers: [{ resources: { limits: { cpu: '500m' } } }] }, 'requests').cpu).toBeCloseTo(0.5);
    const defaults = limitRangeDefaults([{ spec: { limits: [{ type: 'Container', defaultRequest: { cpu: '100m', memory: '128Mi' }, default: { cpu: '1' } } ] } }]);
    expect(podAmount({ containers: [{}] }, 'requests', defaults)).toEqual({ cpu: 0.1, memory: 128 * MI });
    expect(podAmount({ containers: [{}] }, 'limits', defaults).cpu).toBe(1);
  });
});

describe('clusterCapacity', () => {
  // The real install: one 4-core node, 77% CPU reserved, limits far above the node.
  const nodes = [node('node-1', '4', '16Gi')];
  const pods = [
    pod('api', 'node-1', { cpu: '2', memory: '4Gi' }, { cpu: '8', memory: '8Gi' }),
    pod('web', 'node-1', { cpu: '1080m', memory: '2Gi' }, { cpu: '8320m', memory: '4Gi' }),
    pod('done', 'node-1', { cpu: '1', memory: '1Gi' }, {}, { phase: 'Succeeded' }),
    pod('dev-web', null, { cpu: '1', memory: '512Mi' }, {}, { conditions: unschedulable('0/1 nodes are available: 1 Insufficient cpu.') }),
  ];

  it('adds up requests and limits per node and in total, ignoring finished pods', () => {
    const c = clusterCapacity(nodes, pods);
    expect(c.nodes[0].requested.cpu).toBeCloseTo(3.08);
    expect(c.nodes[0].pods).toBe(2);
    expect(c.percent).toEqual({ cpu: 77, memory: 38, cpuLimits: 408, memoryLimits: 75 });
    expect(c.total.free.cpu).toBeCloseTo(0.92);
    expect(c.total.free.memory).toBe(10 * GI);
  });

  it('lists pods waiting for room and marks the cluster full', () => {
    const c = clusterCapacity(nodes, pods);
    expect(c.pending).toEqual([expect.objectContaining({ name: 'dev-web', namespace: 'shop-dev', short: ['cpu'] })]);
    expect(c.level).toBe('full');
    expect(clusterCapacity(nodes, pods.slice(0, 2)).level).toBe('high');
    expect(clusterCapacity(nodes, []).level).toBe('ok');
  });

  it('does not count cordoned or NotReady nodes as free room', () => {
    const c = clusterCapacity([node('a', '2', '4Gi'), node('b', '2', '4Gi', { spec: { unschedulable: true } }), node('c', '2', '4Gi', { ready: false })], []);
    expect(c.total.allocatable.cpu).toBe(6);
    expect(freeOnNodes(c.nodes).cpu).toBe(2);
  });

  it('reads scheduler messages', () => {
    expect(shortResources('0/3 nodes are available: 2 Insufficient memory, 1 Insufficient cpu, 1 Too many pods.')).toEqual(['cpu', 'memory', 'pods']);
    expect(unschedulableMessage(pod('x', null, {}, {}, { conditions: unschedulable('taint') }))).toBe('taint');
    expect(unschedulableMessage(pod('x', 'node-1', {}))).toBeNull();
  });

  it('gives others a summary without node or pod names', () => {
    const c = clusterCapacity(nodes, pods);
    const summary = capacitySummary(c);
    expect(summary).toEqual({ level: 'full', percent: c.percent, nodes: 1, pendingCount: 1 });
    expect(JSON.stringify(summary)).not.toContain('dev-web');
    const detail = capacityDetail(c);
    expect(detail.nodes[0]).toEqual(expect.objectContaining({ name: 'node-1', percent: expect.objectContaining({ cpu: 77, cpuLimits: 408 }) }));
    expect(detail.total.allocatable.cpu).toBe('4');
    expect(detail.pending[0].name).toBe('dev-web');
  });
});

describe('fit', () => {
  it('counts the rolling-update surge on top of the replicas', () => {
    expect(peakReplicas(4)).toBe(5); // 25% of 4, rounded up
    expect(peakReplicas(6)).toBe(8);
    expect(peakReplicas(3, { rollingUpdate: { maxSurge: 0 } })).toBe(3);
    expect(peakReplicas(3, { rollingUpdate: { maxSurge: 2 } })).toBe(5);
    expect(peakReplicas(3, { type: 'Recreate' })).toBe(3);
  });

  it('subtracts what the current pods already hold', () => {
    // 6 replicas + 2 surge of 500m, while 1 pod of 500m already runs: 3.5 CPU more.
    const d = demand({ cpu: 0.5, memory: 256 * MI }, peakReplicas(6), { cpu: 0.5, memory: 256 * MI });
    expect(d.extra.cpu).toBeCloseTo(3.5);
    expect(d.extra.memory).toBe(7 * 256 * MI);
    expect(demand({ cpu: 0.1, memory: 0 }, 1, { cpu: 1, memory: 0 }).extra.cpu).toBe(0);
  });

  it('warns with what is needed and what is free', () => {
    const c = clusterCapacity([node('node-1', '4', '16Gi')], [pod('api', 'node-1', { cpu: '3080m', memory: '6Gi' })]);
    const result = fitDemand(c, demand({ cpu: 0.5, memory: 256 * MI }, peakReplicas(6), { cpu: 0.5, memory: 256 * MI }));
    expect(result.fits).toBe(false);
    expect(result.message).toBe("Won't fit: needs 3.5 CPU more, 920m CPU free.");
    const both = fitDemand(c, demand({ cpu: 1, memory: 8 * GI }, 2));
    expect(both.message).toBe("Won't fit: needs 2 CPU and 16Gi more, 920m CPU and 10Gi free.");
    expect(fitDemand(c, demand({ cpu: 0.1, memory: 128 * MI }, 2)).fits).toBe(true);
    expect(fitDemand(c, demand({ cpu: 0.1, memory: 128 * MI }, 2)).message).toBeNull();
  });

  it('needs room for one pod on a single node', () => {
    const c = clusterCapacity([node('a', '2', '8Gi'), node('b', '2', '8Gi')], [pod('x', 'a', { cpu: '1500m' }), pod('y', 'b', { cpu: '1500m' })]);
    // 1 CPU free in total, but 500m per node: a 1-CPU pod fits nowhere.
    const result = fitDemand(c, demand({ cpu: 1, memory: 0 }, 1));
    expect(result.fits).toBe(false);
    expect(result.message).toContain('no single node has room');
  });

  it('never fails the request when the cluster cannot be read', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect(await checkFit(demand({ cpu: 1, memory: 0 }, 1), async () => { throw new Error('down'); })).toBeNull();
    warn.mockRestore();
  });

  it('reads nodes and running pods from the API', async () => {
    const core: any = {
      listNode: jest.fn(async () => ({ items: [node('node-1', '4', '16Gi')] })),
      listPodForAllNamespaces: jest.fn(async () => ({ items: [pod('api', 'node-1', { cpu: '1' })] })),
    };
    const c = await readClusterCapacity(core);
    expect(c.percent.cpu).toBe(25);
    expect(core.listPodForAllNamespaces).toHaveBeenCalledWith({ fieldSelector: 'status.phase!=Succeeded,status.phase!=Failed' });
  });
});

describe('snapshot cache', () => {
  const api = () => ({
    listNode: jest.fn(async () => ({ items: [node('node-1', '4', '16Gi')] })),
    listPodForAllNamespaces: jest.fn(async () => ({ items: [pod('api', 'node-1', { cpu: '1' })] })),
  });

  it('lists the cluster once per window, shared by concurrent callers', async () => {
    const core: any = api();
    const t0 = 1_000_000;
    const [a, b] = await Promise.all([readClusterCapacity(core, t0), readClusterCapacity(core, t0)]);
    expect(a.percent.cpu).toBe(25);
    expect(b.percent.cpu).toBe(25);
    await readClusterCapacity(core, t0 + CAPACITY_CACHE_MS - 1);
    expect(core.listPodForAllNamespaces).toHaveBeenCalledTimes(1);
    expect(core.listNode).toHaveBeenCalledTimes(1);
    // After the window the cluster is read again.
    await readClusterCapacity(core, t0 + CAPACITY_CACHE_MS);
    expect(core.listPodForAllNamespaces).toHaveBeenCalledTimes(2);
  });

  it('does not keep a failed listing', async () => {
    const core: any = api();
    core.listPodForAllNamespaces.mockRejectedValueOnce(new Error('unavailable'));
    await expect(readClusterCapacity(core, 5_000)).rejects.toThrow('unavailable');
    expect((await readClusterCapacity(core, 5_001)).percent.cpu).toBe(25);
    expect(core.listPodForAllNamespaces).toHaveBeenCalledTimes(2);
  });
});
