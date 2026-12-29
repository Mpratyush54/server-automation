import * as k8s from '@kubernetes/client-node';
import type { EnvironmentEventDto, EnvironmentPodsDto, PodSummaryDto } from '../contracts/environments';
import { loadKubeConfig } from './kube-config';
import { isReservedNamespace } from './namespace-baseline';
import { autoscalingNamespace } from './autoscaling';
import { containerProblem, schedulingProblem } from './workload-diagnosis';
import { CAIRN_ENV_SECRET, CairnVariable, findOverrides } from './variable-overrides';

/** Pod-template annotation of Cairn-generated workloads (lib/env-secrets.ts ENV_CHECKSUM_ANNOTATION). */
const ENV_CHECKSUM_ANNOTATION = 'platform.io/cairn-env-sha256';
/** When cairn-env content last changed (lib/env-secrets.ts ENV_UPDATED_ANNOTATION). */
const ENV_UPDATED_ANNOTATION = 'platform.io/cairn-env-updated-at';
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

const selects = (selector: Record<string, string> | undefined, labels: Record<string, string> | undefined) =>
  !!selector && Object.keys(selector).length > 0 && Object.entries(selector).every(([k, v]) => labels?.[k] === v);

/**
 * The cairn-env Secret of the namespace (key names, checksum, last change; never values) and the
 * workloads that load it. `restartNeeded`: a Cairn-generated workload whose pod template has an
 * older checksum (a roll did not happen), or one of your own workloads with a pod started before
 * the last change (Kubernetes reads envFrom only when a container starts).
 */
export function cairnEnvState(secret: any, workloads: Array<{ kind: string; object: any }>, pods: any[], variables?: CairnVariable[]) {
  const exists = !!secret;
  const checksum = String(secret?.metadata?.annotations?.[ENV_CHECKSUM_ANNOTATION] || '');
  const updatedAt = secret?.metadata?.annotations?.[ENV_UPDATED_ANNOTATION] || null;
  const changed = updatedAt ? Date.parse(updatedAt) : NaN;
  const loading = workloads.filter(({ object }) => (object?.spec?.template?.spec?.containers || [])
    .some((ct: any) => (ct.envFrom || []).some((f: any) => f?.secretRef?.name === CAIRN_ENV_SECRET)));
  return {
    exists,
    checksum,
    updatedAt,
    // Key names only: the values are never copied out of the Secret.
    keys: Object.keys(secret?.data || {}).sort(),
    skipped: (variables || []).map(v => v.key).filter(k => !ENV_NAME_RE.test(k)).sort(),
    workloads: loading.map(({ kind, object }) => {
      const annotations = object?.spec?.template?.metadata?.annotations || {};
      const generated = ENV_CHECKSUM_ANNOTATION in annotations;
      let restartNeeded = false;
      if (exists && generated) restartNeeded = annotations[ENV_CHECKSUM_ANNOTATION] !== checksum;
      else if (exists && Number.isFinite(changed)) {
        restartNeeded = pods.some(p => p.status?.phase === 'Running' && !p.metadata?.deletionTimestamp
          && selects(object?.spec?.selector?.matchLabels, p.metadata?.labels)
          && Date.parse(p.status?.startTime || '') < changed);
      }
      return { kind, name: object?.metadata?.name || '', generated, restartNeeded };
    }),
  };
}

/**
 * What runs in one environment, read from Kubernetes for the portal and read-only MCP tools:
 * pods with container states, the namespace's events, container logs (including the previous
 * container after a crash) and which Secrets and ConfigMaps the workloads reference.
 *
 * Secret and ConfigMap values never leave this module: only names and key names are returned,
 * except the override check (lib/variable-overrides.ts), which may return a literal env value or a
 * ConfigMap value for a plain Cairn variable to callers who may read plain values.
 */

const body = (r: any) => r?.body || r;
const status = (e: any) => Number(e?.code ?? e?.statusCode ?? e?.response?.statusCode ?? 0);
const DNS1123 = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?(\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*$/;

export const LOG_LIMIT_BYTES = 512 * 1024;
export const LOG_MAX_TAIL = 5000;
export const EVENT_LIMIT = 200;

export class AppStatusError extends Error {
  constructor(message: string, public status = 400) { super(message); }
}

export function statusClients() {
  const kc = new k8s.KubeConfig();
  loadKubeConfig(kc);
  return { core: kc.makeApiClient(k8s.CoreV1Api), apps: kc.makeApiClient(k8s.AppsV1Api) };
}
type Clients = ReturnType<typeof statusClients>;
export interface EnvRef { id: string; name: string; namespace: string; projectId: string }

/** The environment's namespace when it exists and carries this project's labels, else null. */
export async function environmentNamespace(env: EnvRef, c: Clients): Promise<string | null> {
  const namespace = autoscalingNamespace(env);
  if (isReservedNamespace(namespace)) throw new AppStatusError('This environment still runs in a shared namespace. Redeploy it to move to its own namespace first.', 409);
  let ns: any;
  try { ns = body(await c.core.readNamespace({ name: namespace })); }
  catch (e) { if (status(e) === 404) return null; throw e; }
  if (ns.metadata?.labels?.['platform.io/project'] !== env.projectId || ns.metadata?.labels?.['platform.io/env'] !== env.name) {
    throw new AppStatusError('Namespace ownership could not be verified', 409);
  }
  return namespace;
}

const iso = (t: any) => (t ? new Date(t).toISOString() : null);

function containerState(s: any) {
  const state = s?.state || {};
  const last = s?.lastState?.terminated;
  const base = state.running ? { state: 'running', startedAt: iso(state.running.startedAt) }
    : state.waiting ? { state: 'waiting', reason: state.waiting.reason || null, message: state.waiting.message || null }
      : state.terminated ? { state: 'terminated', reason: state.terminated.reason || null, message: state.terminated.message || null,
        exitCode: state.terminated.exitCode ?? null, startedAt: iso(state.terminated.startedAt), finishedAt: iso(state.terminated.finishedAt) }
        : { state: 'unknown' };
  return {
    ...base,
    lastTermination: last ? { reason: last.reason || null, exitCode: last.exitCode ?? null, finishedAt: iso(last.finishedAt) } : null,
  };
}

/** One pod for the UI: phase, restarts, per-container state and reasons. No env values. */
export function summarizePod(pod: any): PodSummaryDto {
  const specs: Record<string, any> = {};
  for (const c of [...(pod.spec?.initContainers || []), ...(pod.spec?.containers || [])]) specs[c.name] = c;
  const describe = (s: any, init: boolean) => ({
    name: s.name, init, image: specs[s.name]?.image || s.image || null, ready: !!s.ready, restartCount: s.restartCount || 0,
    ...containerState(s), problem: containerProblem(s, specs[s.name]?.image),
  });
  const statuses = new Map((pod.status?.containerStatuses || []).map((s: any) => [s.name, s]));
  const containers = (pod.spec?.containers || []).map((c: any) => describe(statuses.get(c.name) || { name: c.name }, false));
  const initStatuses = new Map((pod.status?.initContainerStatuses || []).map((s: any) => [s.name, s]));
  const initContainers = (pod.spec?.initContainers || []).map((c: any) => describe(initStatuses.get(c.name) || { name: c.name }, true));
  const owner = (pod.metadata?.ownerReferences || [])[0];
  const unscheduled = (pod.status?.conditions || []).find((c: any) => c.type === 'PodScheduled' && c.status === 'False');
  return {
    name: pod.metadata?.name,
    phase: pod.status?.phase || 'Unknown',
    reason: pod.status?.reason || unscheduled?.reason || null,
    message: pod.status?.message || unscheduled?.message || null,
    /** Plain explanation when the pod waits for a node (FailedScheduling), e.g. not enough CPU. */
    problem: schedulingProblem(pod),
    ready: containers.length > 0 && containers.every((c: any) => c.ready),
    restarts: [...containers, ...initContainers].reduce((n: number, c: any) => n + c.restartCount, 0),
    node: pod.spec?.nodeName || null,
    owner: owner ? { kind: owner.kind, name: owner.name } : null,
    createdAt: iso(pod.metadata?.creationTimestamp),
    startedAt: iso(pod.status?.startTime),
    deleting: !!pod.metadata?.deletionTimestamp,
    containers,
    initContainers,
  };
}

export function summarizeEvent(e: any): EnvironmentEventDto {
  return {
    type: e.type || 'Normal',
    reason: e.reason || null,
    message: e.message || e.note || null,
    object: { kind: e.involvedObject?.kind || e.regarding?.kind || null, name: e.involvedObject?.name || e.regarding?.name || null },
    count: e.count ?? e.series?.count ?? 1,
    firstSeen: iso(e.firstTimestamp || e.eventTime || e.metadata?.creationTimestamp),
    lastSeen: iso(e.lastTimestamp || e.series?.lastObservedTime || e.eventTime || e.metadata?.creationTimestamp),
  };
}

export async function listEnvironmentPods(env: EnvRef, c: Clients = statusClients()): Promise<EnvironmentPodsDto> {
  const namespace = await environmentNamespace(env, c);
  if (!namespace) return { namespace: autoscalingNamespace(env), deployed: false, pods: [] };
  const pods = body(await c.core.listNamespacedPod({ namespace })).items || [];
  return { namespace, deployed: true, pods: pods.map(summarizePod).sort((a: any, b: any) => String(a.name).localeCompare(String(b.name))) };
}

/** Events of the environment's namespace, newest first, optionally only those about one object. */
export async function listEnvironmentEvents(env: EnvRef, filter: { object?: string; type?: string } = {}, c: Clients = statusClients()) {
  if (filter.object && (filter.object.length > 253 || !DNS1123.test(filter.object))) throw new AppStatusError('object must be a Kubernetes object name');
  if (filter.type && !['Normal', 'Warning'].includes(filter.type)) throw new AppStatusError('type must be Normal or Warning');
  const namespace = await environmentNamespace(env, c);
  if (!namespace) return { namespace: autoscalingNamespace(env), deployed: false, events: [] };
  const items = body(await c.core.listNamespacedEvent({ namespace })).items || [];
  const events = items.map(summarizeEvent)
    .filter((e: any) => (!filter.object || e.object.name === filter.object || String(e.object.name || '').startsWith(`${filter.object}-`)) && (!filter.type || e.type === filter.type))
    .sort((a: any, b: any) => String(b.lastSeen || '').localeCompare(String(a.lastSeen || '')));
  return { namespace, deployed: true, events: events.slice(0, EVENT_LIMIT), truncated: events.length > EVENT_LIMIT };
}

/** Logs of one container; `previous` reads the container that ran before the last restart. */
export async function readContainerLogs(env: EnvRef, podName: string, opts: { container?: string; previous?: boolean; tailLines?: number } = {}, c: Clients = statusClients()) {
  if (!podName || podName.length > 253 || !DNS1123.test(podName)) throw new AppStatusError('Pod name is not valid');
  const tailLines = opts.tailLines == null ? 500 : Math.trunc(opts.tailLines);
  if (!Number.isFinite(tailLines) || tailLines < 1 || tailLines > LOG_MAX_TAIL) throw new AppStatusError(`tailLines must be between 1 and ${LOG_MAX_TAIL}`);
  const namespace = await environmentNamespace(env, c);
  if (!namespace) throw new AppStatusError('This environment is not deployed yet', 404);
  // Only pods of this environment's namespace: the name comes from the request.
  const pod = (body(await c.core.listNamespacedPod({ namespace, fieldSelector: `metadata.name=${podName}` })).items || [])[0];
  if (!pod) throw new AppStatusError('Pod not found in this environment', 404);
  const names = [...(pod.spec?.initContainers || []), ...(pod.spec?.containers || [])].map((ct: any) => ct.name);
  const container = opts.container || pod.spec?.containers?.[0]?.name;
  if (!container || !names.includes(container)) throw new AppStatusError(`Container not found. This pod has: ${names.join(', ')}`, 404);
  try {
    const text = String(await c.core.readNamespacedPodLog({ name: podName, namespace, container, previous: !!opts.previous, tailLines, limitBytes: LOG_LIMIT_BYTES }) ?? '');
    return { namespace, pod: podName, container, previous: !!opts.previous, containers: names, logs: text, truncated: Buffer.byteLength(text) >= LOG_LIMIT_BYTES };
  } catch (e: any) {
    if (opts.previous && status(e) === 400) throw new AppStatusError('No previous container: this container has not restarted.', 404);
    if (status(e) === 400) throw new AppStatusError('Logs are not available yet: the container has not started.', 409);
    throw e;
  }
}

export type RefKind = 'Secret' | 'ConfigMap';
interface RefUse { kind: RefKind; name: string; via: 'envFrom' | 'env' | 'volume'; optional: boolean; keys: string[] }

/** Secret and ConfigMap references of a pod template, with the keys each `env` entry needs. */
export function templateRefs(spec: any): { containers: Array<{ name: string; variables: Array<{ name: string; source: string; ref?: string; key?: string }>; refs: RefUse[] }>; volumes: RefUse[] } {
  const volumes: RefUse[] = [];
  for (const v of spec?.volumes || []) {
    if (v.secret?.secretName) volumes.push({ kind: 'Secret', name: v.secret.secretName, via: 'volume', optional: !!v.secret.optional, keys: (v.secret.items || []).map((i: any) => i.key) });
    if (v.configMap?.name) volumes.push({ kind: 'ConfigMap', name: v.configMap.name, via: 'volume', optional: !!v.configMap.optional, keys: (v.configMap.items || []).map((i: any) => i.key) });
    for (const s of v.projected?.sources || []) {
      if (s.secret?.name) volumes.push({ kind: 'Secret', name: s.secret.name, via: 'volume', optional: !!s.secret.optional, keys: (s.secret.items || []).map((i: any) => i.key) });
      if (s.configMap?.name) volumes.push({ kind: 'ConfigMap', name: s.configMap.name, via: 'volume', optional: !!s.configMap.optional, keys: (s.configMap.items || []).map((i: any) => i.key) });
    }
  }
  const containers = [...(spec?.initContainers || []), ...(spec?.containers || [])].map((ct: any) => {
    const refs: RefUse[] = [];
    for (const f of ct.envFrom || []) {
      if (f.secretRef?.name) refs.push({ kind: 'Secret', name: f.secretRef.name, via: 'envFrom', optional: !!f.secretRef.optional, keys: [] });
      if (f.configMapRef?.name) refs.push({ kind: 'ConfigMap', name: f.configMapRef.name, via: 'envFrom', optional: !!f.configMapRef.optional, keys: [] });
    }
    // Names and sources only: literal values are never returned.
    const variables = (ct.env || []).map((e: any) => {
      const s = e.valueFrom?.secretKeyRef; const m = e.valueFrom?.configMapKeyRef;
      if (s?.name) { refs.push({ kind: 'Secret', name: s.name, via: 'env', optional: !!s.optional, keys: [s.key] }); return { name: e.name, source: 'secret', ref: s.name, key: s.key }; }
      if (m?.name) { refs.push({ kind: 'ConfigMap', name: m.name, via: 'env', optional: !!m.optional, keys: [m.key] }); return { name: e.name, source: 'configMap', ref: m.name, key: m.key }; }
      if (e.valueFrom?.fieldRef) return { name: e.name, source: 'field' };
      if (e.valueFrom?.resourceFieldRef) return { name: e.name, source: 'resource' };
      return { name: e.name, source: 'value' };
    });
    return { name: ct.name, variables, refs };
  });
  return { containers, volumes };
}

/** Secrets Cairn writes itself and may read by name (lib/env-secrets.ts, RBAC resourceNames). */
export const READABLE_SECRETS = new Set(['cairn-sdk', 'cairn-registry', 'cairn-env']);

/**
 * `read`: Cairn read the object and lists its key names (ConfigMaps, and the Secrets Cairn writes).
 * `pods`: Cairn does not read your own Secrets. Their state comes from what the kubelet reported:
 * missing when a pod could not start for that reason, present when a running pod uses it.
 */
type Lookup = { exists: boolean | null; keys: string[]; source: 'read' | 'pods'; missingKeys?: string[]; error?: string; data?: Record<string, string> };

async function readObject(c: Clients, namespace: string, kind: RefKind, name: string): Promise<Lookup> {
  try {
    const obj = body(kind === 'Secret' ? await c.core.readNamespacedSecret({ namespace, name }) : await c.core.readNamespacedConfigMap({ namespace, name }));
    // Key names only; the values are dropped here and never copied.
    const keys = [...new Set([...Object.keys(obj?.data || {}), ...Object.keys(obj?.binaryData || {}), ...Object.keys(obj?.stringData || {})])].sort();
    // ConfigMap data stays internal for the override check; it is not part of any response.
    return kind === 'ConfigMap' ? { exists: true, keys, source: 'read', data: { ...(obj?.data || {}) } } : { exists: true, keys, source: 'read' };
  } catch (e) {
    if (status(e) === 404) return { exists: false, keys: [], source: 'read' };
    if (status(e) === 403) return { exists: null, keys: [], source: 'read', error: `Cairn is not allowed to check this ${kind}` };
    return { exists: null, keys: [], source: 'read', error: `Could not check this ${kind}` };
  }
}

const MISSING_SECRET = /secret "([^"]+)" not found/gi;
const MISSING_SECRET_KEY = /couldn't find key (\S+) in Secret [^/\s]+\/([^\s"]+)/gi;

/** Missing Secrets and keys the kubelet reported in container states and events. */
export function secretEvidence(pods: any[], events: any[]) {
  const missing = new Set<string>();
  const missingKeys = new Map<string, Set<string>>();
  const texts = [
    ...pods.flatMap(p => [...(p.status?.containerStatuses || []), ...(p.status?.initContainerStatuses || [])].map((s: any) => s.state?.waiting?.message || '')),
    ...events.filter(e => e.type === 'Warning').map(e => e.message || e.note || ''),
  ];
  for (const text of texts) {
    for (const m of String(text).matchAll(MISSING_SECRET)) missing.add(m[1]);
    for (const m of String(text).matchAll(MISSING_SECRET_KEY)) {
      if (!missingKeys.has(m[2])) missingKeys.set(m[2], new Set());
      missingKeys.get(m[2])!.add(m[1]);
    }
  }
  // Secrets a running pod uses without `optional`: the kubelet resolved them when it started.
  const inUse = new Set<string>();
  for (const pod of pods) {
    if (pod.status?.phase !== 'Running') continue;
    const started = new Set((pod.status?.containerStatuses || []).filter((s: any) => s.state?.running || s.lastState?.terminated || s.state?.terminated).map((s: any) => s.name));
    const refs = templateRefs(pod.spec);
    for (const v of refs.volumes) if (v.kind === 'Secret' && !v.optional) inUse.add(v.name);
    for (const ct of refs.containers) if (started.has(ct.name)) for (const r of ct.refs) if (r.kind === 'Secret' && !r.optional) inUse.add(r.name);
  }
  return { missing, missingKeys, inUse };
}

export interface VariableStatusOptions {
  /** Cairn variables of this environment (global + its own); adds `overrides` to the result. */
  variables?: CairnVariable[];
  /** The caller may read plain variable values: literal env and ConfigMap values may be returned. */
  revealValues?: boolean;
}

/**
 * For each Deployment and StatefulSet: the variables (names only) and every Secret or ConfigMap it
 * references, whether it exists, its key names where Cairn may read them, and missing keys. With
 * `variables`, also which Cairn variables the containers set themselves (`overrides`).
 */
export async function environmentVariableStatus(env: EnvRef, c: Clients = statusClients(), opts: VariableStatusOptions = {}) {
  const namespace = await environmentNamespace(env, c);
  if (!namespace) return { namespace: autoscalingNamespace(env), deployed: false, workloads: [], objects: [], ...(opts.variables ? { overrides: [] } : {}) };
  const [deployments, statefulSets, pods, events] = await Promise.all([
    c.apps.listNamespacedDeployment({ namespace }).then(r => body(r).items || []),
    c.apps.listNamespacedStatefulSet({ namespace }).then(r => body(r).items || []).catch(() => []),
    c.core.listNamespacedPod({ namespace }).then(r => body(r).items || []),
    c.core.listNamespacedEvent({ namespace }).then(r => body(r).items || []).catch(() => []),
  ]);
  const evidence = secretEvidence(pods, events);
  const fromPods = (name: string): Lookup => {
    const keys = [...(evidence.missingKeys.get(name) || [])];
    if (evidence.missing.has(name)) return { exists: false, keys: [], source: 'pods' };
    if (evidence.inUse.has(name) || keys.length) return { exists: true, keys: [], source: 'pods', missingKeys: keys };
    return { exists: null, keys: [], source: 'pods' };
  };
  const cache = new Map<string, Promise<Lookup>>();
  const get = (kind: RefKind, name: string) => {
    const k = `${kind}/${name}`;
    if (!cache.has(k)) cache.set(k, kind === 'Secret' && !READABLE_SECRETS.has(name) ? Promise.resolve(fromPods(name)) : readObject(c, namespace, kind, name));
    return cache.get(k)!;
  };
  const decorate = async (r: RefUse) => {
    const found = await get(r.kind, r.name);
    const missingKeys = found.source === 'read'
      ? (found.exists ? r.keys.filter(k => !found.keys.includes(k)) : [])
      : r.keys.filter(k => (found.missingKeys || []).includes(k));
    const problem = found.exists === false ? (r.optional ? null : `${r.kind} ${r.name} does not exist`)
      : missingKeys.length && !r.optional ? `${r.kind} ${r.name} has no key ${missingKeys.join(', ')}` : null;
    return { kind: r.kind, name: r.name, via: r.via, optional: r.optional, exists: found.exists, source: found.source, keys: found.keys, missingKeys, problem, ...(found.error ? { error: found.error } : {}) };
  };
  const workloads = [];
  for (const [kind, list] of [['Deployment', deployments], ['StatefulSet', statefulSets]] as const) {
    for (const w of list as any[]) {
      const refs = templateRefs(w.spec?.template?.spec);
      workloads.push({
        kind, name: w.metadata?.name,
        containers: await Promise.all(refs.containers.map(async ct => ({ name: ct.name, variables: ct.variables, refs: await Promise.all(ct.refs.map(decorate)) }))),
        volumes: await Promise.all(refs.volumes.map(decorate)),
      });
    }
  }
  const objects = await Promise.all([...cache.keys()].sort().map(async k => {
    const [kind, name] = k.split('/');
    const found = await cache.get(k)!;
    return { kind, name, exists: found.exists, source: found.source, keys: found.keys, ...(found.error ? { error: found.error } : {}) };
  }));
  let overrides;
  if (opts.variables) {
    const resolved = new Map<string, Lookup>();
    for (const [k, p] of cache) resolved.set(k, await p);
    overrides = findOverrides(opts.variables,
      [...deployments.map((o: any) => ({ kind: 'Deployment', object: o })), ...statefulSets.map((o: any) => ({ kind: 'StatefulSet', object: o }))],
      {
        // A missing object sets nothing; one Cairn could not read might set anything (null).
        configMap: name => { const f = resolved.get(`ConfigMap/${name}`); return f?.exists === false ? {} : f?.exists && f.data ? f.data : null; },
        secretKeys: name => { const f = resolved.get(`Secret/${name}`); return f?.exists === false ? [] : f?.source === 'read' && f.exists ? f.keys : null; },
      },
      { revealValues: !!opts.revealValues });
  }
  let envSecret: any = null;
  try { envSecret = body(await c.core.readNamespacedSecret({ namespace, name: CAIRN_ENV_SECRET })); }
  catch { envSecret = null; }
  const cairnEnv = cairnEnvState(envSecret,
    [...deployments.map((o: any) => ({ kind: 'Deployment', object: o })), ...statefulSets.map((o: any) => ({ kind: 'StatefulSet', object: o }))],
    pods, opts.variables);
  envSecret = null; // drop the values
  return { namespace, deployed: true, workloads, objects, cairnEnv, ...(overrides ? { overrides } : {}) };
}
