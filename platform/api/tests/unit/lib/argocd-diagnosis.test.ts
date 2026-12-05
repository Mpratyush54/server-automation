/**
 * Failed and timed-out Argo CD deploys keep Argo CD's own reason (operation message, per-resource
 * sync results, health) together with the pod-level reason, without repeating either.
 */
jest.mock('@kubernetes/client-node', () => ({ KubeConfig: class {}, CoreV1Api: class {}, AppsV1Api: class {}, CustomObjectsApi: class {}, NetworkingV1Api: class {} }));
jest.mock('../../../src/lib/k8s', () => ({}));
const mockEnvRepo = { findOne: jest.fn() };
const mockProjectRepo = { findOne: jest.fn() };
jest.mock('../../../src/config/database', () => ({
  getDb: async () => ({ getRepository: (e: any) => (e.name === 'Environment' ? mockEnvRepo : mockProjectRepo) }),
}));

import { argoFailureReasons, argoOperationReasons, argoStatusSummary, combineReasons, formatFailure } from '../../../src/lib/argocd-diagnosis';
import { argoDeployReasons } from '../../../src/lib/deploy-op';

const clash = 'admission webhook "validate.nginx.ingress.kubernetes.io" denied the request: host "shop.example.com" and path "/" is already defined in ingress shop-prod/web';
const failedApp = {
  metadata: { name: 'shop-dev' },
  status: {
    sync: { status: 'OutOfSync' },
    health: { status: 'Missing' },
    operationState: {
      phase: 'Failed',
      message: 'one or more objects failed to apply, reason: ' + clash,
      startedAt: '2026-12-01T10:00:00Z',
      syncResult: {
        revision: 'abc1234',
        resources: [
          { kind: 'Deployment', namespace: 'shop-dev', name: 'web', status: 'Synced', message: 'deployment.apps/web created' },
          { kind: 'Ingress', namespace: 'shop-dev', name: 'web', status: 'SyncFailed', message: clash },
        ],
      },
    },
    conditions: [{ type: 'SyncError', message: 'Failed sync attempt to abc1234: one or more objects failed to apply' }],
  },
};

it('reads the operation message and the failed resources only', () => {
  const reasons = argoOperationReasons(failedApp);
  expect(reasons[0]).toMatch(/^Argo CD: one or more objects failed to apply/);
  expect(reasons).toContain(`Ingress shop-dev/web: ${clash}`);
  expect(reasons.some((r) => r.includes('deployment.apps/web created'))).toBe(false);
});

it('adds error conditions and degraded resources, and skips success messages', () => {
  const reasons = argoFailureReasons({
    status: {
      operationState: { phase: 'Succeeded', message: 'successfully synced (all tasks run)' },
      health: { status: 'Degraded', message: 'Deployment web exceeded its progress deadline' },
      resources: [{ kind: 'Deployment', namespace: 'ns', name: 'web', health: { status: 'Degraded', message: 'Deployment web exceeded its progress deadline' } }],
      conditions: [{ type: 'ComparisonError', message: 'rpc error: path k8s-preview does not exist' }, { type: 'OrphanedResourceWarning', message: 'ignored' }],
    },
  });
  expect(reasons).toEqual([
    'ComparisonError: rpc error: path k8s-preview does not exist',
    'Deployment ns/web is degraded: Deployment web exceeded its progress deadline',
  ]);
});

it('combines reasons without repeating contained text', () => {
  expect(combineReasons(['Argo CD: image pull failed', 'image pull failed'], null, '', 'Pod crashed')).toEqual(['Argo CD: image pull failed', 'Pod crashed']);
  expect(combineReasons('short', 'a longer reason that contains short text')).toEqual(['a longer reason that contains short text']);
  expect(formatFailure('ArgoCD sync failed', ['a', 'b'])).toBe('ArgoCD sync failed: a; b');
  expect(formatFailure('ArgoCD sync timed out', [])).toBe('ArgoCD sync timed out');
});

it('summarizes the Application status for deploy metadata', () => {
  expect(argoStatusSummary(failedApp)).toEqual(expect.objectContaining({ sync: 'OutOfSync', health: 'Missing', phase: 'Failed', revision: 'abc1234', startedAt: '2026-12-01T10:00:00Z' }));
});

describe('argoDeployReasons', () => {
  beforeEach(() => jest.clearAllMocks());

  it('names the environment that owns a clashing host first, then Argo CD and pod reasons', async () => {
    mockEnvRepo.findOne.mockResolvedValue({ id: 'prod', name: 'production', projectId: 'shop' });
    mockProjectRepo.findOne.mockResolvedValue({ id: 'shop', name: 'shop' });
    const diagnose = jest.fn(async () => 'Container web keeps crashing (last exit code 1). See the application logs.');
    const reasons = await argoDeployReasons(failedApp, 'shop-dev', 'shop', diagnose);
    expect(reasons[0]).toContain('Host shop.example.com is already used by the production environment of this project');
    expect(reasons.some((r) => r.startsWith('Argo CD: one or more objects failed to apply'))).toBe(true);
    expect(reasons[reasons.length - 1]).toContain('keeps crashing');
    expect(diagnose).toHaveBeenCalledWith('shop-dev');
    expect(mockEnvRepo.findOne).toHaveBeenCalledWith({ where: { namespace: 'shop-prod' } });
  });

  it('does not repeat a pod reason Argo CD already reported', async () => {
    const app = { status: { operationState: { phase: 'Running', message: 'waiting for healthy state of apps/Deployment/web' }, health: { status: 'Degraded', message: 'Image ghcr.io/a/b:1 cannot be pulled' } } };
    const reasons = await argoDeployReasons(app, 'ns', 'p', async () => 'Image ghcr.io/a/b:1 cannot be pulled');
    expect(reasons).toEqual(['Argo CD: waiting for healthy state of apps/Deployment/web', 'Health Degraded: Image ghcr.io/a/b:1 cannot be pulled']);
  });
});
