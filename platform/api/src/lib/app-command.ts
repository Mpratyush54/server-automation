/**
 * One-off commands in an app's container ("Run command", e.g. `npm run seed`).
 *
 * Each run is a Kubernetes Job built from the app's current Deployment: the same image, env,
 * envFrom (including cairn-sdk), pull secrets, pod and container securityContext, resources and
 * Secret/ConfigMap volumes. A Job rather than `exec` into a live pod because:
 *  - it does not touch the pods serving traffic (a seed that eats memory cannot OOM-kill them);
 *  - it needs no `pods/exec` right, which would allow running anything in any pod of the
 *    namespace; Job creation is confined to this shape by an admission policy;
 *  - it survives the API restarting mid-run: the Job keeps running and the result is read back;
 *  - Kubernetes enforces the timeout (activeDeadlineSeconds) and cleans up (ttlSecondsAfterFinished).
 *
 * The command is an argv array (`command:` of the container, no shell) unless the person picks
 * "Run in shell", which runs `/bin/sh -c <script>`.
 */
import { randomBytes } from 'crypto';

export const MAX_ARGS = 64;
export const MAX_ARG_LENGTH = 4096;
export const MAX_COMMAND_BYTES = 16 * 1024;
export const DEFAULT_TIMEOUT_SECONDS = 600;
export const MAX_TIMEOUT_SECONDS = 3600;
export const OUTPUT_CAP_BYTES = 256 * 1024;
export const MAX_ACTIVE_RUNS = 3;
export const JOB_TTL_SECONDS = 24 * 3600;
export const RUN_LABEL = 'cairn.dev/command-run';
export const RUN_CONTAINER = 'run';

export class CommandRunError extends Error {
  constructor(message: string, public status = 400) { super(message); }
}

export interface CommandInput {
  workload: string;
  container: string;
  argv: string[];
  shell: boolean;
  timeoutSeconds: number;
}

const DNS1123 = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?(\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*$/;
const CONTROL = /[\u0000]/;

/**
 * Validate the request body. `argv` is an array of strings and runs without a shell. `shell: true`
 * takes one `script` string and runs it with /bin/sh -c.
 */
export function parseCommandInput(body: any): CommandInput {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new CommandRunError('Send workload, container and argv');
  const allowed = ['workload', 'container', 'argv', 'shell', 'script', 'timeoutSeconds'];
  if (Object.keys(body).some(k => !allowed.includes(k))) throw new CommandRunError('Unknown field');
  const workload = String(body.workload ?? '');
  if (!workload || workload.length > 253 || !DNS1123.test(workload)) throw new CommandRunError('Choose a workload');
  const container = String(body.container ?? '');
  if (!container || container.length > 63 || !DNS1123.test(container)) throw new CommandRunError('Choose a container');
  const shell = body.shell === true;
  if (body.shell !== undefined && typeof body.shell !== 'boolean') throw new CommandRunError('shell must be true or false');
  let argv: string[];
  if (shell) {
    if (body.argv !== undefined) throw new CommandRunError('Send script, not argv, when running in a shell');
    if (typeof body.script !== 'string' || !body.script.trim()) throw new CommandRunError('Enter the shell command');
    argv = ['/bin/sh', '-c', body.script];
  } else {
    if (body.script !== undefined) throw new CommandRunError('script needs "Run in shell"; send argv otherwise');
    if (!Array.isArray(body.argv) || !body.argv.length) throw new CommandRunError('argv must be a non-empty array of strings, e.g. ["npm", "run", "seed"]');
    if (body.argv.length > MAX_ARGS) throw new CommandRunError(`At most ${MAX_ARGS} arguments`);
    if (body.argv.some((a: unknown) => typeof a !== 'string')) throw new CommandRunError('Every argument must be a string');
    if (!body.argv[0]) throw new CommandRunError('The first argument is the program to run');
    argv = body.argv;
  }
  if (argv.some(a => a.length > MAX_ARG_LENGTH)) throw new CommandRunError(`Each argument can be at most ${MAX_ARG_LENGTH} characters`);
  if (argv.some(a => CONTROL.test(a))) throw new CommandRunError('Arguments cannot contain NUL characters');
  if (Buffer.byteLength(argv.join('\n')) > MAX_COMMAND_BYTES) throw new CommandRunError('The command is too long (16 KiB at most)');
  const timeoutSeconds = body.timeoutSeconds === undefined ? DEFAULT_TIMEOUT_SECONDS : body.timeoutSeconds;
  if (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 10 || timeoutSeconds > MAX_TIMEOUT_SECONDS) {
    throw new CommandRunError(`timeoutSeconds must be a whole number between 10 and ${MAX_TIMEOUT_SECONDS}`);
  }
  return { workload, container, argv, shell, timeoutSeconds };
}

/**
 * Split a command line typed in the portal into argv without a shell: whitespace separates
 * arguments, single and double quotes group, backslash escapes the next character. No variable
 * expansion, globbing, pipes or redirection.
 */
export function splitCommandLine(line: string): string[] {
  const out: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  let started = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (ch === quote) quote = null;
      else if (ch === '\\' && quote === '"' && i + 1 < line.length) current += line[++i];
      else current += ch;
    } else if (ch === '"' || ch === "'") { quote = ch; started = true; }
    else if (ch === '\\' && i + 1 < line.length) { current += line[++i]; started = true; }
    else if (/\s/.test(ch)) { if (started) { out.push(current); current = ''; started = false; } }
    else { current += ch; started = true; }
  }
  if (quote) throw new CommandRunError('Unclosed quote in the command');
  if (started) out.push(current);
  return out;
}

export const jobNameFor = (runId: string) => `cairn-run-${runId.replace(/-/g, '').slice(0, 12)}-${randomBytes(2).toString('hex')}`;

const SAFE_VOLUME_KEYS = ['secret', 'configMap', 'emptyDir', 'downwardAPI'];

/** Volumes a one-off run may reuse: Secrets, ConfigMaps and scratch space; no PVCs or host paths. */
function reusableVolumes(volumes: any[]): any[] {
  return (volumes || []).filter(v => {
    const keys = Object.keys(v).filter(k => k !== 'name');
    if (keys.length !== 1) return false;
    if (SAFE_VOLUME_KEYS.includes(keys[0])) return true;
    // Projected Secret/ConfigMap/downward API sources only (no ServiceAccount token).
    return keys[0] === 'projected' && (v.projected?.sources || []).every((s: any) => s.secret || s.configMap || s.downwardAPI);
  });
}

export interface JobSpecInput {
  runId: string;
  jobName: string;
  namespace: string;
  projectId: string;
  deployment: any;
  input: CommandInput;
}

/** Job manifest for one run, copied from the Deployment's pod template. Throws if the container is unknown. */
export function renderCommandJob({ runId, jobName, namespace, projectId, deployment, input }: JobSpecInput) {
  const pod = deployment?.spec?.template?.spec || {};
  const source = (pod.containers || []).find((c: any) => c.name === input.container);
  if (!source) throw new CommandRunError(`Container ${input.container} not found in ${input.workload}`, 404);
  const volumes = reusableVolumes(pod.volumes);
  const names = new Set(volumes.map((v: any) => v.name));
  const labels = { [RUN_LABEL]: runId, 'platform.io/project': projectId, 'app.kubernetes.io/managed-by': 'cairn' };
  return {
    apiVersion: 'batch/v1',
    kind: 'Job',
    metadata: { name: jobName, namespace, labels, annotations: { 'cairn.dev/workload': input.workload } },
    spec: {
      backoffLimit: 0,
      activeDeadlineSeconds: input.timeoutSeconds,
      ttlSecondsAfterFinished: JOB_TTL_SECONDS,
      template: {
        // Not the app's labels: the run must not receive Service traffic or match its Deployment.
        metadata: { labels: { [RUN_LABEL]: runId, 'platform.io/project': projectId } },
        spec: {
          restartPolicy: 'Never',
          automountServiceAccountToken: false,
          ...(pod.serviceAccountName ? { serviceAccountName: pod.serviceAccountName } : {}),
          ...(pod.imagePullSecrets ? { imagePullSecrets: pod.imagePullSecrets } : {}),
          ...(pod.securityContext ? { securityContext: pod.securityContext } : {}),
          ...(pod.nodeSelector ? { nodeSelector: pod.nodeSelector } : {}),
          ...(pod.tolerations ? { tolerations: pod.tolerations } : {}),
          ...(pod.enableServiceLinks !== undefined ? { enableServiceLinks: pod.enableServiceLinks } : {}),
          ...(volumes.length ? { volumes } : {}),
          containers: [{
            name: RUN_CONTAINER,
            image: source.image,
            ...(source.imagePullPolicy ? { imagePullPolicy: source.imagePullPolicy } : {}),
            command: input.argv,
            ...(source.workingDir ? { workingDir: source.workingDir } : {}),
            ...(source.env ? { env: source.env } : {}),
            ...(source.envFrom ? { envFrom: source.envFrom } : {}),
            ...(source.resources ? { resources: source.resources } : {}),
            ...(source.securityContext ? { securityContext: source.securityContext } : {}),
            ...(source.volumeMounts ? { volumeMounts: source.volumeMounts.filter((m: any) => names.has(m.name)) } : {}),
          }],
        },
      },
    },
  };
}

export type RunStatus = 'pending' | 'running' | 'succeeded' | 'failed' | 'timed_out' | 'cancelled' | 'error';
export const ACTIVE_STATUSES: RunStatus[] = ['pending', 'running'];

/** Status of a run from its Job and pod, without logs. */
export function runState(job: any, pod: any): { status: RunStatus; exitCode: number | null; reason: string | null; startedAt: Date | null; finishedAt: Date | null } {
  const conditions: any[] = job?.status?.conditions || [];
  const failed = conditions.find(c => (c.type === 'Failed' || c.type === 'FailureTarget') && c.status === 'True');
  const complete = conditions.find(c => (c.type === 'Complete' || c.type === 'SuccessCriteriaMet') && c.status === 'True');
  const cs = (pod?.status?.containerStatuses || []).find((s: any) => s.name === RUN_CONTAINER);
  const terminated = cs?.state?.terminated;
  const waiting = cs?.state?.waiting;
  const startedAt = cs?.state?.running?.startedAt || terminated?.startedAt;
  const exitCode = terminated?.exitCode ?? null;
  const at = (t: any) => (t ? new Date(t) : null);
  if (complete) return { status: 'succeeded', exitCode: exitCode ?? 0, reason: null, startedAt: at(startedAt), finishedAt: at(terminated?.finishedAt || complete.lastTransitionTime) };
  if (failed) {
    const timedOut = failed.reason === 'DeadlineExceeded';
    return { status: timedOut ? 'timed_out' : 'failed', exitCode, reason: timedOut ? 'Stopped at the time limit' : (terminated?.reason || failed.message || failed.reason || null),
      startedAt: at(startedAt), finishedAt: at(terminated?.finishedAt || failed.lastTransitionTime) };
  }
  if (terminated) return { status: terminated.exitCode === 0 ? 'succeeded' : 'failed', exitCode, reason: terminated.exitCode === 0 ? null : terminated.reason || null, startedAt: at(startedAt), finishedAt: at(terminated.finishedAt) };
  if (cs?.state?.running) return { status: 'running', exitCode: null, reason: null, startedAt: at(startedAt), finishedAt: null };
  return { status: 'pending', exitCode: null, reason: waiting ? `${waiting.reason}${waiting.message ? `: ${waiting.message}` : ''}` : (pod?.status?.reason || null), startedAt: null, finishedAt: null };
}

export function capOutput(text: string): { logs: string; truncated: boolean } {
  const buf = Buffer.from(text || '', 'utf8');
  if (buf.length < OUTPUT_CAP_BYTES) return { logs: buf.toString('utf8'), truncated: false };
  return { logs: buf.subarray(0, OUTPUT_CAP_BYTES).toString('utf8'), truncated: true };
}
