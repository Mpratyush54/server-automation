/**
 * Branch previews from webhooks run only images Cairn built for the branch. They used to deploy
 * `<project>:<branch>`, an image nothing built, and mark the preview Deployed while the pod sat
 * in ImagePullBackOff.
 */
const mockBuilds = jest.fn(async (..._a: any[]): Promise<any[]> => []);
const mockSaved: any[] = [];
jest.mock('../../../src/config/database', () => ({ getDb: async () => ({ getRepository: (entity: any) => ({
  find: (...a: any[]) => (entity?.name === 'Build' ? mockBuilds(...a) : []),
  create: (row: any) => ({ ...row }),
  save: async (row: any) => { mockSaved.push({ ...row }); return row; },
}) }) }));
const mockDeploy = jest.fn(async (..._a: any[]) => true);
jest.mock('../../../src/lib/k8s', () => ({
  deployK8sPreview: (...a: any[]) => mockDeploy(...a),
  previewResourceName: (id: string, branch: string) => `preview-${id}-${branch.replace(/\W/g, '-')}`,
  previewNamespace: (id: string) => `ns-${id}`,
}));
const mockIgnored = jest.fn(async (..._a: any[]) => undefined);
jest.mock('../../../src/lib/push-decision', () => ({ recordIgnoredPush: (...a: any[]) => mockIgnored(...a) }));

import { DeploymentStatus } from '../../../src/entities/Deployment';
import { builtImageRef, deployPreviewPush, previewSkipReason } from '../../../src/lib/preview-push';

const project: any = { id: 'p1', name: 'shop' };
const build = (over: any = {}) => ({ id: 'b1', commitSha: 'c'.repeat(40), imageTag: 'registry.local:5000/p-p1/e-e1:' + 'c'.repeat(40), imageDigest: 'sha256:abc', prunedAt: null, ...over });

beforeEach(() => { jest.clearAllMocks(); mockSaved.length = 0; mockBuilds.mockResolvedValue([]); mockDeploy.mockResolvedValue(true); });

it('skips a push when no image was built for the branch, and says why', async () => {
  const result = await deployPreviewPush(project, { provider: 'github', branch: 'feature/x', commitSha: 'a'.repeat(40), buildsEnabled: false });
  expect(result).toEqual(expect.objectContaining({ success: true, deployed: false }));
  expect(result.message).toContain('source builds are turned off');
  expect(mockDeploy).not.toHaveBeenCalled();
  expect(mockIgnored).toHaveBeenCalledWith(project, 'github', 'feature/x', 'a'.repeat(40), expect.stringContaining('preview not deployed'));
  // Plain pushes only write the audit log (no deployment row per branch push).
  expect(mockSaved).toHaveLength(0);
});

it('records a Skipped deployment for a pull request that cannot get a preview', async () => {
  const result = await deployPreviewPush(project, { provider: 'gitlab', branch: 'feature/x', commitSha: 'a'.repeat(40), buildsEnabled: true, metadata: { mrNumber: 4 }, recordSkipped: true });
  expect(result.deployed).toBe(false);
  expect(result.message).toContain('no image has been built for branch "feature/x"');
  expect(mockSaved).toHaveLength(1);
  expect(mockSaved[0]).toEqual(expect.objectContaining({ status: DeploymentStatus.TERMINATED, previewUrl: null, imageTag: '' }));
  expect(mockSaved[0].metadata).toEqual(expect.objectContaining({ neverRan: true, skipped: true, mrNumber: 4, skippedReason: expect.stringContaining('Preview not deployed') }));
  expect(mockDeploy).not.toHaveBeenCalled();
});

it('deploys the last image built for the branch by digest, with the pull credential', async () => {
  mockBuilds.mockResolvedValue([build({ id: 'pruned', prunedAt: new Date() }), build()]);
  const result = await deployPreviewPush(project, { provider: 'github', branch: 'feature/x', commitSha: 'd'.repeat(40), buildsEnabled: true, metadata: { prNumber: 9 } });
  expect(result).toEqual(expect.objectContaining({ success: true, deployed: true }));
  expect(result.previewUrl).toMatch(/\.preview\./);
  expect(mockDeploy).toHaveBeenCalledWith('shop', 'feature/x', 'registry.local:5000/p-p1/e-e1@sha256:abc', 'p1', 'c'.repeat(12), { pullSecret: true });
  const last = mockSaved[mockSaved.length - 1];
  expect(last.status).toBe(DeploymentStatus.DEPLOYED);
  // Terminate and decay need the recorded resource name.
  expect(last.metadata).toEqual(expect.objectContaining({ previewResourceName: 'preview-p1-feature-x', prNumber: 9, buildId: 'b1' }));
  expect(last.metadata.note).toContain('last image built');
  expect(mockBuilds).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ projectId: 'p1', branch: 'feature/x', status: 'succeeded' }) }));
});

it('marks the deployment failed with a message when the workload cannot be applied', async () => {
  mockBuilds.mockResolvedValue([build()]);
  mockDeploy.mockResolvedValue(false);
  const result = await deployPreviewPush(project, { provider: 'github', branch: 'feature/x', commitSha: 'c'.repeat(40), buildsEnabled: true });
  expect(result.success).toBe(false);
  const last = mockSaved[mockSaved.length - 1];
  expect(last.status).toBe(DeploymentStatus.FAILED);
  expect(last.metadata.error).toContain('ns-p1');
});

it('builds digest references and explains skips', () => {
  expect(builtImageRef({ imageTag: 'reg:5000/a/b:tag', imageDigest: 'sha256:1' })).toBe('reg:5000/a/b@sha256:1');
  expect(builtImageRef({ imageTag: 'reg:5000/a/b', imageDigest: 'sha256:1' })).toBe('reg:5000/a/b@sha256:1');
  expect(builtImageRef({ imageTag: 'reg/a:tag', imageDigest: null })).toBeNull();
  expect(previewSkipReason(true, 'x')).toContain('no environment builds this branch');
});
