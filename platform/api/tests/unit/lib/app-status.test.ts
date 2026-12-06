jest.mock('@kubernetes/client-node', () => ({}));
import {
  LOG_LIMIT_BYTES, environmentVariableStatus, listEnvironmentEvents, listEnvironmentPods, readContainerLogs, secretEvidence, summarizePod, templateRefs,
} from '../../../src/lib/app-status';

const env = { id: 'env-1', projectId: 'p1', name: 'production', namespace: 'p1-production' };
const SECRET_VALUE = 'hunter2-super-secret-value';
const CONFIG_VALUE = 'postgres://user:pw@db/app';

const crashing = {
  metadata: { name: 'web-7d9-abc', creationTimestamp: '2026-12-01T10:00:00Z', ownerReferences: [{ kind: 'ReplicaSet', name: 'web-7d9' }] },
  spec: { nodeName: 'node-a', containers: [{ name: 'app', image: 'registry/app:1', env: [{ name: 'PASSWORD', value: SECRET_VALUE }] }, { name: 'sidecar', image: 'proxy:1' }] },
  status: {
    phase: 'Running', startTime: '2026-12-01T10:00:01Z',
    containerStatuses: [
      { name: 'app', ready: false, restartCount: 4, state: { waiting: { reason: 'CrashLoopBackOff', message: 'back-off 1m' } }, lastState: { terminated: { reason: 'Error', exitCode: 1, finishedAt: '2026-12-01T10:05:00Z' } } },
      { name: 'sidecar', ready: true, restartCount: 0, state: { running: { startedAt: '2026-12-01T10:00:02Z' } } },
    ],
  },
};

function cluster() {
  const configMap = { data: { DATABASE_URL: CONFIG_VALUE, LOG_LEVEL: 'debug' } };
  const sdk = { data: { PLATFORM_URL: Buffer.from('https://cairn').toString('base64'), PLATFORM_SDK_TOKEN: Buffer.from(SECRET_VALUE).toString('base64') } };
  const workload = { metadata: { name: 'web' }, spec: { template: { spec: {
    containers: [{ name: 'app',
      envFrom: [{ secretRef: { name: 'cairn-sdk', optional: true } }, { configMapRef: { name: 'app-config' } }, { secretRef: { name: 'app-secrets' } }],
      env: [
        { name: 'PLAIN', value: SECRET_VALUE },
        { name: 'DB', valueFrom: { configMapKeyRef: { name: 'app-config', key: 'DATABASE_URL' } } },
        { name: 'MISSING_KEY', valueFrom: { configMapKeyRef: { name: 'app-config', key: 'NOPE' } } },
        { name: 'API_KEY', valueFrom: { secretKeyRef: { name: 'api', key: 'token' } } },
      ] }],
    volumes: [{ name: 'certs', secret: { secretName: 'tls-certs' } }],
  } } } };
  const runningPod = { metadata: { name: 'web-1' }, spec: workload.spec.template.spec, status: { phase: 'Running', containerStatuses: [{ name: 'app', state: { running: {} } }] } };
  const stuckPod = { metadata: { name: 'web-2' }, spec: workload.spec.template.spec,
    status: { phase: 'Pending', containerStatuses: [{ name: 'app', state: { waiting: { reason: 'CreateContainerConfigError', message: 'secret "api" not found' } } }] } };
  const c: any = {
    core: {
      readNamespace: jest.fn().mockResolvedValue({ metadata: { labels: { 'platform.io/project': 'p1', 'platform.io/env': 'production' } } }),
      listNamespacedPod: jest.fn().mockResolvedValue({ items: [crashing] }),
      listNamespacedEvent: jest.fn().mockResolvedValue({ items: [
        { type: 'Normal', reason: 'Pulled', message: 'pulled', involvedObject: { kind: 'Pod', name: 'web-7d9-abc' }, lastTimestamp: '2026-12-01T10:00:00Z' },
        { type: 'Warning', reason: 'BackOff', message: 'Back-off restarting', involvedObject: { kind: 'Pod', name: 'web-7d9-abc' }, count: 9, lastTimestamp: '2026-12-01T10:06:00Z' },
        { type: 'Warning', reason: 'FailedMount', message: 'other', involvedObject: { kind: 'Pod', name: 'worker-1' }, lastTimestamp: '2026-12-01T10:03:00Z' },
      ] }),
      readNamespacedPodLog: jest.fn().mockResolvedValue('line 1\nline 2\n'),
      readNamespacedSecret: jest.fn(async ({ name }: any) => { if (name === 'cairn-sdk') return sdk; throw new Error(`must not read ${name}`); }),
      readNamespacedConfigMap: jest.fn(async ({ name }: any) => { if (name === 'app-config') return configMap; throw { code: 404 }; }),
    },
    apps: {
      listNamespacedDeployment: jest.fn().mockResolvedValue({ items: [workload] }),
      listNamespacedStatefulSet: jest.fn().mockResolvedValue({ items: [] }),
    },
  };
  return { c, runningPod, stuckPod };
}

describe('pods', () => {
  it('summarizes phase, restarts, container states and reasons without env values', () => {
    const pod = summarizePod(crashing);
    expect(pod).toMatchObject({ name: 'web-7d9-abc', phase: 'Running', ready: false, restarts: 4, node: 'node-a', owner: { kind: 'ReplicaSet', name: 'web-7d9' } });
    expect(pod.containers[0]).toMatchObject({ name: 'app', state: 'waiting', reason: 'CrashLoopBackOff', lastTermination: { reason: 'Error', exitCode: 1 } });
    expect(pod.containers[0].problem).toContain('keeps crashing');
    expect(pod.containers[1]).toMatchObject({ name: 'sidecar', state: 'running', ready: true });
    expect(JSON.stringify(pod)).not.toContain(SECRET_VALUE);
    expect(pod.problem).toBeNull();
  });

  it('explains a pod stuck Pending for lack of CPU', () => {
    const pod = summarizePod({
      metadata: { name: 'web-2' }, spec: { containers: [{ name: 'app', image: 'img' }] },
      status: { phase: 'Pending', conditions: [{ type: 'PodScheduled', status: 'False', reason: 'Unschedulable', message: '0/1 nodes are available: 1 Insufficient cpu.' }] },
    });
    expect(pod).toMatchObject({ phase: 'Pending', reason: 'Unschedulable' });
    expect(pod.problem).toContain('not enough free CPU');
  });

  it('lists pods of the environment namespace and reports undeployed environments', async () => {
    const { c } = cluster();
    const result = await listEnvironmentPods(env, c);
    expect(c.core.listNamespacedPod).toHaveBeenCalledWith({ namespace: 'p1-production' });
    expect(result.pods).toHaveLength(1);
    c.core.readNamespace.mockRejectedValueOnce({ code: 404 });
    expect(await listEnvironmentPods(env, c)).toMatchObject({ deployed: false, pods: [] });
  });

  it('refuses a namespace that belongs to another project', async () => {
    const { c } = cluster();
    c.core.readNamespace.mockResolvedValue({ metadata: { labels: { 'platform.io/project': 'p2', 'platform.io/env': 'production' } } });
    await expect(listEnvironmentPods(env, c)).rejects.toMatchObject({ status: 409 });
    expect(c.core.listNamespacedPod).not.toHaveBeenCalled();
  });
});

describe('events', () => {
  it('returns newest first and filters by object and type', async () => {
    const { c } = cluster();
    const all = await listEnvironmentEvents(env, {}, c);
    expect(all.events.map((e: any) => e.reason)).toEqual(['BackOff', 'FailedMount', 'Pulled']);
    const pod = await listEnvironmentEvents(env, { object: 'web-7d9-abc', type: 'Warning' }, c);
    expect(pod.events).toEqual([expect.objectContaining({ reason: 'BackOff', count: 9, object: { kind: 'Pod', name: 'web-7d9-abc' } })]);
    await expect(listEnvironmentEvents(env, { object: '../x' }, c)).rejects.toMatchObject({ status: 400 });
  });
});

describe('logs', () => {
  it('reads one container with a byte cap, and the previous container on request', async () => {
    const { c } = cluster();
    const result = await readContainerLogs(env, 'web-7d9-abc', { container: 'app', previous: true, tailLines: 200 }, c);
    expect(c.core.listNamespacedPod).toHaveBeenCalledWith({ namespace: 'p1-production', fieldSelector: 'metadata.name=web-7d9-abc' });
    expect(c.core.readNamespacedPodLog).toHaveBeenCalledWith({ name: 'web-7d9-abc', namespace: 'p1-production', container: 'app', previous: true, tailLines: 200, limitBytes: LOG_LIMIT_BYTES });
    expect(result).toMatchObject({ container: 'app', previous: true, logs: 'line 1\nline 2\n', truncated: false, containers: ['app', 'sidecar'] });
  });

  it('defaults to the first container and rejects unknown containers, pods and bad input', async () => {
    const { c } = cluster();
    expect((await readContainerLogs(env, 'web-7d9-abc', {}, c)).container).toBe('app');
    await expect(readContainerLogs(env, 'web-7d9-abc', { container: 'db' }, c)).rejects.toMatchObject({ status: 404, message: expect.stringContaining('app, sidecar') });
    await expect(readContainerLogs(env, 'Bad_Name', {}, c)).rejects.toMatchObject({ status: 400 });
    await expect(readContainerLogs(env, 'web-7d9-abc', { tailLines: 99999 }, c)).rejects.toMatchObject({ status: 400 });
    c.core.listNamespacedPod.mockResolvedValueOnce({ items: [] });
    await expect(readContainerLogs(env, 'other-pod', {}, c)).rejects.toMatchObject({ status: 404 });
  });

  it('explains when there is no previous container', async () => {
    const { c } = cluster();
    c.core.readNamespacedPodLog.mockRejectedValueOnce({ code: 400 });
    await expect(readContainerLogs(env, 'web-7d9-abc', { container: 'sidecar', previous: true }, c)).rejects.toMatchObject({ status: 404, message: expect.stringContaining('has not restarted') });
  });
});

describe('environment variable status', () => {
  it('lists references, existence and key names but never values', async () => {
    const { c, runningPod, stuckPod } = cluster();
    c.core.listNamespacedPod.mockResolvedValue({ items: [runningPod, stuckPod] });
    const result: any = await environmentVariableStatus(env, c);
    const text = JSON.stringify(result);
    expect(text).not.toContain(SECRET_VALUE);
    expect(text).not.toContain(CONFIG_VALUE);
    expect(text).not.toContain(Buffer.from(SECRET_VALUE).toString('base64'));
    expect(text).not.toContain('debug');

    const app = result.workloads[0].containers[0];
    expect(app.variables).toEqual([
      { name: 'PLAIN', source: 'value' },
      { name: 'DB', source: 'configMap', ref: 'app-config', key: 'DATABASE_URL' },
      { name: 'MISSING_KEY', source: 'configMap', ref: 'app-config', key: 'NOPE' },
      { name: 'API_KEY', source: 'secret', ref: 'api', key: 'token' },
    ]);
    const ref = (name: string, via?: string) => app.refs.find((r: any) => r.name === name && (!via || r.via === via));
    expect(ref('cairn-sdk')).toMatchObject({ exists: true, source: 'read', keys: ['PLATFORM_SDK_TOKEN', 'PLATFORM_URL'] });
    expect(ref('app-config', 'envFrom')).toMatchObject({ exists: true, keys: ['DATABASE_URL', 'LOG_LEVEL'], problem: null });
    expect(app.refs.find((r: any) => r.name === 'app-config' && r.missingKeys.length)).toMatchObject({ missingKeys: ['NOPE'], problem: 'ConfigMap app-config has no key NOPE' });
    // Your own Secrets are never read: their state comes from the pods.
    expect(ref('app-secrets')).toMatchObject({ exists: true, source: 'pods', keys: [] });
    expect(ref('api')).toMatchObject({ exists: false, source: 'pods', problem: 'Secret api does not exist' });
    expect(result.workloads[0].volumes[0]).toMatchObject({ kind: 'Secret', name: 'tls-certs', exists: true, source: 'pods' });
    expect(c.core.readNamespacedSecret.mock.calls.map((call: any) => call[0].name)).toEqual(['cairn-sdk', 'cairn-env']);
  });

  it('marks a Secret unknown when no pod has used it yet', () => {
    const evidence = secretEvidence([], [{ type: 'Warning', message: "couldn't find key token in Secret p1-production/api" }]);
    expect([...evidence.missingKeys.get('api')!]).toEqual(['token']);
    expect(evidence.inUse.size).toBe(0);
  });

  it('collects template references from env, envFrom and volumes', () => {
    const refs = templateRefs({ containers: [{ name: 'a', envFrom: [{ configMapRef: { name: 'c', optional: true } }] }], volumes: [{ name: 'v', projected: { sources: [{ secret: { name: 's' } }] } }] });
    expect(refs.containers[0].refs).toEqual([{ kind: 'ConfigMap', name: 'c', via: 'envFrom', optional: true, keys: [] }]);
    expect(refs.volumes).toEqual([{ kind: 'Secret', name: 's', via: 'volume', optional: false, keys: [] }]);
  });
});
