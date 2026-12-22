import * as k8s from '@kubernetes/client-node';
import { loadKubeConfig } from './kube-config';

/**
 * Why a rollout cannot become ready, read from the workload's pods and Deployment conditions.
 *
 * Without this a deploy whose image could not be pulled, whose container was refused (an image
 * that runs as root in a namespace that enforces runAsNonRoot), or whose pods were rejected at
 * admission (PodSecurity, quota) waited the full timeout and failed with "readiness timed out",
 * or (Argo CD path) was even marked Deployed while Progressing. The messages are written for
 * the project owner and name the fix.
 */

/** Waiting reasons that do not resolve without a change (new image, credential, manifest). */
const FATAL_WAITING = new Set([
  'ErrImagePull', 'ImagePullBackOff', 'InvalidImageName', 'ErrImageNeverPull',
  'CreateContainerConfigError', 'CreateContainerError', 'RunContainerError', 'CrashLoopBackOff',
]);

function clip(text: unknown, max = 300): string {
  const value = String(text ?? '').replace(/\s+/g, ' ').trim();
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

/** Problem with one container status, or null while it is starting normally. */
export function containerProblem(status: any, image?: string): string | null {
  const waiting = status?.state?.waiting;
  if (!waiting || !FATAL_WAITING.has(waiting.reason)) return null;
  const name = status.name || 'container';
  const message = clip(waiting.message);
  const ref = image || status.image || '';
  switch (waiting.reason) {
    case 'ErrImagePull':
    case 'ImagePullBackOff':
    case 'ErrImageNeverPull':
      return `Image ${ref} cannot be pulled (${waiting.reason}). Check that the image and tag exist and that the namespace has a pull credential for its registry.${message ? ` Details: ${message}` : ''}`;
    case 'InvalidImageName':
      return `Image reference "${ref}" is not valid (InvalidImageName).`;
    case 'CreateContainerConfigError':
      if (/runAsNonRoot/i.test(message) && /root/i.test(message)) {
        return `Container ${name} runs as root, which this environment does not allow (runAsNonRoot). Add a non-root user to the image, for example "USER node" on Node.js images or "USER 1000", and listen on $PORT (8080).`;
      }
      return `Container ${name} could not be created (CreateContainerConfigError)${message ? `: ${message}` : ''}. A Secret or ConfigMap it references may be missing.`;
    case 'CrashLoopBackOff': {
      const last = status.lastState?.terminated;
      const exit = last ? ` (last exit code ${last.exitCode}${last.reason ? `, ${last.reason}` : ''})` : '';
      return `Container ${name} keeps crashing${exit}. See the application logs.`;
    }
    default:
      return `Container ${name} cannot start (${waiting.reason})${message ? `: ${message}` : ''}.`;
  }
}

/** First fatal problem among the given pods. */
export function podsProblem(pods: any[]): string | null {
  for (const pod of pods || []) {
    const images: Record<string, string> = {};
    for (const c of [...(pod.spec?.initContainers || []), ...(pod.spec?.containers || [])]) images[c.name] = c.image;
    for (const status of [...(pod.status?.initContainerStatuses || []), ...(pod.status?.containerStatuses || [])]) {
      const problem = containerProblem(status, images[status.name]);
      if (problem) return `${problem} (pod ${pod.metadata?.name})`;
    }
  }
  return null;
}

/**
 * A pod the scheduler cannot place (FailedScheduling): no node has the CPU, memory or pod slots
 * its requests need, or another rule (taints, affinity, volumes) keeps it off every node. Not
 * fatal on its own (room can free up), so a rollout is not failed early for it; the message is
 * shown in the pod status and added to a deploy that times out.
 */
export function schedulingProblem(pod: any): string | null {
  if (pod?.spec?.nodeName || pod?.status?.phase !== 'Pending' || pod?.metadata?.deletionTimestamp) return null;
  const cond = (pod.status?.conditions || []).find((c: any) => c.type === 'PodScheduled' && c.status === 'False' && c.reason === 'Unschedulable');
  if (!cond) return null;
  const message = clip(cond.message);
  const short = [/Insufficient cpu/i.test(message) && 'CPU', /Insufficient memory/i.test(message) && 'memory', /Too many pods/i.test(message) && 'pod slots']
    .filter(Boolean) as string[];
  if (short.length) {
    return `Waiting for room on the server: not enough free ${short.join(' and ')} for this pod's requests. Lower the CPU/memory requests or replicas, stop something else, or add a node. Details: ${message}`;
  }
  return `No node can run this pod yet${message ? `: ${message}` : '.'}`;
}

/** First pod waiting for a node, with the reason, or null. */
export function pendingPodsProblem(pods: any[]): string | null {
  for (const pod of pods || []) {
    const problem = schedulingProblem(pod);
    if (problem) return `${problem} (pod ${pod.metadata?.name})`;
  }
  return null;
}

/** Pods that could not even be created (admission: PodSecurity, ResourceQuota, LimitRange). */
export function deploymentProblem(deployment: any): string | null {
  const conditions: any[] = deployment?.status?.conditions || [];
  const failure = conditions.find(c => c.type === 'ReplicaFailure' && c.status === 'True');
  if (failure) {
    const message = clip(failure.message);
    if (/PodSecurity|violates/i.test(message)) {
      return `Deployment ${deployment.metadata?.name}: pods are rejected by the environment's Pod Security policy: ${message}`;
    }
    if (/quota/i.test(message)) {
      return `Deployment ${deployment.metadata?.name}: pods exceed the environment's resource quota: ${message}`;
    }
    return `Deployment ${deployment.metadata?.name}: pods cannot be created: ${message}`;
  }
  const progressing = conditions.find(c => c.type === 'Progressing' && c.status === 'False' && c.reason === 'ProgressDeadlineExceeded');
  if (progressing) return `Deployment ${deployment.metadata?.name} did not become ready before its progress deadline.`;
  return null;
}

function clients() {
  const kc = new k8s.KubeConfig();
  loadKubeConfig(kc);
  return { core: kc.makeApiClient(k8s.CoreV1Api), apps: kc.makeApiClient(k8s.AppsV1Api) };
}

const items = (r: any) => (r?.body || r)?.items || [];

/**
 * Fatal problem of the Deployments in `namespace` (only `name` when given), or null. Read errors
 * (RBAC, API unavailable) return null: diagnosis never fails a rollout by itself. With
 * `pending`, pods waiting for a node (FailedScheduling) are reported too, after fatal problems.
 */
export async function diagnoseWorkloads(namespace: string, name?: string, api = clients(), opts: { pending?: boolean } = {}): Promise<string | null> {
  try {
    const deployments = items(await api.apps.listNamespacedDeployment({ namespace }))
      .filter((d: any) => !name || d.metadata?.name === name);
    for (const deployment of deployments) {
      const problem = deploymentProblem(deployment);
      if (problem) return problem;
    }
    const selectors = deployments
      .map((d: any) => Object.entries(d.spec?.selector?.matchLabels || {}).map(([k, v]) => `${k}=${v}`).join(','))
      .filter(Boolean);
    let waiting: string | null = null;
    for (const labelSelector of selectors.length ? selectors : name ? [] : ['']) {
      const pods = items(await api.core.listNamespacedPod({ namespace, ...(labelSelector ? { labelSelector } : {}) }));
      const problem = podsProblem(pods);
      if (problem) return problem;
      if (opts.pending && !waiting) waiting = pendingPodsProblem(pods);
    }
    return waiting;
  } catch {
    return null;
  }
}
