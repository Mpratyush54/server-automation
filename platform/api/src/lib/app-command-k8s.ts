import { randomUUID } from 'crypto';
import * as k8s from '@kubernetes/client-node';
import { loadKubeConfig } from './kube-config';
import { isReservedNamespace } from './namespace-baseline';
import { autoscalingNamespace } from './autoscaling';
import {
  ACTIVE_STATUSES, CommandInput, CommandRunError, MAX_ACTIVE_RUNS, OUTPUT_CAP_BYTES, RUN_CONTAINER, RUN_LABEL,
  capOutput, jobNameFor, renderCommandJob, runState,
} from './app-command';
import type { AppCommandRun } from '../entities/AppCommandRun';

const body = (r: any) => r?.body || r;
const status = (e: any) => Number(e?.code ?? e?.statusCode ?? e?.response?.statusCode ?? 0);

export function commandClients() {
  const kc = new k8s.KubeConfig();
  loadKubeConfig(kc);
  return { core: kc.makeApiClient(k8s.CoreV1Api), apps: kc.makeApiClient(k8s.AppsV1Api), batch: kc.makeApiClient(k8s.BatchV1Api) };
}
type Clients = ReturnType<typeof commandClients>;

/** Minimal repository surface used here (TypeORM Repository<AppCommandRun> in production). */
export interface RunRepo {
  create(v: Partial<AppCommandRun>): AppCommandRun;
  save(v: AppCommandRun): Promise<AppCommandRun>;
  count(opts: any): Promise<number>;
}

export interface EnvRef { id: string; name: string; namespace: string; projectId: string }

async function ownedNamespace(env: EnvRef, c: Clients): Promise<string> {
  const namespace = autoscalingNamespace(env);
  if (isReservedNamespace(namespace)) throw new CommandRunError('This environment still runs in a shared namespace. Redeploy it to move to its own namespace first.', 409);
  let ns: any;
  try { ns = body(await c.core.readNamespace({ name: namespace })); }
  catch (e) { if (status(e) === 404) throw new CommandRunError('Deploy this environment before running a command', 409); throw e; }
  if (ns.metadata?.labels?.['platform.io/project'] !== env.projectId || ns.metadata?.labels?.['platform.io/env'] !== env.name) {
    throw new CommandRunError('Namespace ownership could not be verified', 409);
  }
  return namespace;
}

const isRunnable = (env: EnvRef, d: any) => env.name !== 'preview' || d.metadata?.labels?.['platform-project-id'] === env.projectId;

/** Deployments and containers a command can run from. */
export async function commandTargets(env: EnvRef, c: Clients = commandClients()) {
  const namespace = await ownedNamespace(env, c);
  const items = body(await c.apps.listNamespacedDeployment({ namespace })).items || [];
  return { namespace, workloads: items.filter((d: any) => isRunnable(env, d)).map((d: any) => ({
    name: d.metadata?.name,
    containers: (d.spec?.template?.spec?.containers || []).map((ct: any) => ({ name: ct.name, image: ct.image })),
  })) };
}

/** Create the history row and the Job. The row is saved before the Job, so every run is recorded. */
export async function startCommandRun(env: EnvRef, input: CommandInput, user: { id?: string; email?: string }, repo: RunRepo, c: Clients = commandClients()): Promise<AppCommandRun> {
  const namespace = await ownedNamespace(env, c);
  let deployment: any;
  try { deployment = body(await c.apps.readNamespacedDeployment({ namespace, name: input.workload })); }
  catch (e) { if (status(e) === 404) throw new CommandRunError(`Workload ${input.workload} not found in this environment`, 404); throw e; }
  if (!isRunnable(env, deployment)) throw new CommandRunError(`Workload ${input.workload} not found in this environment`, 404);
  const active = await repo.count({ where: ACTIVE_STATUSES.map(s => ({ environmentId: env.id, status: s })) });
  if (active >= MAX_ACTIVE_RUNS) throw new CommandRunError(`${MAX_ACTIVE_RUNS} commands are already running in this environment. Wait for one to finish.`, 409);
  const id = randomUUID();
  const jobName = jobNameFor(id);
  const job = renderCommandJob({ runId: id, jobName, namespace, projectId: env.projectId, deployment, input });
  const run = repo.create({
    id, projectId: env.projectId, environmentId: env.id, userId: user.id || null, userEmail: user.email || null,
    namespace, workload: input.workload, container: input.container, image: job.spec.template.spec.containers[0].image || '',
    argv: input.argv, shell: input.shell, timeoutSeconds: input.timeoutSeconds, jobName, status: 'pending', logs: '', truncated: false,
  });
  await repo.save(run);
  try {
    await c.batch.createNamespacedJob({ namespace, body: job as any });
  } catch (e: any) {
    run.status = 'error';
    run.reason = status(e) === 403 ? 'The cluster refused the run (admission policy or permissions)' : `The run could not be started: ${String(e?.body?.message || e?.message || e).slice(0, 300)}`;
    run.finishedAt = new Date();
    await repo.save(run);
  }
  return run;
}

async function quotaMessage(c: Clients, run: AppCommandRun): Promise<string | null> {
  try {
    const events = body(await c.core.listNamespacedEvent({ namespace: run.namespace, fieldSelector: `involvedObject.name=${run.jobName}` })).items || [];
    const warn = events.filter((e: any) => e.type === 'Warning').pop();
    return warn ? `${warn.reason}: ${warn.message}` : null;
  } catch { return null; }
}

/**
 * Bring a pending or running row up to date from its Job and pod: status, exit code and output
 * (capped at OUTPUT_CAP_BYTES). Finished Jobs are deleted once their result is saved.
 */
export async function reconcileCommandRun(run: AppCommandRun, repo: RunRepo, c: Clients = commandClients(), onFinish?: (run: AppCommandRun) => Promise<void>): Promise<AppCommandRun> {
  if (!ACTIVE_STATUSES.includes(run.status as any)) return run;
  let job: any;
  try { job = body(await c.batch.readNamespacedJob({ namespace: run.namespace, name: run.jobName })); }
  catch (e) {
    if (status(e) !== 404) throw e;
    run.status = 'error';
    run.reason = 'The run was removed before its result was saved';
    run.finishedAt = new Date();
    await repo.save(run);
    if (onFinish) await onFinish(run);
    return run;
  }
  const pod = (body(await c.core.listNamespacedPod({ namespace: run.namespace, labelSelector: `${RUN_LABEL}=${run.id}` })).items || [])[0];
  const state = runState(job, pod);
  const cs = (pod?.status?.containerStatuses || []).find((s: any) => s.name === RUN_CONTAINER);
  if (pod && (cs?.state?.running || cs?.state?.terminated)) {
    try {
      const text = String(await c.core.readNamespacedPodLog({ name: pod.metadata.name, namespace: run.namespace, container: RUN_CONTAINER, limitBytes: OUTPUT_CAP_BYTES }) ?? '');
      const capped = capOutput(text);
      run.logs = capped.logs;
      run.truncated = capped.truncated;
    } catch { /* keep the last output read */ }
  }
  run.status = state.status;
  run.exitCode = state.exitCode;
  run.reason = state.reason || (!pod && state.status !== 'succeeded' ? await quotaMessage(c, run) : null);
  run.startedAt = state.startedAt || run.startedAt;
  run.finishedAt = state.finishedAt || (ACTIVE_STATUSES.includes(state.status) ? null : new Date());
  await repo.save(run);
  if (!ACTIVE_STATUSES.includes(run.status as any)) {
    try { await c.batch.deleteNamespacedJob({ namespace: run.namespace, name: run.jobName, propagationPolicy: 'Background' }); } catch { /* TTL removes it */ }
    if (onFinish) await onFinish(run);
  }
  return run;
}

/** Stop a pending or running command: delete its Job (and pod) and keep the output read so far. */
export async function cancelCommandRun(run: AppCommandRun, repo: RunRepo, c: Clients = commandClients()): Promise<AppCommandRun> {
  if (!ACTIVE_STATUSES.includes(run.status as any)) throw new CommandRunError('This command has already finished', 409);
  try { await reconcileCommandRun(run, repo, c); } catch { /* cancel anyway */ }
  if (!ACTIVE_STATUSES.includes(run.status as any)) return run;
  try { await c.batch.deleteNamespacedJob({ namespace: run.namespace, name: run.jobName, propagationPolicy: 'Background' }); }
  catch (e) { if (status(e) !== 404) throw e; }
  run.status = 'cancelled';
  run.reason = 'Stopped by a person';
  run.finishedAt = new Date();
  await repo.save(run);
  return run;
}
