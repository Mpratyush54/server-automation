import express from 'express';
import request from 'supertest';
const mockPush = jest.fn(async (..._args: any[]): Promise<string> => 'queued');
const mockClaim = jest.fn(async () => true);
const mockVerify = jest.fn(async () => true);
const mockBuildsEnabled = jest.fn(() => false);
const mockEnvironments = jest.fn(async (): Promise<any[]> => []);
const mockSave = jest.fn(async (row: any) => row);
jest.mock('../../../src/lib/build-op', () => {
  class BuildProviderUnavailableError extends Error {}
  return { BuildProviderUnavailableError, buildsEnabled: () => mockBuildsEnabled(), queuePushBuilds: (...args: any[]) => mockPush(...args) };
});
const mockRelease = jest.fn();
const mockFindProject = jest.fn(async (..._a: any[]): Promise<any> => ({ id: 'p' }));
jest.mock('../../../src/config/database', () => ({ getDb: async () => ({ getRepository: (entity: any) => ({
  findOne: (...a: any[]) => mockFindProject(...a),
  find: async () => (entity?.name === 'Environment' ? mockEnvironments() : []),
  create: (row: any) => ({ ...row, entity: entity?.name }),
  save: (row: any) => mockSave(row),
}) }) }));
jest.mock('../../../src/lib/webhook-dedupe', () => ({
  webhookDeliveryId: () => 'delivery', claimWebhookDelivery: () => mockClaim(), releaseWebhookDelivery: (...a: any[]) => mockRelease(...a),
}));
jest.mock('../../../src/lib/github-app', () => ({ githubWebhookSecrets: async () => [], verifyHubSignature: () => mockVerify(), handleInstallationWebhook: jest.fn() }));
jest.mock('../../../src/lib/gitlab-app', () => ({ gitlabWebhookSecrets: async () => [], verifyGitlabTokenAgainst: () => mockVerify() }));
jest.mock('../../../src/lib/k8s', () => ({ deployK8sPreview: jest.fn(), terminateK8sPreview: jest.fn(), previewResourceName: () => 'preview-name', previewNamespace: () => 'preview-ns' }));
jest.mock('../../../src/lib/gitlab', () => ({ triggerPipeline: jest.fn() }));
jest.mock('../../../src/lib/clickup', () => ({ extractTaskId: () => null, postComment: jest.fn(), formatPreviewComment: jest.fn() }));
import router from '../../../src/routes/webhooks';
const app = express(); app.use(express.json(), router);
beforeEach(() => { jest.clearAllMocks(); jest.spyOn(console, 'log').mockImplementation(() => {}); mockBuildsEnabled.mockReturnValue(false); mockEnvironments.mockResolvedValue([]); mockFindProject.mockResolvedValue({ id: 'p' }); mockClaim.mockResolvedValue(true); mockVerify.mockResolvedValue(true); mockPush.mockResolvedValue('queued'); });

it.each(['github', 'gitlab'])('routes authenticated %s pushes to source builds before the legacy deploy flow', async provider => {
  const event = provider === 'github' ? 'push' : 'Push Hook';
  const result = await request(app).post(`/webhooks/${provider}`).set(provider === 'github' ? 'x-github-event' : 'x-gitlab-event', event)
    .send({ ref: 'refs/heads/release/app', after: 'a'.repeat(40), repository: { clone_url: 'https://github.com/acme/app.git' }, project: { http_url: 'https://gitlab.com/acme/app.git' } });
  expect(result.status).toBe(200); expect(result.body.message).toBe('Source build queued');
  expect(mockPush).toHaveBeenCalledWith({ id: 'p' }, 'release/app', 'a'.repeat(40));
});
it('does not queue unauthenticated or duplicate deliveries', async () => {
  mockVerify.mockResolvedValueOnce(false);
  expect((await request(app).post('/webhooks/github').set('x-github-event', 'push').send({})).status).toBe(401);
  expect(mockClaim).not.toHaveBeenCalled();
  mockClaim.mockResolvedValueOnce(false);
  const result = await request(app).post('/webhooks/github').set('x-github-event', 'push').send({});
  expect(result.body.duplicate).toBe(true); expect(mockPush).not.toHaveBeenCalled();
});
it.each([
  ['github', 'push', { ref: 'refs/heads/main', deleted: true, repository: { clone_url: 'https://github.com/acme/app.git' } }],
  ['github', 'push', { ref: 'refs/tags/v1', after: 'a'.repeat(40), repository: { clone_url: 'https://github.com/acme/app.git' } }],
  ['gitlab', 'Push Hook', { ref: 'refs/heads/main', after: '0'.repeat(40), project: { http_url: 'https://gitlab.com/acme/app.git' } }],
])('ignores deleted branches and non-branch refs (%s)', async (provider, event, payload) => {
  const result = await request(app).post(`/webhooks/${provider}`).set(provider === 'github' ? 'x-github-event' : 'x-gitlab-event', event as string).send(payload);
  expect(result.status).toBe(200); expect(result.body.message).toBe('Ref ignored'); expect(mockPush).not.toHaveBeenCalled();
});

it.each(['github', 'gitlab'])('rejects a %s push whose SHA is not on the linked branch without running the legacy flow', async provider => {
  mockPush.mockResolvedValueOnce('rejected');
  const { triggerPipeline } = jest.requireMock('../../../src/lib/gitlab');
  const event = provider === 'github' ? 'push' : 'Push Hook';
  const result = await request(app).post(`/webhooks/${provider}`).set(provider === 'github' ? 'x-github-event' : 'x-gitlab-event', event)
    .send({ ref: 'refs/heads/main', after: 'f'.repeat(40), repository: { clone_url: 'https://github.com/acme/app.git' }, project: { http_url: 'https://gitlab.com/acme/app.git' } });
  expect(result.status).toBe(200);
  expect(result.body).toEqual({ success: false, message: 'Source build rejected: commit is not on the linked branch' });
  expect(triggerPipeline).not.toHaveBeenCalled();
});

it('reports a full project build queue', async () => {
  mockPush.mockResolvedValueOnce('limited');
  const result = await request(app).post('/webhooks/github').set('x-github-event', 'push')
    .send({ ref: 'refs/heads/main', after: 'a'.repeat(40), repository: { clone_url: 'https://github.com/acme/app.git' } });
  expect(result.body.success).toBe(false); expect(result.body.message).toContain('queue is full');
});

it.each([
  ['github', 'push', { repository: { clone_url: 'https://GitHub.com/Acme/App.git' } }],
  ['gitlab', 'Push Hook', { project: { http_url: 'https://gitlab.com/Acme/App/' } }],
])('routes %s pushes by the normalised repository among active projects', async (provider, event, repo) => {
  await request(app).post(`/webhooks/${provider}`).set(provider === 'github' ? 'x-github-event' : 'x-gitlab-event', event as string)
    .send({ ref: 'refs/heads/main', after: 'a'.repeat(40), ...(repo as object) });
  const host = provider === 'github' ? 'github.com' : 'gitlab.com';
  expect(mockFindProject).toHaveBeenCalledWith({ where: { repositoryKey: `${host}/acme/app`, isActive: true } });
});

it('does not build for a repository that is not approved', async () => {
  mockPush.mockResolvedValueOnce('unapproved');
  const result = await request(app).post('/webhooks/github').set('x-github-event', 'push')
    .send({ ref: 'refs/heads/main', after: 'a'.repeat(40), repository: { clone_url: 'https://github.com/acme/app.git' } });
  expect(result.status).toBe(200); expect(result.body).toEqual({ success: false, message: expect.stringContaining('has not approved this repository') });
});

it.each(['github', 'gitlab'])('answers 503 and releases the %s delivery when the provider cannot confirm the commit', async provider => {
  const { BuildProviderUnavailableError } = jest.requireMock('../../../src/lib/build-op');
  mockPush.mockRejectedValueOnce(new BuildProviderUnavailableError('retry'));
  const result = await request(app).post(`/webhooks/${provider}`).set(provider === 'github' ? 'x-github-event' : 'x-gitlab-event', provider === 'github' ? 'push' : 'Push Hook')
    .send({ ref: 'refs/heads/main', after: 'a'.repeat(40), repository: { clone_url: 'https://github.com/acme/app.git' }, project: { http_url: 'https://gitlab.com/acme/app.git' } });
  expect(result.status).toBe(503);
  await new Promise(resolve => setImmediate(resolve));
  expect(mockRelease).toHaveBeenCalledWith(provider, 'delivery');
});

it('reports a push of a commit that is no longer the branch head as skipped', async () => {
  mockPush.mockResolvedValueOnce('superseded');
  const result = await request(app).post('/webhooks/github').set('x-github-event', 'push')
    .send({ ref: 'refs/heads/main', after: 'a'.repeat(40), repository: { clone_url: 'https://github.com/acme/app.git' } });
  expect(result.status).toBe(200); expect(result.body.message).toContain('a newer commit exists');
});

describe('pushes no build picks up (bug: Pending deployments that never run)', () => {
  const push = (provider: string, branch = 'main') => request(app).post(`/webhooks/${provider}`)
    .set(provider === 'github' ? 'x-github-event' : 'x-gitlab-event', provider === 'github' ? 'push' : 'Push Hook')
    .send({ ref: `refs/heads/${branch}`, after: 'a'.repeat(40), repository: { clone_url: 'https://github.com/acme/app.git' }, project: { http_url: 'https://gitlab.com/acme/app.git' } });

  it.each(['github', 'gitlab'])('creates no deployment for a %s push to main while builds are off', async provider => {
    mockPush.mockResolvedValueOnce('none');
    const result = await push(provider);
    expect(result.status).toBe(200);
    expect(result.body).toEqual({ success: true, deployed: false, message: 'Push received, not deployed: builds are turned off on this server' });
    const saved = mockSave.mock.calls.map(c => c[0]);
    expect(saved.filter(r => r.entity === 'Deployment')).toHaveLength(0);
    expect(saved).toEqual([expect.objectContaining({ entity: 'AuditLog', action: 'webhook.push_ignored', targetId: 'p',
      metadata: expect.objectContaining({ provider, branch: 'main', reason: 'builds are turned off on this server' }) })]);
  });

  it('names the deploy branch when a push to main does not match it', async () => {
    mockPush.mockResolvedValueOnce('none');
    mockBuildsEnabled.mockReturnValue(true);
    mockEnvironments.mockResolvedValue([{ isActive: true, buildOnPush: true, buildBranch: 'production' }]);
    const result = await push('github');
    expect(result.body.deployed).toBe(false);
    expect(result.body.message).toBe('Push received, not deployed: branch "main" is not a deploy branch (deploy branches: production)');
    expect(mockSave.mock.calls.map(c => c[0]).filter(r => r.entity === 'Deployment')).toHaveLength(0);
  });

  it('still answers when the audit log cannot be written', async () => {
    mockPush.mockResolvedValueOnce('none');
    mockSave.mockRejectedValueOnce(new Error('db down'));
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    const result = await push('github');
    expect(result.status).toBe(200); expect(result.body.deployed).toBe(false);
  });
});

it.each([
  ['github', 'push', { ref: 'refs/heads/feature/x', after: 'a'.repeat(40), repository: { clone_url: 'https://github.com/acme/app.git' } }],
  ['gitlab', 'Push Hook', { ref: 'refs/heads/feature/x', after: 'a'.repeat(40), project: { http_url: 'https://gitlab.com/acme/app.git' } }],
  ['github', 'pull_request', { action: 'opened', pull_request: { number: 3, head: { ref: 'feature/x', sha: 'a'.repeat(40) }, base: { repo: { clone_url: 'https://github.com/acme/app.git' } } } }],
  ['gitlab', 'Merge Request Hook', { object_attributes: { action: 'open', iid: 3, source_branch: 'feature/x', last_commit: { id: 'a'.repeat(40) } }, project: { http_url: 'https://gitlab.com/acme/app.git' } }],
])('a %s %s preview with no built image is skipped with a reason, never deployed', async (provider, event, payload) => {
  mockPush.mockResolvedValue('none');
  const { deployK8sPreview } = jest.requireMock('../../../src/lib/k8s');
  const result = await request(app).post(`/webhooks/${provider}`).set(provider === 'github' ? 'x-github-event' : 'x-gitlab-event', event as string).send(payload);
  expect(result.status).toBe(200);
  expect(result.body).toEqual(expect.objectContaining({ success: true, deployed: false }));
  expect(result.body.message).toContain('preview not deployed');
  expect(deployK8sPreview).not.toHaveBeenCalled();
  // No deployment marked Building/Deployed for an image that does not exist.
  expect(mockSave.mock.calls.map(c => c[0]).filter((r: any) => r.entity === 'Deployment' && r.status !== 'terminated')).toEqual([]);
});
