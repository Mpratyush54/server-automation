/**
 * Host operations started from the portal (#6 backups, #7 upgrade).
 *
 * The API does not reimplement backups or upgrades. It starts a Kubernetes Job that runs the
 * installed `platformctl` on the host, with the same root/hostPID boundary as the nightly
 * `platform-backup-nightly` CronJob that `platformctl backup schedule` installs:
 *
 *   nsenter -t 1 -m -u -i -n --root --wd -- /usr/local/bin/platformctl <args>
 *
 * So the portal and the command line run exactly the same code, take the same host lock and
 * publish the same status. The admission policy `platform-host-operations` (platform-api RBAC)
 * pins the image, the command and an argument allowlist per operation; validateHostOpArgs below
 * mirrors it so a bad request fails with 400 instead of an admission error.
 *
 * Values that must not appear in a Job spec (bucket keys, a restore-test identity) go in the
 * short-lived Secret `platform-host-op-input`, owned by the Job and deleted as soon as the Job's
 * container has started. History is the Jobs themselves (newest HISTORY_KEEP per kind), so it
 * survives an API restart, including the one an upgrade causes.
 *
 * Off by default. The right to create these Jobs and the policy binding exist only after an admin
 * runs `platformctl host-operations enable` on the server; until then every start fails with
 * HostOpDisabledError (403) and the portal shows the server command for each action instead.
 */
import * as k8s from '@kubernetes/client-node';
import { loadKubeConfig } from './kube-config';
import { acquireLock, platformLockKey } from './locks';

export const HOST_OP_NAMESPACE = 'platform';
export const HOST_OP_LABEL = 'platform.io/host-op';
export const HOST_OP_INPUT_SECRET = 'platform-host-op-input';
/**
 * Same image as the backup and auto-upgrade CronJobs; the work happens on the host. Pinned by
 * digest: platformctl's versions.HostToolsImage is the source, and a Go test checks this copy.
 */
export const HOST_OP_IMAGE = 'ubuntu:24.04@sha256:168a88cc61bdd95c8f871e3903d4e0a525e340c2b28a70dadd6d1503ecc7c391';
/** Portal host operations are off until an admin runs this on the server. */
export const HOST_OPS_ENABLE_COMMAND = 'sudo platformctl host-operations enable';
export const PLATFORMCTL = '/usr/local/bin/platformctl';
export const NSENTER = ['nsenter', '-t', '1', '-m', '-u', '-i', '-n', '--root', '--wd', '--'];
const LOW_PRIORITY = ['nice', '-n', '19', 'ionice', '-c', '3'];
/** Finished runs kept per kind (shown as history). */
export const HISTORY_KEEP = 10;

export type HostOpKind = 'backup' | 'restore-test' | 'backup-target' | 'backup-key' | 'backup-schedule' | 'upgrade';
export const HOST_OP_KINDS: HostOpKind[] = ['backup', 'restore-test', 'backup-target', 'backup-key', 'backup-schedule', 'upgrade'];
export type HostOpState = 'pending' | 'running' | 'succeeded' | 'failed';

/** Environment variables a Job may read from the input Secret (also pinned by admission). */
export const HOST_OP_INPUT_ENV = ['BACKUP_S3_ACCESS_KEY', 'BACKUP_S3_SECRET_KEY', 'PLATFORMCTL_AGE_IDENTITY'] as const;
export type HostOpInputEnv = typeof HOST_OP_INPUT_ENV[number];

export interface HostOpRequest {
  kind: HostOpKind;
  args: string[];
  /** Secret values passed to platformctl through the environment (never in the Job spec). */
  input?: Partial<Record<HostOpInputEnv, string>>;
  /** Email or id of the person who started it (shown in history). */
  requestedBy: string;
  /** One short, non-secret line for history, e.g. "Back up now". */
  summary: string;
  /** Run with nice/ionice like the nightly backup. */
  lowPriority?: boolean;
  /** Hard limit for the Job (seconds). */
  deadlineSeconds?: number;
}

export interface HostOpStatus {
  name: string;
  kind: HostOpKind;
  state: HostOpState;
  summary: string;
  requestedBy: string;
  createdAt: string | null;
  finishedAt: string | null;
  /** Why it is stuck or failed, from the Job or pod status (no secrets). */
  reason: string | null;
}

export class HostOpBusyError extends Error {
  readonly status = 409;
  constructor(readonly active: HostOpStatus | null) {
    super(active ? `Another server task is running: ${active.summary}` : 'Another server task is starting');
    this.name = 'HostOpBusyError';
  }
}

export class HostOpInvalidError extends Error {
  readonly status = 400;
}

/** Portal host operations are off (the default): the API has no right to create the Jobs. */
export class HostOpDisabledError extends Error {
  readonly status = 403;
  readonly code = 'host_operations_disabled';
  readonly enableCommand = HOST_OPS_ENABLE_COMMAND;
  constructor() {
    super(`Portal actions on the server are off. Run the command on the server instead, or turn them on with: ${HOST_OPS_ENABLE_COMMAND}`);
    this.name = 'HostOpDisabledError';
  }
}

/** The 403 body for a change while host operations are off. */
export function hostOpsDisabledBody(serverCommand?: string): Record<string, string> {
  const e = new HostOpDisabledError();
  return { error: e.message, code: e.code, enableCommand: e.enableCommand, ...(serverCommand ? { serverCommand } : {}) };
}

// ---- argument allowlist (mirrors the platform-host-operations admission policy) ----

const ARG_RULES: Record<HostOpKind, { head: string[]; arg: RegExp; exact?: string[] }> = {
  backup: { head: ['backup', '--all'], arg: /^$/, exact: ['backup', '--all'] },
  'restore-test': { head: ['backup', 'restore-test'], arg: /^(backup|restore-test|--identity-from-env|--from=[0-9A-Za-z.-]{1,64})$/ },
  'backup-target': { head: ['backup', 'target', 'set'], arg: /^(backup|target|set|--endpoint=https?:\/\/[A-Za-z0-9.:/_-]{1,255}|--bucket=[a-z0-9][a-z0-9.-]{1,62}|--region=[A-Za-z0-9-]{1,32}|--prefix=[A-Za-z0-9._/-]{1,200})$/ },
  'backup-key': { head: ['backup', 'init'], arg: /^(backup|init|--replace|--recipient=age1[0-9a-z]{50,70}|--keep-(daily|weekly|monthly)=[0-9]{1,4})$/ },
  'backup-schedule': { head: ['backup', 'schedule'], arg: /^(backup|schedule|--off|--at=([01][0-9]|2[0-3]):[0-5][0-9]|--keep-(daily|weekly|monthly)=[0-9]{1,4})$/ },
  // Exactly `upgrade --to=vX.Y.Z --yes`: a stable release, nothing else (no --allow-unreleased).
  upgrade: { head: ['upgrade'], arg: /^$/, exact: [] },
};

/** True when `args` would pass the admission policy for `kind`. */
export function validateHostOpArgs(kind: HostOpKind, args: string[]): boolean {
  const rule = ARG_RULES[kind];
  if (!rule || !Array.isArray(args)) return false;
  if (kind === 'upgrade') {
    return args.length === 3 && args[0] === 'upgrade' && /^--to=v[0-9]{1,4}[.][0-9]{1,4}[.][0-9]{1,4}$/.test(args[1]) && args[2] === '--yes';
  }
  if (rule.exact) return args.length === rule.exact.length && args.every((a, i) => a === rule.exact![i]);
  // At least one option after the subcommand (the policy's size() checks).
  if (args.length < rule.head.length + 1) return false;
  if (!rule.head.every((h, i) => args[i] === h)) return false;
  return args.every((a) => typeof a === 'string' && rule.arg.test(a));
}

// ---- Job rendering ----

/** `platform-op-<kind>-<time>-<rand>`: unique, sortable, a valid DNS label. */
export function hostOpJobName(kind: HostOpKind, now = Date.now(), rand = Math.random()): string {
  const suffix = Math.floor(rand * 36 ** 4).toString(36).padStart(4, '0');
  return `platform-op-${kind}-${now.toString(36)}-${suffix}`.slice(0, 63);
}

/** Annotation values are free text; keep them short and on one line. */
const oneLine = (s: string, max = 200) => String(s || '').replace(/[\r\n\t]+/g, ' ').slice(0, max);

export function renderHostOpJob(req: HostOpRequest, name: string): any {
  if (!HOST_OP_KINDS.includes(req.kind)) throw new HostOpInvalidError(`Unknown server task ${req.kind}`);
  if (!validateHostOpArgs(req.kind, req.args)) throw new HostOpInvalidError('These settings are not allowed');
  const env = Object.keys(req.input || {}).map((key) => {
    if (!(HOST_OP_INPUT_ENV as readonly string[]).includes(key)) throw new HostOpInvalidError(`Unknown input ${key}`);
    return { name: key, valueFrom: { secretKeyRef: { name: HOST_OP_INPUT_SECRET, key } } };
  });
  const labels = { [HOST_OP_LABEL]: req.kind, 'app.kubernetes.io/managed-by': 'platform-api' };
  const container: any = {
    name: 'platformctl',
    image: HOST_OP_IMAGE,
    imagePullPolicy: 'IfNotPresent',
    securityContext: { privileged: true, runAsUser: 0 },
    command: [...NSENTER, ...(req.lowPriority ? LOW_PRIORITY : []), PLATFORMCTL],
    args: req.args,
    resources: { requests: { cpu: '50m', memory: '64Mi' }, limits: { cpu: '1', memory: '512Mi' } },
  };
  if (env.length) container.env = env;
  return {
    apiVersion: 'batch/v1',
    kind: 'Job',
    metadata: {
      name,
      namespace: HOST_OP_NAMESPACE,
      labels,
      annotations: { 'platform.io/requested-by': oneLine(req.requestedBy, 120), 'platform.io/summary': oneLine(req.summary) },
    },
    spec: {
      backoffLimit: 0,
      activeDeadlineSeconds: req.deadlineSeconds ?? 4 * 3600,
      template: {
        metadata: { labels },
        spec: {
          hostPID: true,
          nodeSelector: { 'node-role.kubernetes.io/control-plane': 'true' },
          restartPolicy: 'Never',
          automountServiceAccountToken: false,
          containers: [container],
        },
      },
    },
  };
}

// ---- status ----

const iso = (v: any): string | null => {
  if (!v) return null;
  const d = v instanceof Date ? v : new Date(v);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
};

export function hostOpStatus(job: any, pod?: any): HostOpStatus {
  const labels = job?.metadata?.labels || {};
  const ann = job?.metadata?.annotations || {};
  const st = job?.status || {};
  const conditions: any[] = Array.isArray(st.conditions) ? st.conditions : [];
  const failedCond = conditions.find((c) => (c.type === 'Failed' || c.type === 'FailureTarget') && c.status === 'True');
  const doneCond = conditions.find((c) => (c.type === 'Complete' || c.type === 'SuccessCriteriaMet') && c.status === 'True');
  let state: HostOpState = 'pending';
  if ((st.succeeded || 0) > 0 || doneCond) state = 'succeeded';
  else if ((st.failed || 0) > 0 || failedCond) state = 'failed';
  else if ((st.active || 0) > 0) state = 'running';
  let reason: string | null = failedCond ? oneLine(failedCond.message || failedCond.reason || '') || null : null;
  // A pod that cannot start (image not on the node, missing input) explains a stuck "pending".
  const waiting = pod?.status?.containerStatuses?.[0]?.state?.waiting;
  if (waiting && state !== 'succeeded') {
    if (/ImagePull|ErrImage/.test(waiting.reason || '')) {
      reason = `The server cannot pull ${HOST_OP_IMAGE}. Without outbound internet access, import it into the node first.`;
    } else if (waiting.reason && waiting.reason !== 'ContainerCreating') {
      reason = oneLine(`${waiting.reason}: ${waiting.message || ''}`);
    }
    if (state === 'running') state = 'pending';
  } else if (pod?.status?.containerStatuses?.[0]?.state?.running && state === 'pending') {
    state = 'running';
  }
  const kind = (HOST_OP_KINDS as string[]).includes(labels[HOST_OP_LABEL]) ? labels[HOST_OP_LABEL] as HostOpKind : 'backup';
  return {
    name: String(job?.metadata?.name || ''),
    kind,
    state,
    summary: String(ann['platform.io/summary'] || kind),
    requestedBy: String(ann['platform.io/requested-by'] || ''),
    createdAt: iso(job?.metadata?.creationTimestamp),
    finishedAt: state === 'succeeded' || state === 'failed' ? iso(st.completionTime) || iso(failedCond?.lastTransitionTime) || iso(doneCond?.lastTransitionTime) : null,
    reason,
  };
}

/** Keep secrets out of a log shown in the browser. platformctl never prints them; this is a guard. */
export function scrubHostOpLog(log: string, secrets: string[] = []): string {
  let out = String(log || '');
  for (const s of secrets.filter((v) => v && v.length >= 8)) out = out.split(s).join('[redacted]');
  return out.replace(/AGE-SECRET-KEY-1[0-9A-Z]+/g, '[redacted]').slice(-64_000);
}

// ---- Kubernetes access ----

export interface HostOpClients {
  core: Pick<k8s.CoreV1Api, 'createNamespacedSecret' | 'deleteNamespacedSecret' | 'listNamespacedPod' | 'readNamespacedPodLog'>;
  batch: Pick<k8s.BatchV1Api, 'createNamespacedJob' | 'listNamespacedJob' | 'readNamespacedJob' | 'deleteNamespacedJob'>;
  authz?: Pick<k8s.AuthorizationV1Api, 'createSelfSubjectAccessReview'>;
}

let testClients: HostOpClients | null = null;
export function setHostOpClientsForTests(c: HostOpClients | null): void { testClients = c; enabledCache = null; }

function clients(): HostOpClients {
  if (testClients) return testClients;
  const kc = new k8s.KubeConfig();
  loadKubeConfig(kc);
  return { core: kc.makeApiClient(k8s.CoreV1Api), batch: kc.makeApiClient(k8s.BatchV1Api), authz: kc.makeApiClient(k8s.AuthorizationV1Api) };
}

const body = (r: any) => (r && r.body !== undefined ? r.body : r);
const isCode = (e: any, code: number) => (e?.code || e?.statusCode || e?.response?.statusCode) === code;

// ---- on/off ----

/** Seconds a status-page answer is reused; starting a task always asks the cluster. */
const ENABLED_TTL_MS = 15_000;
let enabledCache: { value: boolean; at: number } | null = null;

/**
 * True when the API may create Jobs in the platform namespace, i.e. an admin ran
 * `platformctl host-operations enable`. The cluster's RBAC is the switch, not an API setting,
 * so this asks Kubernetes (SelfSubjectAccessReview, allowed for every service account).
 * Any error reads as off. Pass clients to skip the short cache.
 */
export async function hostOperationsEnabled(c?: HostOpClients, now = Date.now()): Promise<boolean> {
  const cached = !c;
  if (cached && enabledCache && now - enabledCache.at < ENABLED_TTL_MS) return enabledCache.value;
  let value = false;
  try {
    const cl = c || clients();
    if (cl.authz) {
      const r = body(await cl.authz.createSelfSubjectAccessReview({
        body: {
          apiVersion: 'authorization.k8s.io/v1',
          kind: 'SelfSubjectAccessReview',
          spec: { resourceAttributes: { namespace: HOST_OP_NAMESPACE, group: 'batch', resource: 'jobs', verb: 'create' } },
        },
      }));
      value = r?.status?.allowed === true;
    }
  } catch {
    value = false;
  }
  if (cached) enabledCache = { value, at: now };
  return value;
}

async function listJobs(c: HostOpClients): Promise<any[]> {
  const res = body(await c.batch.listNamespacedJob({ namespace: HOST_OP_NAMESPACE, labelSelector: HOST_OP_LABEL }));
  return Array.isArray(res?.items) ? res.items : [];
}

async function podOf(c: HostOpClients, jobName: string): Promise<any | null> {
  const res = body(await c.core.listNamespacedPod({ namespace: HOST_OP_NAMESPACE, labelSelector: `job-name=${jobName}` }));
  const pods: any[] = Array.isArray(res?.items) ? res.items : [];
  pods.sort((a, b) => String(b.metadata?.creationTimestamp || '').localeCompare(String(a.metadata?.creationTimestamp || '')));
  return pods[0] || null;
}

const newestFirst = (a: any, b: any) => String(b.metadata?.creationTimestamp || '').localeCompare(String(a.metadata?.creationTimestamp || '')) || String(b.metadata?.name || '').localeCompare(String(a.metadata?.name || ''));

/** Jobs of the given kinds, newest first. */
export async function listHostOps(kinds: HostOpKind[] = HOST_OP_KINDS, c = clients()): Promise<HostOpStatus[]> {
  const jobs = (await listJobs(c)).filter((j) => kinds.includes(j.metadata?.labels?.[HOST_OP_LABEL]));
  jobs.sort(newestFirst);
  return jobs.map((j) => hostOpStatus(j));
}

/** The running or pending host operation, if any (any kind: they share the host lock). */
export async function activeHostOp(c = clients()): Promise<HostOpStatus | null> {
  const jobs = (await listJobs(c)).sort(newestFirst);
  for (const j of jobs) {
    const s = hostOpStatus(j);
    if (s.state === 'pending' || s.state === 'running') return s;
  }
  return null;
}

async function deleteInput(c: HostOpClients, uid?: string): Promise<void> {
  // With a uid only that Secret goes: a later run may already have stored its own input.
  const opts = uid ? { body: { preconditions: { uid } } } : {};
  try { await c.core.deleteNamespacedSecret({ namespace: HOST_OP_NAMESPACE, name: HOST_OP_INPUT_SECRET, ...opts } as any); }
  catch (e) { if (!isCode(e, 404) && !isCode(e, 409)) throw e; }
}

export interface InputWatchOptions { intervalMs?: number; timeoutMs?: number; sleep?: (ms: number) => Promise<void> }
const unrefSleep = (ms: number) => new Promise<void>((r) => { const t = setTimeout(r, ms); (t as any).unref?.(); });

/**
 * Deletes the input Secret `secretUid` as soon as the Job's container has started (it has read its
 * environment) or the run is over, without waiting for someone to read the run's status. Best
 * effort: readHostOp, the next start and the Job's owner reference remain as fallbacks.
 */
export async function deleteInputOnceStarted(name: string, secretUid: string | undefined, c: HostOpClients, o: InputWatchOptions = {}): Promise<boolean> {
  const interval = o.intervalMs ?? 2000;
  const deadline = Date.now() + (o.timeoutMs ?? 15 * 60_000);
  const sleep = o.sleep ?? unrefSleep;
  while (Date.now() < deadline) {
    try {
      const job = body(await c.batch.readNamespacedJob({ namespace: HOST_OP_NAMESPACE, name }));
      const pod = await podOf(c, name);
      const cs = pod?.status?.containerStatuses?.[0]?.state;
      const state = hostOpStatus(job, pod).state;
      if (cs?.running || cs?.terminated || state === 'succeeded' || state === 'failed') {
        await deleteInput(c, secretUid);
        return true;
      }
    } catch (e) {
      if (isCode(e, 404)) { await deleteInput(c, secretUid).catch(() => undefined); return true; }
    }
    await sleep(interval);
  }
  return false;
}

let inputWatch: ((name: string, secretUid: string | undefined, c: HostOpClients) => void) | null = (name, uid, c) => {
  deleteInputOnceStarted(name, uid, c).catch(() => undefined);
};
/** Tests replace (or turn off with null) the background input watcher. */
export function setInputWatchForTests(fn: typeof inputWatch): void { inputWatch = fn; }

/** Delete finished runs beyond HISTORY_KEEP for `kind`. */
async function prune(c: HostOpClients, jobs: any[], kind: HostOpKind): Promise<void> {
  const finished = jobs.filter((j) => j.metadata?.labels?.[HOST_OP_LABEL] === kind)
    .sort(newestFirst)
    .filter((j) => ['succeeded', 'failed'].includes(hostOpStatus(j).state));
  for (const j of finished.slice(HISTORY_KEEP - 1)) {
    try {
      await c.batch.deleteNamespacedJob({ namespace: HOST_OP_NAMESPACE, name: j.metadata.name, propagationPolicy: 'Background' });
    } catch (e) { if (!isCode(e, 404)) throw e; }
  }
}

/**
 * Start a host operation. Only one runs at a time (409 HostOpBusyError otherwise); platformctl's
 * own host lock also serialises it against the nightly CronJob and anything run over SSH.
 */
export async function startHostOp(req: HostOpRequest, c = clients()): Promise<HostOpStatus> {
  if (!(await hostOperationsEnabled(c))) throw new HostOpDisabledError();
  const name = hostOpJobName(req.kind);
  const job = renderHostOpJob(req, name);
  const lock = await acquireLock(platformLockKey('host-op'), { holder: name, ttlMs: 60_000 });
  if (!lock) throw new HostOpBusyError(null);
  try {
    const jobs = await listJobs(c);
    const active = jobs.map((j) => hostOpStatus(j)).find((s) => s.state === 'pending' || s.state === 'running');
    if (active) throw new HostOpBusyError(active);
    await prune(c, jobs, req.kind);
    await deleteInput(c);
    const created = body(await c.batch.createNamespacedJob({ namespace: HOST_OP_NAMESPACE, body: job }));
    const input = req.input && Object.keys(req.input).length ? req.input : null;
    if (input) {
      // Owned by the Job: if the API never gets to delete it, garbage collection does when the
      // Job is pruned. The pod waits (CreateContainerConfigError) until it exists.
      const uid = created?.metadata?.uid;
      let secret: any;
      try {
        secret = await c.core.createNamespacedSecret({
          namespace: HOST_OP_NAMESPACE,
          body: {
            apiVersion: 'v1', kind: 'Secret', type: 'Opaque',
            metadata: {
              name: HOST_OP_INPUT_SECRET, namespace: HOST_OP_NAMESPACE, labels: { [HOST_OP_LABEL]: req.kind },
              ...(uid ? { ownerReferences: [{ apiVersion: 'batch/v1', kind: 'Job', name, uid, blockOwnerDeletion: false }] } : {}),
            },
            stringData: input as Record<string, string>,
          },
        });
      } catch (e) {
        try { await c.batch.deleteNamespacedJob({ namespace: HOST_OP_NAMESPACE, name, propagationPolicy: 'Background' }); } catch { /* best effort */ }
        throw e;
      }
      // Gone once the container has read it, even if nobody opens the run's status.
      inputWatch?.(name, body(secret)?.metadata?.uid, c);
    }
    return hostOpStatus(created || job);
  } finally {
    await lock.release();
  }
}

export interface HostOpDetail extends HostOpStatus { log: string }

/**
 * One run with its log. Also removes the input Secret once the container has started (it has read
 * its environment) or the run is over.
 */
export async function readHostOp(name: string, c = clients()): Promise<HostOpDetail | null> {
  if (!/^platform-op-[a-z-]+-[0-9a-z]+-[0-9a-z]{4}$/.test(name)) return null;
  let job: any;
  try { job = body(await c.batch.readNamespacedJob({ namespace: HOST_OP_NAMESPACE, name })); }
  catch (e) { if (isCode(e, 404)) return null; throw e; }
  if (!job?.metadata?.labels?.[HOST_OP_LABEL]) return null;
  const pod = await podOf(c, name);
  const status = hostOpStatus(job, pod);
  const cs = pod?.status?.containerStatuses?.[0]?.state;
  if (cs?.running || cs?.terminated || status.state === 'succeeded' || status.state === 'failed') {
    await deleteInput(c).catch(() => undefined);
  }
  let log = '';
  if (pod && (cs?.running || cs?.terminated)) {
    try {
      log = String(body(await c.core.readNamespacedPodLog({ namespace: HOST_OP_NAMESPACE, name: pod.metadata.name, tailLines: 400, limitBytes: 64_000 })) || '');
    } catch { log = ''; }
  }
  return { ...status, log: scrubHostOpLog(log) };
}
