jest.mock('@kubernetes/client-node', () => ({}));
import { cancelCommandRun, commandTargets, reconcileCommandRun, startCommandRun } from '../../../src/lib/app-command-k8s';
import { OUTPUT_CAP_BYTES } from '../../../src/lib/app-command';

const env = { id: 'env-1', projectId: 'p1', name: 'staging', namespace: 'p1-staging' };
const input = { workload: 'web', container: 'app', argv: ['npm', 'run', 'seed'], shell: false, timeoutSeconds: 120 };
const deployment = { metadata: { name: 'web', labels: {} }, spec: { template: { spec: { containers: [{ name: 'app', image: 'registry/app:1', envFrom: [{ secretRef: { name: 'cairn-sdk', optional: true } }] }] } } } };

function setup() {
  const saved: any[] = [];
  const repo = {
    create: jest.fn((v: any) => ({ ...v })),
    save: jest.fn(async (v: any) => { saved.push(structuredClone(v)); return v; }),
    count: jest.fn().mockResolvedValue(0),
  };
  const c: any = {
    core: {
      readNamespace: jest.fn().mockResolvedValue({ metadata: { labels: { 'platform.io/project': 'p1', 'platform.io/env': 'staging' } } }),
      listNamespacedPod: jest.fn().mockResolvedValue({ items: [] }),
      readNamespacedPodLog: jest.fn().mockResolvedValue('seeded 10 rows\n'),
      listNamespacedEvent: jest.fn().mockResolvedValue({ items: [] }),
    },
    apps: {
      readNamespacedDeployment: jest.fn().mockResolvedValue(structuredClone(deployment)),
      listNamespacedDeployment: jest.fn().mockResolvedValue({ items: [deployment] }),
    },
    batch: {
      createNamespacedJob: jest.fn().mockResolvedValue({}),
      readNamespacedJob: jest.fn().mockResolvedValue({ status: {} }),
      deleteNamespacedJob: jest.fn().mockResolvedValue({}),
    },
  };
  return { repo, c, saved };
}

describe('startCommandRun', () => {
  it('records the run before creating the Job from the current Deployment', async () => {
    const { repo, c, saved } = setup();
    const run = await startCommandRun(env, input, { id: 'u1', email: 'dev@example.com' }, repo, c);
    expect(saved[0]).toMatchObject({ status: 'pending', userId: 'u1', userEmail: 'dev@example.com', argv: ['npm', 'run', 'seed'], workload: 'web', namespace: 'p1-staging', image: 'registry/app:1' });
    const job = c.batch.createNamespacedJob.mock.calls[0][0];
    expect(job.namespace).toBe('p1-staging');
    expect(job.body.metadata.name).toBe(run.jobName);
    expect(job.body.spec.template.spec.containers[0].command).toEqual(['npm', 'run', 'seed']);
    expect(repo.save.mock.invocationCallOrder[0]).toBeLessThan(c.batch.createNamespacedJob.mock.invocationCallOrder[0]);
  });

  it('limits concurrent runs per environment', async () => {
    const { repo, c } = setup();
    repo.count.mockResolvedValue(3);
    await expect(startCommandRun(env, input, {}, repo, c)).rejects.toMatchObject({ status: 409 });
    expect(c.batch.createNamespacedJob).not.toHaveBeenCalled();
  });

  it('refuses unknown workloads and namespaces of another project', async () => {
    const { repo, c } = setup();
    c.apps.readNamespacedDeployment.mockRejectedValueOnce({ code: 404 });
    await expect(startCommandRun(env, input, {}, repo, c)).rejects.toMatchObject({ status: 404 });
    c.core.readNamespace.mockResolvedValue({ metadata: { labels: { 'platform.io/project': 'p2', 'platform.io/env': 'staging' } } });
    await expect(startCommandRun(env, input, {}, repo, c)).rejects.toMatchObject({ status: 409 });
    expect(repo.save).not.toHaveBeenCalled();
  });

  it('keeps an error row when the cluster refuses the Job', async () => {
    const { repo, c } = setup();
    c.batch.createNamespacedJob.mockRejectedValueOnce({ code: 403 });
    const run = await startCommandRun(env, input, {}, repo, c);
    expect(run.status).toBe('error');
    expect(run.reason).toContain('refused');
    expect(run.finishedAt).toBeInstanceOf(Date);
  });

  it('lists runnable workloads and containers', async () => {
    const { c } = setup();
    expect((await commandTargets(env, c)).workloads).toEqual([{ name: 'web', containers: [{ name: 'app', image: 'registry/app:1' }] }]);
  });
});

describe('reconcileCommandRun', () => {
  const runRow = () => ({ id: 'run-1', namespace: 'p1-staging', jobName: 'cairn-run-1', status: 'running', logs: '', truncated: false, startedAt: null, finishedAt: null } as any);
  const pod = (state: any) => ({ metadata: { name: 'cairn-run-1-abc' }, status: { containerStatuses: [{ name: 'run', state }] } });

  it('saves exit code and capped output when the Job completes, then deletes the Job', async () => {
    const { repo, c } = setup();
    c.batch.readNamespacedJob.mockResolvedValue({ status: { conditions: [{ type: 'Complete', status: 'True' }] } });
    c.core.listNamespacedPod.mockResolvedValue({ items: [pod({ terminated: { exitCode: 0, startedAt: '2026-12-01T00:00:00Z', finishedAt: '2026-12-01T00:01:00Z' } })] });
    const onFinish = jest.fn();
    const run = await reconcileCommandRun(runRow(), repo, c, onFinish);
    expect(c.core.listNamespacedPod).toHaveBeenCalledWith({ namespace: 'p1-staging', labelSelector: 'cairn.dev/command-run=run-1' });
    expect(c.core.readNamespacedPodLog).toHaveBeenCalledWith({ name: 'cairn-run-1-abc', namespace: 'p1-staging', container: 'run', limitBytes: OUTPUT_CAP_BYTES });
    expect(run).toMatchObject({ status: 'succeeded', exitCode: 0, logs: 'seeded 10 rows\n', truncated: false });
    expect(c.batch.deleteNamespacedJob).toHaveBeenCalledWith({ namespace: 'p1-staging', name: 'cairn-run-1', propagationPolicy: 'Background' });
    expect(onFinish).toHaveBeenCalledWith(run);
  });

  it('marks a run stopped at the time limit', async () => {
    const { repo, c } = setup();
    c.batch.readNamespacedJob.mockResolvedValue({ status: { conditions: [{ type: 'Failed', status: 'True', reason: 'DeadlineExceeded' }] } });
    expect((await reconcileCommandRun(runRow(), repo, c)).status).toBe('timed_out');
  });

  it('shows why a pod could not be created', async () => {
    const { repo, c } = setup();
    c.core.listNamespacedEvent.mockResolvedValue({ items: [{ type: 'Warning', reason: 'FailedCreate', message: 'exceeded quota: project-quota' }] });
    const run = await reconcileCommandRun({ ...runRow(), status: 'pending' }, repo, c);
    expect(run.status).toBe('pending');
    expect(run.reason).toBe('FailedCreate: exceeded quota: project-quota');
    expect(c.batch.deleteNamespacedJob).not.toHaveBeenCalled();
  });

  it('records an error when the Job disappeared, and leaves finished runs alone', async () => {
    const { repo, c } = setup();
    c.batch.readNamespacedJob.mockRejectedValueOnce({ code: 404 });
    expect((await reconcileCommandRun(runRow(), repo, c)).status).toBe('error');
    const done = { ...runRow(), status: 'succeeded' };
    await reconcileCommandRun(done, repo, c);
    expect(c.batch.readNamespacedJob).toHaveBeenCalledTimes(1);
  });

  it('cancels a running command and refuses to cancel a finished one', async () => {
    const { repo, c } = setup();
    c.core.listNamespacedPod.mockResolvedValue({ items: [pod({ running: { startedAt: '2026-12-01T00:00:00Z' } })] });
    const run = await cancelCommandRun(runRow(), repo, c);
    expect(run.status).toBe('cancelled');
    expect(run.logs).toBe('seeded 10 rows\n');
    expect(c.batch.deleteNamespacedJob).toHaveBeenCalled();
    await expect(cancelCommandRun({ ...runRow(), status: 'failed' }, repo, c)).rejects.toMatchObject({ status: 409 });
  });
});
