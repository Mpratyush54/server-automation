import { quantity } from './autoscaling';

/**
 * Container CPU and memory per environment (Configuration > Environments > Container resources).
 *
 * Cairn applies the stored values to the workloads it generates itself: source builds
 * (`source-<environment id>`) and branch previews. Workloads that Argo CD syncs from the
 * project's repository keep the values in their manifests: an override from here would be
 * reverted by Argo CD's self-heal on every sync (or turn the app OutOfSync), and Argo CD only
 * accepts per-Application overrides for Kustomize and Helm sources, not for the plain manifest
 * folders most projects use. Those workloads are shown read-only as "set in your repo".
 */
export interface ContainerResources {
  requests: { cpu: string; memory: string };
  limits: { cpu: string; memory: string };
}

/** Built-in values of source workloads (lib/source-deploy.ts) when nothing is stored. */
export const SOURCE_DEFAULT_RESOURCES: ContainerResources = {
  requests: { cpu: '100m', memory: '128Mi' }, limits: { cpu: '1', memory: '512Mi' },
};

/** Built-in values of preview workloads (lib/k8s.ts deployK8sPreview) when nothing is stored. */
export const PREVIEW_DEFAULT_RESOURCES: ContainerResources = {
  requests: { cpu: '100m', memory: '128Mi' }, limits: { cpu: '500m', memory: '512Mi' },
};

export class ResourceSettingsError extends Error {
  constructor(message: string, public status = 400) { super(message); }
}

const CPU = /^(?:\d+(?:\.\d{1,3})?|\d+m)$/;
const MEMORY = /^\d+(?:Ki|Mi|Gi|Ti|K|M|G|T)?$/;
const MIN_CPU = 0.001;
const MAX_CPU = 64;
const MIN_MEMORY = 4 * 1024 ** 2;
const MAX_MEMORY = 256 * 1024 ** 3;

const LABEL: Record<string, string> = { cpu: 'CPU', memory: 'Memory' };

export function formatCpu(cores: number): string {
  const milli = Math.round(cores * 1000);
  return milli % 1000 === 0 ? String(milli / 1000) : `${milli}m`;
}

export function formatMemory(bytes: number): string {
  for (const [suffix, factor] of [['Gi', 1024 ** 3], ['Mi', 1024 ** 2], ['Ki', 1024]] as const) {
    if (bytes >= factor && Math.abs(bytes / factor - Math.round(bytes / factor)) < 1e-9) return `${Math.round(bytes / factor)}${suffix}`;
  }
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)}Mi`;
  return `${Math.round(bytes)}`;
}

const format = (resource: string, value: number) => (resource === 'cpu' ? formatCpu(value) : formatMemory(value));

/** Normalized settings, or a ResourceSettingsError naming the field to fix. */
export function validateContainerResources(value: any): ContainerResources {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ResourceSettingsError('Send requests and limits for cpu and memory');
  if (Object.keys(value).some(k => !['requests', 'limits'].includes(k))) throw new ResourceSettingsError('Unknown resource setting');
  const out: any = { requests: {}, limits: {} };
  for (const kind of ['requests', 'limits'] as const) {
    const group = value[kind];
    if (!group || typeof group !== 'object' || Array.isArray(group)) throw new ResourceSettingsError(`Set ${kind}.cpu and ${kind}.memory`);
    if (Object.keys(group).some(k => !['cpu', 'memory'].includes(k))) throw new ResourceSettingsError(`Unknown ${kind} setting`);
    for (const resource of ['cpu', 'memory'] as const) {
      const raw = typeof group[resource] === 'number' ? String(group[resource]) : group[resource];
      const name = `${resource === 'cpu' ? 'CPU' : 'Memory'} ${kind === 'requests' ? 'request' : 'limit'}`;
      if (typeof raw !== 'string' || !raw.trim()) throw new ResourceSettingsError(`${name} is required`);
      const text = raw.trim();
      if (!(resource === 'cpu' ? CPU : MEMORY).test(text)) {
        throw new ResourceSettingsError(resource === 'cpu'
          ? `${name} "${text}" is not valid. Use cores (0.5, 2) or millicores (500m).`
          : `${name} "${text}" is not valid. Use Mi or Gi, for example 256Mi or 1Gi.`);
      }
      const amount = quantity(text);
      if (resource === 'cpu' && (amount < MIN_CPU || amount > MAX_CPU)) throw new ResourceSettingsError(`${name} must be between 1m and ${MAX_CPU} cores`);
      if (resource === 'memory' && (amount < MIN_MEMORY || amount > MAX_MEMORY)) throw new ResourceSettingsError(`${name} must be between 4Mi and 256Gi`);
      out[kind][resource] = text;
    }
  }
  for (const resource of ['cpu', 'memory'] as const) {
    if (quantity(out.requests[resource]) > quantity(out.limits[resource]) + 1e-12) {
      throw new ResourceSettingsError(`${LABEL[resource]} request ${out.requests[resource]} is above its limit ${out.limits[resource]}`);
    }
  }
  return out as ContainerResources;
}

/** Same values, as a Kubernetes container `resources` block. */
export function containerResourcesBlock(resources: ContainerResources) {
  return { requests: { ...resources.requests }, limits: { ...resources.limits } };
}

const WORKLOAD_KEYS = [
  { key: 'requests.cpu', kind: 'requests', resource: 'cpu' },
  { key: 'cpu', kind: 'requests', resource: 'cpu' },
  { key: 'requests.memory', kind: 'requests', resource: 'memory' },
  { key: 'memory', kind: 'requests', resource: 'memory' },
  { key: 'limits.cpu', kind: 'limits', resource: 'cpu' },
  { key: 'limits.memory', kind: 'limits', resource: 'memory' },
] as const;

/** Pods one workload can run at once: replicas (or the autoscaling maximum) plus rollout surge. */
export function peakPods(deployment: any, maxReplicas?: number | null): number {
  const replicas = maxReplicas ?? deployment?.spec?.replicas ?? 1;
  const strategy = deployment?.spec?.strategy;
  if (strategy?.type === 'Recreate') return replicas;
  const surge = strategy?.rollingUpdate?.maxSurge ?? '25%';
  return replicas + (String(surge).endsWith('%') ? Math.ceil(replicas * parseFloat(String(surge)) / 100) : Number(surge) || 0);
}

export interface FitInput {
  /** Cairn-generated Deployments the settings will be applied to (may be empty before the first deploy). */
  workloads: any[];
  quotas: any[];
  limitRanges: any[];
  /** Pods currently admitted for those workloads, as counted by the quota. */
  currentUsage: Record<string, number>;
  /** Autoscaling maximum when autoscaling is on for the environment. */
  maxReplicas?: number | null;
}

/**
 * Refuse values the namespace would reject at admission, before anything changes, with a message
 * that names the limit, the numbers and what to change.
 */
export function validateResourcesFit(resources: ContainerResources, input: FitInput): void {
  for (const range of input.limitRanges) {
    const name = range.metadata?.name || 'limits';
    for (const item of range.spec?.limits || []) {
      if (item.type !== 'Container' && item.type !== 'Pod') continue;
      const scope = item.type === 'Container' ? 'per container' : 'per pod';
      for (const resource of ['cpu', 'memory'] as const) {
        const request = quantity(resources.requests[resource]);
        const limit = quantity(resources.limits[resource]);
        const max = item.max?.[resource];
        const min = item.min?.[resource];
        const ratio = item.maxLimitRequestRatio?.[resource];
        if (max != null && limit > quantity(max) + 1e-12) {
          throw new ResourceSettingsError(`${LABEL[resource]} limit ${resources.limits[resource]} is above the maximum of ${max} ${scope} set by LimitRange "${name}". Lower the limit or ask an administrator to raise it.`, 409);
        }
        if (min != null && request < quantity(min) - 1e-12) {
          throw new ResourceSettingsError(`${LABEL[resource]} request ${resources.requests[resource]} is below the minimum of ${min} ${scope} set by LimitRange "${name}".`, 409);
        }
        if (ratio != null && request > 0 && limit / request > Number(ratio) + 1e-9) {
          throw new ResourceSettingsError(`${LABEL[resource]} limit ${resources.limits[resource]} is more than ${ratio} times the request ${resources.requests[resource]}, the most LimitRange "${name}" allows. Raise the request or lower the limit.`, 409);
        }
      }
    }
  }

  // Before the first deploy, reserve one workload with its rollout surge.
  const workloads = input.workloads.length ? input.workloads : [{ spec: { replicas: 1 } }];
  const pods = workloads.reduce((n, d) => n + peakPods(d, input.maxReplicas), 0);
  for (const quota of input.quotas) {
    // Scoped quotas (priority class, terminating pods) do not count these pods the same way.
    if (quota.spec?.scopes?.length || quota.spec?.scopeSelector) continue;
    const name = quota.metadata?.name || 'quota';
    for (const { key, kind, resource } of WORKLOAD_KEYS) {
      const hard = quota.spec?.hard?.[key];
      if (hard == null) continue;
      const perPod = workloads.reduce((max, d) => {
        const containers = d.spec?.template?.spec?.containers || [{}];
        return Math.max(max, containers.length * quantity(resources[kind][resource]));
      }, 0);
      const needed = perPod * pods;
      const other = Math.max(0, quantity(quota.status?.used?.[key] || 0) - (input.currentUsage[key] || 0));
      const room = quantity(hard) - other;
      if (needed > room + 1e-9) {
        const what = `${LABEL[resource]} ${kind === 'requests' ? 'request' : 'limit'}`;
        throw new ResourceSettingsError(`${what} ${resources[kind][resource]} × ${pods} pod${pods === 1 ? '' : 's'} (replicas and rollout surge) needs ${format(resource, needed)}, but ResourceQuota "${name}" leaves ${format(resource, Math.max(0, room))} of ${hard} (${key}) for this app. Lower the value, reduce replicas, or ask an administrator to raise the quota.`, 409);
      }
    }
  }
}
