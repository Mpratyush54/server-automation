import * as k8s from '@kubernetes/client-node';
import { loadKubeConfig } from './kube-config';
import { Environment } from '../entities/Environment';
import { isReservedNamespace } from './namespace-baseline';
import { autoscalingNamespace, currentScalingUsage } from './autoscaling';
import {
  ContainerResources, PREVIEW_DEFAULT_RESOURCES, ResourceSettingsError, SOURCE_DEFAULT_RESOURCES,
  containerResourcesBlock, validateResourcesFit,
} from './app-resources';

const body = (r: any) => r?.body || r;
const missing = (e: any) => (e?.code || e?.statusCode || e?.response?.statusCode) === 404;

export function resourceClients() {
  const kc = new k8s.KubeConfig();
  loadKubeConfig(kc);
  return { core: kc.makeApiClient(k8s.CoreV1Api), apps: kc.makeApiClient(k8s.AppsV1Api) };
}
type Clients = ReturnType<typeof resourceClients>;

type EnvLike = Pick<Environment, 'id' | 'name' | 'namespace' | 'projectId'> & { resources?: ContainerResources | null; autoscaling?: any };

export const builtInResources = (env: { name: string }) => (env.name === 'preview' ? PREVIEW_DEFAULT_RESOURCES : SOURCE_DEFAULT_RESOURCES);

/** Deployments Cairn generates itself: the source workload and branch previews. */
export function isCairnWorkload(env: EnvLike, deployment: any): boolean {
  const labels = deployment?.metadata?.labels || {};
  if (env.name === 'preview') return labels['platform-project-id'] === env.projectId;
  return deployment?.metadata?.name === `source-${env.id}` && labels['platform.io/project'] === env.projectId;
}

export interface Snapshot { namespace: string; exists: boolean; deployments: any[]; quotas: any[]; limitRanges: any[]; pods: any[] }

/** The environment's Deployments, quotas, LimitRanges (and pods) after checking the namespace is its own. */
export async function snapshot(env: EnvLike, c: Clients, withPods: boolean): Promise<Snapshot> {
  const namespace = autoscalingNamespace(env);
  if (isReservedNamespace(namespace)) throw new ResourceSettingsError('This environment still runs in a shared namespace. Redeploy it to move to its own namespace first.', 409);
  let ns: any;
  try { ns = body(await c.core.readNamespace({ name: namespace })); }
  catch (e) {
    if (missing(e)) return { namespace, exists: false, deployments: [], quotas: [], limitRanges: [], pods: [] };
    throw e;
  }
  if (ns.metadata?.labels?.['platform.io/project'] !== env.projectId || ns.metadata?.labels?.['platform.io/env'] !== env.name) {
    throw new ResourceSettingsError('Namespace ownership could not be verified', 409);
  }
  const [deployments, quotas, limitRanges, pods] = await Promise.all([
    c.apps.listNamespacedDeployment({ namespace }).then(r => body(r).items || []),
    c.core.listNamespacedResourceQuota({ namespace }).then(r => body(r).items || []),
    c.core.listNamespacedLimitRange({ namespace }).then(r => body(r).items || []),
    withPods ? c.core.listNamespacedPod({ namespace }).then(r => body(r).items || []) : Promise.resolve([]),
  ]);
  return { namespace, exists: true, deployments, quotas, limitRanges, pods };
}

function describe(env: EnvLike, d: any) {
  const cairn = isCairnWorkload(env, d);
  return {
    name: d.metadata?.name,
    managedBy: cairn ? 'cairn' : 'repo',
    containers: (d.spec?.template?.spec?.containers || []).map((c: any) => ({
      name: c.name,
      requests: { cpu: c.resources?.requests?.cpu ?? null, memory: c.resources?.requests?.memory ?? null },
      limits: { cpu: c.resources?.limits?.cpu ?? null, memory: c.resources?.limits?.memory ?? null },
    })),
  };
}

function limitSummary(snap: Snapshot) {
  const quota = snap.quotas.find(q => !q.spec?.scopes?.length && !q.spec?.scopeSelector);
  const pick = (o: any) => Object.fromEntries(['requests.cpu', 'requests.memory', 'limits.cpu', 'limits.memory', 'pods']
    .filter(k => o?.[k] != null).map(k => [k, String(o[k])]));
  const container = snap.limitRanges.flatMap(r => r.spec?.limits || []).find((i: any) => i.type === 'Container');
  return {
    quota: quota ? { name: quota.metadata?.name, hard: pick(quota.status?.hard || quota.spec?.hard), used: pick(quota.status?.used) } : null,
    limitRange: container ? { max: container.max || null, min: container.min || null, maxLimitRequestRatio: container.maxLimitRequestRatio || null } : null,
  };
}

export async function readEnvironmentResources(env: EnvLike, c: Clients = resourceClients()) {
  const snap = await snapshot(env, c, false);
  return {
    namespace: snap.namespace,
    settings: env.resources || null,
    defaults: builtInResources(env),
    effective: env.resources || builtInResources(env),
    workloads: snap.deployments.map(d => describe(env, d)),
    ...limitSummary(snap),
  };
}

/**
 * Validate `settings` (null: back to the built-in values) against the namespace's LimitRange and
 * ResourceQuota, then roll the Cairn-generated Deployments onto them. Repository workloads are
 * never changed. Returns the number of Deployments updated.
 */
export async function applyEnvironmentResources(env: EnvLike, settings: ContainerResources | null, c: Clients = resourceClients()): Promise<{ updated: number; validated: boolean }> {
  const target = settings || builtInResources(env);
  const snap = await snapshot(env, c, true);
  if (!snap.exists) return { updated: 0, validated: false };
  const ours = snap.deployments.filter(d => isCairnWorkload(env, d));
  const autoscaling = env.autoscaling?.enabled ? env.autoscaling.maxReplicas : null;
  validateResourcesFit(target, {
    workloads: ours, quotas: snap.quotas, limitRanges: snap.limitRanges,
    currentUsage: currentScalingUsage(ours, snap.pods), maxReplicas: autoscaling,
  });
  let updated = 0;
  for (const d of ours) {
    const containers = d.spec?.template?.spec?.containers || [];
    const block = containerResourcesBlock(target);
    if (containers.every((ct: any) => JSON.stringify(ct.resources || {}) === JSON.stringify(block))) continue;
    for (const ct of containers) ct.resources = containerResourcesBlock(target);
    await c.apps.replaceNamespacedDeployment({ namespace: snap.namespace, name: d.metadata.name, body: d });
    updated++;
  }
  return { updated, validated: true };
}
