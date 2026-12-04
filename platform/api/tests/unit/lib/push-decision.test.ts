const rows: any[] = [];
const mockSave = jest.fn(async (row: any) => row);
jest.mock('../../../src/config/database', () => ({
  getDb: async () => ({ getRepository: () => ({ find: async () => rows, save: (r: any) => mockSave(r) }) }),
}));

import { DeploymentStatus } from '../../../src/entities/Deployment';
import { deploymentNeverRan, ignoredPushReason, skipStaleWebhookDeployments, STALE_WEBHOOK_DEPLOYMENT_MS } from '../../../src/lib/push-decision';

describe('ignoredPushReason', () => {
  const env = (o: any = {}) => ({ isActive: true, buildOnPush: true, buildBranch: 'main', ...o });
  it('reports builds turned off before anything else', () => {
    expect(ignoredPushReason({ buildsEnabled: false, branch: 'main', environments: [env()] })).toBe('builds are turned off on this server');
  });
  it('reports when no active environment builds on push', () => {
    expect(ignoredPushReason({ buildsEnabled: true, branch: 'main', environments: [env({ buildOnPush: false }), env({ isActive: false })] }))
      .toBe('no environment of this project builds on push');
  });
  it('names the deploy branches when the pushed branch is not one of them', () => {
    expect(ignoredPushReason({ buildsEnabled: true, branch: 'main', environments: [env({ buildBranch: 'release' }), env({ buildBranch: 'release' }), env({ buildBranch: 'prod' })] }))
      .toBe('branch "main" is not a deploy branch (deploy branches: release, prod)');
    expect(ignoredPushReason({ buildsEnabled: true, branch: 'main', environments: [env({ buildBranch: null })] })).toBe('no environment has a deploy branch set');
  });
});

describe('deploymentNeverRan', () => {
  const base = { status: DeploymentStatus.PENDING, environmentId: null, metadata: null, deployedAt: null } as any;
  it('flags legacy webhook rows and rows marked never-ran', () => {
    expect(deploymentNeverRan(base)).toBe(true);
    expect(deploymentNeverRan({ ...base, status: DeploymentStatus.TERMINATED, metadata: { neverRan: true } })).toBe(true);
  });
  it('does not flag real rollouts', () => {
    expect(deploymentNeverRan({ ...base, environmentId: 'env' })).toBe(false);
    expect(deploymentNeverRan({ ...base, metadata: { pullFromGit: true } })).toBe(false);
    expect(deploymentNeverRan({ ...base, deployedAt: new Date() })).toBe(false);
    expect(deploymentNeverRan({ ...base, status: DeploymentStatus.DEPLOYED, environmentId: 'env' })).toBe(false);
  });
});

describe('skipStaleWebhookDeployments', () => {
  beforeEach(() => { rows.length = 0; mockSave.mockClear(); });
  it('marks old leftover webhook rows skipped and leaves fresh or real rows alone', async () => {
    const now = Date.now();
    const old = new Date(now - STALE_WEBHOOK_DEPLOYMENT_MS - 1000);
    rows.push(
      { id: 'legacy', status: DeploymentStatus.PENDING, environmentId: null, metadata: null, deployedAt: null, createdAt: old },
      { id: 'fresh', status: DeploymentStatus.PENDING, environmentId: null, metadata: null, deployedAt: null, createdAt: new Date(now) },
      { id: 'real', status: DeploymentStatus.PENDING, environmentId: 'env', metadata: { pullFromGit: true }, deployedAt: null, createdAt: old },
    );
    expect(await skipStaleWebhookDeployments(now)).toBe(1);
    expect(mockSave).toHaveBeenCalledTimes(1);
    expect(mockSave.mock.calls[0][0]).toMatchObject({ id: 'legacy', status: DeploymentStatus.TERMINATED, metadata: { neverRan: true, skipped: true } });
  });
});
