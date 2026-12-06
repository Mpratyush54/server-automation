/**
 * Rollouts that cannot become ready fail with the pod's reason instead of a bare timeout (or,
 * on the Argo CD path, being marked Deployed while Progressing).
 */
jest.mock('@kubernetes/client-node', () => ({ KubeConfig: class {}, CoreV1Api: class {}, AppsV1Api: class {} }));
import { containerProblem, deploymentProblem, diagnoseWorkloads, pendingPodsProblem, podsProblem, schedulingProblem } from '../../../src/lib/workload-diagnosis';

const waiting = (reason: string, message = '', extra: any = {}) => ({ name: 'app', state: { waiting: { reason, message } }, ...extra });

it('explains an image that runs as root in a runAsNonRoot namespace and names the fix', () => {
  const problem = containerProblem(waiting('CreateContainerConfigError', 'container has runAsNonRoot and image will run as root (pod: "x", container: app)'));
  expect(problem).toContain('runs as root');
  expect(problem).toContain('USER node');
});

it('explains image pull failures and invalid references', () => {
  expect(containerProblem(waiting('ImagePullBackOff', 'Back-off pulling image'), 'ghcr.io/acme/app:1')).toContain('ghcr.io/acme/app:1 cannot be pulled');
  expect(containerProblem(waiting('InvalidImageName'), 'shop:feature/x')).toContain('not valid');
});

it('reports crash loops with the last exit code', () => {
  expect(containerProblem(waiting('CrashLoopBackOff', '', { lastState: { terminated: { exitCode: 1, reason: 'Error' } } }))).toContain('last exit code 1');
});

it('ignores containers that are starting normally', () => {
  expect(containerProblem(waiting('ContainerCreating'))).toBeNull();
  expect(containerProblem({ name: 'app', state: { running: {} } })).toBeNull();
  expect(podsProblem([{ metadata: { name: 'p' }, spec: { containers: [{ name: 'app', image: 'i' }] }, status: { containerStatuses: [{ name: 'app', state: { running: {} } }] } }])).toBeNull();
});

it('reports pods rejected at admission (PodSecurity, quota) from the Deployment conditions', () => {
  const dep = (message: string) => ({ metadata: { name: 'web' }, status: { conditions: [{ type: 'ReplicaFailure', status: 'True', message }] } });
  expect(deploymentProblem(dep('pods "web-1" is forbidden: violates PodSecurity "restricted:latest": runAsNonRoot != true'))).toContain('Pod Security');
  expect(deploymentProblem(dep('pods "web-1" is forbidden: exceeded quota: project-quota'))).toContain('resource quota');
  expect(deploymentProblem({ status: { conditions: [{ type: 'Available', status: 'False' }] } })).toBeNull();
});

it('diagnoses the named workload through its selector and never throws on read errors', async () => {
  const api: any = {
    apps: { listNamespacedDeployment: jest.fn().mockResolvedValue({ items: [
      { metadata: { name: 'other' }, spec: { selector: { matchLabels: { app: 'other' } } }, status: {} },
      { metadata: { name: 'web' }, spec: { selector: { matchLabels: { app: 'web' } } }, status: {} },
    ] }) },
    core: { listNamespacedPod: jest.fn().mockResolvedValue({ items: [
      { metadata: { name: 'web-1' }, spec: { containers: [{ name: 'app', image: 'img' }] }, status: { containerStatuses: [waiting('ErrImagePull')] } },
    ] }) },
  };
  expect(await diagnoseWorkloads('ns', 'web', api)).toContain('cannot be pulled');
  expect(api.core.listNamespacedPod).toHaveBeenCalledWith({ namespace: 'ns', labelSelector: 'app=web' });
  api.apps.listNamespacedDeployment.mockRejectedValue(new Error('forbidden'));
  expect(await diagnoseWorkloads('ns', 'web', api)).toBeNull();
});

describe('pods waiting for a node (FailedScheduling)', () => {
  const pending = (message: string, name = 'web-2') => ({
    metadata: { name }, spec: { containers: [{ name: 'app' }] },
    status: { phase: 'Pending', conditions: [{ type: 'PodScheduled', status: 'False', reason: 'Unschedulable', message }] },
  });

  it('explains a pod that waits for CPU or memory and names the fix', () => {
    const problem = schedulingProblem(pending('0/1 nodes are available: 1 Insufficient cpu, 1 Insufficient memory.'));
    expect(problem).toContain('not enough free CPU and memory');
    expect(problem).toContain('Lower the CPU/memory requests or replicas');
    expect(problem).toContain('Insufficient cpu');
    expect(schedulingProblem(pending('0/1 nodes are available: 1 node(s) had untolerated taint.'))).toContain('No node can run this pod yet');
    expect(schedulingProblem({ ...pending('x'), spec: { nodeName: 'node-1' } })).toBeNull();
    expect(pendingPodsProblem([pending('1 Insufficient cpu.')])).toContain('(pod web-2)');
  });

  it('is reported only when asked for, after fatal problems', async () => {
    const api: any = {
      apps: { listNamespacedDeployment: jest.fn().mockResolvedValue({ items: [{ metadata: { name: 'web' }, spec: { selector: { matchLabels: { app: 'web' } } }, status: {} }] }) },
      core: { listNamespacedPod: jest.fn().mockResolvedValue({ items: [pending('0/1 nodes are available: 1 Insufficient cpu.')] }) },
    };
    expect(await diagnoseWorkloads('ns', 'web', api)).toBeNull();
    expect(await diagnoseWorkloads('ns', 'web', api, { pending: true })).toContain('Waiting for room on the server');
  });
});
