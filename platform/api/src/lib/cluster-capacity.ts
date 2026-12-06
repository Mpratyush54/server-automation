import type * as k8s from '@kubernetes/client-node';
import { quantity } from './autoscaling';
import { formatCpu, formatMemory } from './app-resources';

/**
 * Cluster capacity: how much CPU and memory the nodes can hand out (allocatable), how much the
 * pods have reserved (requests, what the scheduler counts) and promised at most (limits), and the
 * pods that wait because nothing is left.
 *
 * Kubernetes schedules by requests, not by use: a node with idle CPU still refuses a pod whose
 * request does not fit next to the others' requests. This module does the same arithmetic so a
 * deploy, a CPU/memory change or an autoscaling maximum that will not fit is flagged before it
 * leaves pods Pending. Fit results are warnings; only a namespace ResourceQuota blocks a change.
 *
 * Reads only: nodes (list) and pods in all namespaces (list), rights the API already holds for
 * the Infrastructure page. Pure functions below take the listed objects so they are unit tested.
 */

export interface Amount { cpu: number; memory: number }

export interface NodeCapacity {
  name: string;
  ready: boolean;
  /** False when cordoned (spec.unschedulable) or NotReady: new pods do not land here. */
  schedulable: boolean;
  allocatable: Amount;
  requested: Amount;
  limits: Amount;
  pods: number;
  podLimit: number | null;
}

export interface PendingPod {
  namespace: string;
  name: string;
  /** The scheduler's message, e.g. "0/1 nodes are available: 1 Insufficient cpu." */
  message: string;
  /** Resources the scheduler named as short. */
  short: Array<'cpu' | 'memory' | 'pods'>;
  since: string | null;
}

export type CapacityLevel = 'ok' | 'high' | 'full';

export interface ClusterCapacity {
  nodes: NodeCapacity[];
  total: { allocatable: Amount; requested: Amount; limits: Amount; free: Amount };
  /** Requested as a share of allocatable, 0-100+ (whole numbers). */
  percent: { cpu: number; memory: number; cpuLimits: number; memoryLimits: number };
  level: CapacityLevel;
  /** Pods waiting because no node has room (FailedScheduling for resources). */
  pending: PendingPod[];
}

/** Requested share at which the dashboard warns. */
export const HIGH_PERCENT = 75;
export const FULL_PERCENT = 90;

const zero = (): Amount => ({ cpu: 0, memory: 0 });
const q = (v: unknown): number => {
  if (v === undefined || v === null || v === '') return 0;
  try { return quantity(String(v)); } catch { return 0; }
};

/** Default container requests/limits from the namespace's LimitRanges (type Container). */
export interface ContainerDefaults { requests: Partial<Record<'cpu' | 'memory', string>>; limits: Partial<Record<'cpu' | 'memory', string>> }

export function limitRangeDefaults(limitRanges: any[]): ContainerDefaults {
  const out: ContainerDefaults = { requests: {}, limits: {} };
  for (const range of limitRanges || []) {
    for (const item of range?.spec?.limits || []) {
      if (item?.type !== 'Container') continue;
      for (const r of ['cpu', 'memory'] as const) {
        // A LimitRange with only `default` also sets the request to that value.
        const req = item.defaultRequest?.[r] ?? item.default?.[r];
        if (req != null && out.requests[r] == null) out.requests[r] = String(req);
        if (item.default?.[r] != null && out.limits[r] == null) out.limits[r] = String(item.default[r]);
      }
    }
  }
  return out;
}

/**
 * What one pod (or pod template spec) asks for, the way the scheduler counts it: the sum of the
 * app containers or the largest init container, whichever is more, plus the pod overhead.
 */
export function podAmount(spec: any, kind: 'requests' | 'limits', defaults?: ContainerDefaults): Amount {
  const out = zero();
  for (const r of ['cpu', 'memory'] as const) {
    const value = (c: any) => {
      const own = c?.resources?.[kind]?.[r];
      if (own != null) return q(own);
      // Kubernetes sets a missing request to the limit when only the limit is given.
      if (kind === 'requests' && c?.resources?.limits?.[r] != null) return q(c.resources.limits[r]);
      return q(defaults?.[kind]?.[r]);
    };
    let sum = (spec?.containers || []).reduce((n: number, c: any) => n + value(c), 0);
    for (const init of spec?.initContainers || []) sum = Math.max(sum, value(init));
    out[r] = sum + q(spec?.overhead?.[r]);
  }
  return out;
}

export const isActivePod = (pod: any) => !['Succeeded', 'Failed'].includes(pod?.status?.phase) && !!pod?.metadata;

/** The scheduler's reason a pod is not placed, or null when it is scheduled or still deciding. */
export function unschedulableMessage(pod: any): string | null {
  if (pod?.spec?.nodeName || pod?.status?.phase !== 'Pending') return null;
  const cond = (pod.status?.conditions || []).find((c: any) => c.type === 'PodScheduled' && c.status === 'False');
  if (!cond || cond.reason !== 'Unschedulable') return null;
  return String(cond.message || 'No node can run this pod.');
}

/** Resources a FailedScheduling message names as insufficient. */
export function shortResources(message: string): Array<'cpu' | 'memory' | 'pods'> {
  const out = new Set<'cpu' | 'memory' | 'pods'>();
  const text = String(message || '');
  if (/Insufficient cpu/i.test(text)) out.add('cpu');
  if (/Insufficient memory/i.test(text)) out.add('memory');
  if (/Too many pods|Insufficient pods/i.test(text)) out.add('pods');
  return [...out];
}

const percent = (part: number, whole: number) => (whole > 0 ? Math.round((part / whole) * 100) : 0);

export function clusterCapacity(nodes: any[], pods: any[]): ClusterCapacity {
  const list: NodeCapacity[] = (nodes || []).filter((n) => n?.metadata?.name).map((n) => {
    const ready = (n.status?.conditions || []).some((c: any) => c.type === 'Ready' && c.status === 'True');
    return {
      name: n.metadata.name,
      ready,
      schedulable: ready && !n.spec?.unschedulable,
      allocatable: { cpu: q(n.status?.allocatable?.cpu), memory: q(n.status?.allocatable?.memory) },
      requested: zero(),
      limits: zero(),
      pods: 0,
      podLimit: n.status?.allocatable?.pods != null ? Math.floor(q(n.status.allocatable.pods)) : null,
    };
  });
  const pending: PendingPod[] = [];
  for (const pod of pods || []) {
    if (!isActivePod(pod)) continue;
    const node = pod.spec?.nodeName ? list.find((n) => n.name === pod.spec.nodeName) : undefined;
    if (node) {
      const req = podAmount(pod.spec, 'requests');
      const lim = podAmount(pod.spec, 'limits');
      node.requested.cpu += req.cpu; node.requested.memory += req.memory;
      node.limits.cpu += lim.cpu; node.limits.memory += lim.memory;
      node.pods++;
      continue;
    }
    const message = unschedulableMessage(pod);
    const short = message ? shortResources(message) : [];
    if (message && short.length) {
      pending.push({
        namespace: pod.metadata?.namespace || '', name: pod.metadata?.name || '', message: message.slice(0, 500), short,
        since: pod.metadata?.creationTimestamp ? new Date(pod.metadata.creationTimestamp).toISOString() : null,
      });
    }
  }
  const sum = (pick: (n: NodeCapacity) => Amount, only?: (n: NodeCapacity) => boolean) => list.filter(only || (() => true))
    .reduce((acc, n) => ({ cpu: acc.cpu + pick(n).cpu, memory: acc.memory + pick(n).memory }), zero());
  const allocatable = sum((n) => n.allocatable);
  const requested = sum((n) => n.requested);
  const limits = sum((n) => n.limits);
  const free = freeOnNodes(list);
  const pct = {
    cpu: percent(requested.cpu, allocatable.cpu), memory: percent(requested.memory, allocatable.memory),
    cpuLimits: percent(limits.cpu, allocatable.cpu), memoryLimits: percent(limits.memory, allocatable.memory),
  };
  const top = Math.max(pct.cpu, pct.memory);
  const level: CapacityLevel = pending.length || top >= FULL_PERCENT ? 'full' : top >= HIGH_PERCENT ? 'high' : 'ok';
  return { nodes: list, total: { allocatable, requested, limits, free }, percent: pct, level, pending };
}

/** Room left for new pods: unreserved allocatable on nodes that accept pods. */
export function freeOnNodes(nodes: NodeCapacity[]): Amount {
  return nodes.filter((n) => n.schedulable).reduce((acc, n) => ({
    cpu: acc.cpu + Math.max(0, n.allocatable.cpu - n.requested.cpu),
    memory: acc.memory + Math.max(0, n.allocatable.memory - n.requested.memory),
  }), zero());
}

/** Pods one workload runs at its peak: replicas plus the rolling-update surge (none for Recreate). */
export function peakReplicas(replicas: number, strategy?: any): number {
  const n = Math.max(0, Math.floor(replicas));
  if (strategy?.type === 'Recreate') return n;
  const surge = strategy?.rollingUpdate?.maxSurge ?? '25%';
  const extra = String(surge).endsWith('%') ? Math.ceil(n * parseFloat(String(surge)) / 100) : Number(surge) || 0;
  return n + Math.max(0, extra);
}

export interface Demand {
  /** Extra requests on top of what the cluster already counts. */
  extra: Amount;
  /** Requests of one new pod. */
  perPod: Amount;
  /** Pods at the peak (replicas plus surge). */
  pods: number;
}

/**
 * Extra requests a workload change adds at its peak: `pods` new pods of `perPod` each, minus the
 * requests its current pods already hold (they are in the cluster's requested total), never
 * below zero. Conservative: counts every peak pod at the new size.
 */
export function demand(perPod: Amount, pods: number, current: Amount = zero()): Demand {
  return {
    perPod,
    pods,
    extra: { cpu: Math.max(0, perPod.cpu * pods - current.cpu), memory: Math.max(0, perPod.memory * pods - current.memory) },
  };
}

export function addDemand(a: Demand, b: Demand): Demand {
  return {
    extra: { cpu: a.extra.cpu + b.extra.cpu, memory: a.extra.memory + b.extra.memory },
    perPod: { cpu: Math.max(a.perPod.cpu, b.perPod.cpu), memory: Math.max(a.perPod.memory, b.perPod.memory) },
    pods: a.pods + b.pods,
  };
}

export interface FitResult {
  fits: boolean;
  needs: Amount;
  free: Amount;
  pods: number;
  /** "Won't fit: needs 2 CPU more, 1.2 CPU free." or null when it fits. */
  message: string | null;
  /** Plain strings for display: { cpu: '2', memory: '1Gi' }. */
  display: { needs: { cpu: string; memory: string }; free: { cpu: string; memory: string } };
}

/** "3.5 CPU", "920m CPU": cores from one core up, millicores below. */
const cpuText = (cores: number) => (cores >= 1 ? `${Math.round(cores * 100) / 100} CPU` : `${Math.round(cores * 1000)}m CPU`);
const memText = (bytes: number) => formatMemory(Math.ceil(bytes / 1024 ** 2) * 1024 ** 2);

/**
 * Whether `want` fits in the free allocatable. A pod must also fit on one node: when no single
 * schedulable node has room for one new pod, the change does not fit even if the total does.
 */
export function fitDemand(capacity: Pick<ClusterCapacity, 'nodes'>, want: Demand): FitResult {
  const free = freeOnNodes(capacity.nodes);
  const short = { cpu: want.extra.cpu > free.cpu + 1e-9, memory: want.extra.memory > free.memory + 1e-9 };
  const growing = want.extra.cpu > 1e-9 || want.extra.memory > 1e-9;
  const onePod = !growing || capacity.nodes.some((n) => n.schedulable
    && n.allocatable.cpu - n.requested.cpu + 1e-9 >= Math.min(want.perPod.cpu, want.extra.cpu)
    && n.allocatable.memory - n.requested.memory + 1e-9 >= Math.min(want.perPod.memory, want.extra.memory));
  const fits = !short.cpu && !short.memory && onePod;
  const needs: string[] = [];
  const left: string[] = [];
  if (short.cpu || (!onePod && want.extra.cpu > 1e-9)) { needs.push(cpuText(want.extra.cpu)); left.push(cpuText(free.cpu)); }
  if (short.memory || (!onePod && !short.cpu && want.extra.memory > 1e-9)) { needs.push(memText(want.extra.memory)); left.push(memText(free.memory)); }
  let message: string | null = null;
  if (!fits) {
    message = short.cpu || short.memory
      ? `Won't fit: needs ${needs.join(' and ')} more, ${left.join(' and ')} free.`
      : `Won't fit: no single node has room for one more pod (${cpuText(want.perPod.cpu)}, ${memText(want.perPod.memory)}).`;
  }
  return {
    fits, needs: want.extra, free, pods: want.pods, message,
    display: { needs: { cpu: cpuText(want.extra.cpu), memory: memText(want.extra.memory) }, free: { cpu: cpuText(free.cpu), memory: memText(free.memory) } },
  };
}

/** Summary for people who are not administrators: shares and counts, no node or pod names. */
export function capacitySummary(c: ClusterCapacity) {
  return { level: c.level, percent: c.percent, nodes: c.nodes.length, pendingCount: c.pending.length };
}

/** Same numbers as strings, for the detailed view. */
export function capacityDetail(c: ClusterCapacity) {
  const amount = (a: Amount) => ({ cpu: formatCpu(Math.round(a.cpu * 1000) / 1000), memory: memText(a.memory), cpuCores: a.cpu, memoryBytes: a.memory });
  return {
    ...capacitySummary(c),
    total: { allocatable: amount(c.total.allocatable), requested: amount(c.total.requested), limits: amount(c.total.limits), free: amount(c.total.free) },
    nodes: c.nodes.map((n) => ({
      name: n.name, ready: n.ready, schedulable: n.schedulable, pods: n.pods, podLimit: n.podLimit,
      allocatable: amount(n.allocatable), requested: amount(n.requested), limits: amount(n.limits),
      percent: { cpu: percent(n.requested.cpu, n.allocatable.cpu), memory: percent(n.requested.memory, n.allocatable.memory),
        cpuLimits: percent(n.limits.cpu, n.allocatable.cpu), memoryLimits: percent(n.limits.memory, n.allocatable.memory) },
    })),
    pending: c.pending,
  };
}

// ── cluster reads ────────────────────────────────────────────────────────────

const items = (r: any) => (r?.body || r)?.items || [];

/** Loaded on first use: the client library is ESM, and route modules importing this stay light. */
export async function capacityClient(): Promise<Pick<k8s.CoreV1Api, 'listNode' | 'listPodForAllNamespaces'>> {
  const lib = await import('@kubernetes/client-node');
  const { loadKubeConfig } = await import('./kube-config');
  const kc = new lib.KubeConfig();
  loadKubeConfig(kc);
  return kc.makeApiClient(lib.CoreV1Api);
}

/**
 * How long one node/pod listing is reused. Every validate call (typing in the resources form,
 * opening the deploy form) and every dashboard refresh needs it, and listing every pod in the
 * cluster is the expensive part.
 */
export const CAPACITY_CACHE_MS = 15_000;

interface Snapshot { nodes: any[]; pods: any[] }

/**
 * One cached listing per API process, shared by concurrent callers while it loads.
 *
 * Per-process on purpose (like the database-insights cache): it holds derived, read-only cluster
 * data, never auth, session or rate-limit state, so replicas may each keep their own copy and
 * disagree for at most CAPACITY_CACHE_MS. A failed listing is not kept, so the next call retries.
 * One slot, no Map: there is a single cluster.
 */
let cached: { at: number; snapshot: Promise<Snapshot> } | null = null;

export function resetCapacityCacheForTests(): void { cached = null; }

export async function cachedSnapshot(load: () => Promise<Snapshot>, now: number = Date.now(), ttlMs: number = CAPACITY_CACHE_MS): Promise<Snapshot> {
  if (cached && now - cached.at < ttlMs) return cached.snapshot;
  const entry = { at: now, snapshot: load() };
  cached = entry;
  entry.snapshot.catch(() => { if (cached === entry) cached = null; });
  return entry.snapshot;
}

/** Lists nodes and pods (all namespaces), reused for CAPACITY_CACHE_MS, and computes the capacity. Throws when the API is unreachable. */
export async function readClusterCapacity(client?: Pick<k8s.CoreV1Api, 'listNode' | 'listPodForAllNamespaces'>, now: number = Date.now()): Promise<ClusterCapacity> {
  const { nodes, pods } = await cachedSnapshot(async () => {
    const core = client || await capacityClient();
    const [nodeList, podList] = await Promise.all([
      core.listNode().then(items),
      // Running and pending pods only: completed Jobs do not hold requests.
      core.listPodForAllNamespaces({ fieldSelector: 'status.phase!=Succeeded,status.phase!=Failed' }).then(items),
    ]);
    return { nodes: nodeList, pods: podList };
  }, now);
  return clusterCapacity(nodes, pods);
}

/** Fit of `want`, or null when the cluster cannot be read (a fit check never fails a request). */
export async function checkFit(want: Demand, read: () => Promise<ClusterCapacity> = () => readClusterCapacity()): Promise<FitResult | null> {
  try {
    return fitDemand(await read(), want);
  } catch (err: any) {
    console.warn(`[capacity] fit check skipped: ${err?.message || err}`);
    return null;
  }
}
