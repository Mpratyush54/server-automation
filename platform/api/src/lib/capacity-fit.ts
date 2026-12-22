import { AutoscalingError, AutoscalingSettings, currentScalingUsage, quantity, validateScalingQuota } from './autoscaling';
import { ContainerResources, ResourceSettingsError, validateResourcesFit } from './app-resources';
import { builtInResources, isCairnWorkload, resourceClients, snapshot } from './app-resources-k8s';
import { Amount, ContainerDefaults, Demand, FitResult, addDemand, checkFit, demand, limitRangeDefaults, peakReplicas, podAmount } from './cluster-capacity';

/**
 * "Will it fit?" for the three changes that add pods or make them bigger: a deploy, a CPU/memory
 * change and an autoscaling maximum. Each works out the extra requests at the rollout peak
 * (replicas × requests, plus the rolling-update surge, minus what the current pods already hold)
 * and compares them with the cluster's free allocatable (lib/cluster-capacity.ts).
 *
 * The capacity result is a warning. The namespace ResourceQuota check (lib/app-resources.ts,
 * lib/autoscaling.ts) still blocks on save; here it is reported as `quotaError` so the form can
 * show it before the user saves.
 */

type EnvLike = Parameters<typeof snapshot>[0];
const none = (): Demand => ({ extra: { cpu: 0, memory: 0 }, perPod: { cpu: 0, memory: 0 }, pods: 0 });

/** Requests the workload's running pods hold now. */
export function usageOf(deployment: any, pods: any[]): Amount {
  const usage = currentScalingUsage([deployment], pods);
  return { cpu: usage['requests.cpu'] || 0, memory: usage['requests.memory'] || 0 };
}

const settingsPod = (settings: ContainerResources, containers: number): Amount => ({
  cpu: quantity(settings.requests.cpu) * containers,
  memory: quantity(settings.requests.memory) * containers,
});

/**
 * A CPU/memory change of the Cairn-generated workloads: each restarts with the new requests at
 * its current replica count plus surge. Before the first deploy: one pod at the new size.
 */
export function resourcesDemand(settings: ContainerResources, workloads: any[], pods: any[]): Demand {
  if (!workloads.length) return demand(settingsPod(settings, 1), 1);
  return workloads.reduce((acc: Demand, d: any) => {
    const containers = Math.max(1, (d.spec?.template?.spec?.containers || []).length);
    const replicas = d.spec?.replicas ?? 1;
    return addDemand(acc, demand(settingsPod(settings, containers), peakReplicas(replicas, d.spec?.strategy), usageOf(d, pods)));
  }, none());
}

/** An autoscaling maximum: every workload at `maxReplicas` plus surge, at its current pod size. */
export function scalingDemand(settings: Pick<AutoscalingSettings, 'enabled' | 'maxReplicas'>, workloads: any[], pods: any[], defaults?: ContainerDefaults): Demand {
  if (!settings.enabled) return none();
  return workloads.reduce((acc: Demand, d: any) => addDemand(acc,
    demand(podAmount(d.spec?.template?.spec, 'requests', defaults), peakReplicas(settings.maxReplicas, d.spec?.strategy), usageOf(d, pods))), none());
}

/**
 * A deploy: each Deployment rolls out at its replica count plus surge. Before the first deploy,
 * one pod of `firstPod` (the environment's container resources) as an estimate.
 */
export function deployDemand(workloads: any[], pods: any[], firstPod: Amount, defaults?: ContainerDefaults): Demand {
  if (!workloads.length) return demand(firstPod, 1);
  return workloads.reduce((acc: Demand, d: any) => addDemand(acc,
    demand(podAmount(d.spec?.template?.spec, 'requests', defaults), peakReplicas(d.spec?.replicas ?? 1, d.spec?.strategy), usageOf(d, pods))), none());
}

export interface FitCheck {
  /** The namespace quota refuses this change (saving fails with this message). */
  quotaError: string | null;
  /** Cluster capacity warning; null when the cluster could not be read. */
  capacity: FitResult | null;
}

type Clients = ReturnType<typeof resourceClients>;

export async function resourcesFitCheck(env: EnvLike, settings: ContainerResources | null, c: Clients = resourceClients()): Promise<FitCheck> {
  const target = settings || builtInResources(env);
  const snap = await snapshot(env, c, true);
  const ours = snap.deployments.filter((d) => isCairnWorkload(env, d));
  let quotaError: string | null = null;
  try {
    validateResourcesFit(target, {
      workloads: ours, quotas: snap.quotas, limitRanges: snap.limitRanges,
      currentUsage: currentScalingUsage(ours, snap.pods), maxReplicas: env.autoscaling?.enabled ? env.autoscaling.maxReplicas : null,
    });
  } catch (e) {
    if (!(e instanceof ResourceSettingsError)) throw e;
    quotaError = e.message;
  }
  return { quotaError, capacity: await checkFit(resourcesDemand(target, ours, snap.pods)) };
}

export async function autoscalingFitCheck(env: EnvLike, settings: AutoscalingSettings, c: Clients = resourceClients()): Promise<FitCheck> {
  if (!settings.enabled) return { quotaError: null, capacity: null };
  const snap = await snapshot(env, c, true);
  let quotaError: string | null = null;
  try {
    validateScalingQuota(settings, snap.deployments, snap.quotas, currentScalingUsage(snap.deployments, snap.pods));
  } catch (e) {
    if (!(e instanceof AutoscalingError)) throw e;
    quotaError = e.message;
  }
  if (!snap.deployments.length) return { quotaError, capacity: null };
  return { quotaError, capacity: await checkFit(scalingDemand(settings, snap.deployments, snap.pods, limitRangeDefaults(snap.limitRanges))) };
}

export async function deployFitCheck(env: EnvLike, c: Clients = resourceClients()): Promise<FitResult | null> {
  const snap = await snapshot(env, c, true);
  const effective = env.resources || builtInResources(env);
  return checkFit(deployDemand(snap.deployments, snap.pods, settingsPod(effective, 1), limitRangeDefaults(snap.limitRanges)));
}
