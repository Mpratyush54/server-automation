/**
 * Rollouts that cannot become ready fail with the pod's reason instead of a bare timeout (or,
 * on the Argo CD path, being marked Deployed while Progressing).
 */
jest.mock('@kubernetes/client-node', () => ({ KubeConfig: class {}, CoreV1Api: class {}, AppsV1Api: class {} }));
import { containerProblem, deploymentProblem, diagnoseWorkloads, podsProblem } from '../../../src/lib/workload-diagnosis';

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
