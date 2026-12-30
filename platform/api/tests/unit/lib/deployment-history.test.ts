import { DeploymentStatus } from '../../../src/entities/Deployment';
import { currentDeployment, hasPinnedRevision, rollbackTarget, settleCurrentDeployment, supersededBy } from '../../../src/lib/deployment-history';

const at = (m: number) => new Date(Date.UTC(2026, 11, 1, 10, m));
const row = (id: string, m: number, over: any = {}): any => ({
  id, status: DeploymentStatus.DEPLOYED, imageTag: `img:${id}`, commitSha: id.repeat(40).slice(0, 40), createdAt: at(m), deployedAt: at(m + 1), metadata: {}, ...over,
});

describe('current release', () => {
  it('is the newest successful deployment by deploy time, rows without one last', () => {
    expect(currentDeployment([row('a', 0), row('b', 10), row('c', 20, { status: DeploymentStatus.FAILED })])!.id).toBe('b');
    expect(currentDeployment([row('a', 0), row('b', 30, { deployedAt: null })])!.id).toBe('a');
    expect(currentDeployment([row('a', 0, { status: DeploymentStatus.SUPERSEDED })])).toBeNull();
  });

  it('marks every other successful deployment superseded', () => {
    expect(supersededBy([row('a', 0), row('b', 10), row('c', 5, { status: DeploymentStatus.ROLLED_BACK })]).map(r => r.id)).toEqual(['a']);
  });

  it('settles an environment in place and never throws', async () => {
    const repo = { find: jest.fn(async () => [row('a', 0), row('b', 10)]), update: jest.fn(async () => ({})) };
    await settleCurrentDeployment(repo, 'env');
    expect(repo.find).toHaveBeenCalledWith({ where: { environmentId: 'env', status: DeploymentStatus.DEPLOYED } });
    expect(repo.update).toHaveBeenCalledTimes(1);
    expect(repo.update).toHaveBeenCalledWith('a', { status: DeploymentStatus.SUPERSEDED });
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    await expect(settleCurrentDeployment({ find: async () => { throw new Error('db down'); }, update: jest.fn() } as any, 'env')).resolves.toBeUndefined();
    await expect(settleCurrentDeployment(repo, null)).resolves.toBeUndefined();
  });
});

describe('rollback target', () => {
  it('A, B, rollback, rollback: never the rolled-back release, never the running one', () => {
    const a = row('a', 0, { status: DeploymentStatus.SUPERSEDED });
    const b = row('b', 10, { status: DeploymentStatus.ROLLED_BACK });
    const c = row('c', 20, { imageTag: a.imageTag, commitSha: a.commitSha, metadata: { rollbackTarget: 'a', rollbackFrom: 'b' } });
    expect(rollbackTarget([a, row('b', 10)], row('b', 10))!.id).toBe('a');
    expect(rollbackTarget([a, b, c], c)).toBeNull();
  });

  it('follows the restored release when its row is missing from the page of history', () => {
    const b = row('b', 10, { status: DeploymentStatus.ROLLED_BACK });
    const c = row('c', 20, { imageTag: 'img:a', commitSha: 'a'.repeat(40), metadata: { rollbackTarget: 'gone' } });
    expect(rollbackTarget([b, c], c)).toBeNull();
  });

  it('knows which releases are pinned', () => {
    expect(hasPinnedRevision({ commitSha: 'abc1234', imageTag: 'x', metadata: {} })).toBe(true);
    expect(hasPinnedRevision({ commitSha: 'unknown', imageTag: 'x', metadata: {} })).toBe(false);
    expect(hasPinnedRevision({ commitSha: 'unknown', imageTag: `r/p@sha256:${'e'.repeat(64)}`, metadata: { sourceBuild: true } })).toBe(true);
  });
});
