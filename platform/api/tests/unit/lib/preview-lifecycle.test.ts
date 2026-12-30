/**
 * Branch previews from Git webhooks: one row per commit (a push and the pull request update for
 * the same commit deploy once), an address with a scheme, and a teardown that ends every row.
 */
const mockRows: any[] = [];
const mockBuilds = jest.fn(async (..._a: any[]): Promise<any[]> => []);
jest.mock('../../../src/config/database', () => ({ getDb: async () => ({ getRepository: (entity: any) => ({
  find: async ({ where }: any) => (entity?.name === 'Build' ? mockBuilds(where)
    : mockRows.filter(r => Object.entries(where).every(([k, v]) => r[k] === v)).map(r => ({ ...r }))),
  create: (row: any) => ({ ...row }),
  save: async (row: any) => {
    if (!row.id) { row.id = `row-${mockRows.length + 1}`; row.createdAt = new Date(Date.now() + mockRows.length); }
    const i = mockRows.findIndex(r => r.id === row.id);
    if (i >= 0) mockRows[i] = { ...mockRows[i], ...row }; else mockRows.push({ ...row });
    return row;
  },
}) }) }));
const mockDeploy = jest.fn(async (..._a: any[]) => true);
const mockTerminate = jest.fn(async (..._a: any[]) => true);
jest.mock('../../../src/lib/k8s', () => ({
  deployK8sPreview: (...a: any[]) => mockDeploy(...a),
  terminateK8sPreview: (...a: any[]) => mockTerminate(...a),
  previewResourceName: (id: string, branch: string) => `preview-${id}-${branch.replace(/\W/g, '-')}`,
  previewNamespace: (id: string) => `ns-${id}`,
}));
jest.mock('../../../src/lib/push-decision', () => ({ recordIgnoredPush: jest.fn(async () => undefined) }));

import { DeploymentStatus } from '../../../src/entities/Deployment';
import { deployPreviewPush, previewAddress, teardownPreview } from '../../../src/lib/preview-push';

const project: any = { id: 'p1', name: 'shop' };
const sha = (c: string) => c.repeat(40);
const built = { id: 'b1', commitSha: sha('c'), imageTag: `registry.local/p:${sha('c')}`, imageDigest: 'sha256:abc', prunedAt: null };
const push = (commitSha: string, extra: any = {}) => deployPreviewPush(project, { provider: 'github', branch: 'feature/x', commitSha, buildsEnabled: true, ...extra });

beforeEach(() => { jest.clearAllMocks(); mockRows.length = 0; mockBuilds.mockResolvedValue([built]); mockDeploy.mockResolvedValue(true); mockTerminate.mockResolvedValue(true); });

it('stores the preview address with https://', async () => {
  const result = await push(sha('c'));
  expect(result.previewUrl).toMatch(/^https:\/\/preview-[0-9a-f]+-[0-9a-f]+\.preview\./);
  expect(mockRows[0].previewUrl).toBe(previewAddress('p1', 'feature/x'));
});

it('deploys a commit once when the push and the pull request update both arrive', async () => {
  await push(sha('c'));
  const again = await push(sha('c'), { metadata: { prNumber: 4 }, recordSkipped: true });
  expect(again).toEqual(expect.objectContaining({ deployed: false, duplicate: true, message: 'Preview already runs this commit' }));
  expect(mockDeploy).toHaveBeenCalledTimes(1);
  expect(mockRows).toHaveLength(1);
});

it('deploys a new commit, and the earlier row becomes history', async () => {
  await push(sha('c'));
  await push(sha('d'));
  expect(mockDeploy).toHaveBeenCalledTimes(2);
  expect(mockRows.map(r => r.status)).toEqual([DeploymentStatus.SUPERSEDED, DeploymentStatus.DEPLOYED]);
});

it('records a skipped pull request once per commit', async () => {
  mockBuilds.mockResolvedValue([]);
  await push(sha('c'), { recordSkipped: true });
  const again = await push(sha('c'), { recordSkipped: true });
  expect(again.duplicate).toBe(true);
  expect(mockRows).toHaveLength(1);
});

it('tears down the workload once and ends every row of the preview', async () => {
  await push(sha('c'));
  mockRows.push({ id: 'legacy', projectId: 'p1', branch: 'feature/x', commitSha: sha('e'), status: DeploymentStatus.DEPLOYED, createdAt: new Date(0), metadata: { previewResourceName: 'preview-p1-feature-x' } });
  mockRows.push({ id: 'other', projectId: 'p1', branch: 'feature/y', status: DeploymentStatus.DEPLOYED, metadata: { previewResourceName: 'preview-p1-feature-y' } });
  const result = await teardownPreview('p1', 'feature/x', { merged: true });
  expect(result.terminated).toBe(2);
  expect(mockTerminate).toHaveBeenCalledTimes(1);
  expect(mockTerminate).toHaveBeenCalledWith('feature/x', 'p1', 'preview-p1-feature-x', undefined);
  const mine = mockRows.filter(r => r.branch === 'feature/x');
  expect(mine.every(r => r.status === DeploymentStatus.TERMINATED && r.metadata.merged === true)).toBe(true);
  expect(mockRows.find(r => r.id === 'other').status).toBe(DeploymentStatus.DEPLOYED);
});

it('does nothing for a preview that never ran', async () => {
  mockBuilds.mockResolvedValue([]);
  await push(sha('c'), { recordSkipped: true });
  expect((await teardownPreview('p1', 'feature/x')).terminated).toBe(0);
  expect(mockTerminate).not.toHaveBeenCalled();
});
