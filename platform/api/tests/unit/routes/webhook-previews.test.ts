import express from 'express';
import request from 'supertest';
jest.mock('../../../src/lib/build-op', () => {
  class BuildProviderUnavailableError extends Error {}
  return { BuildProviderUnavailableError, buildsEnabled: () => true, queuePushBuilds: jest.fn(async () => 'none') };
});
jest.mock('../../../src/config/database', () => ({ getDb: async () => ({ getRepository: () => ({ findOne: async () => ({ id: 'p', name: 'shop' }) }) }) }));
jest.mock('../../../src/lib/webhook-dedupe', () => ({ webhookDeliveryId: () => null, claimWebhookDelivery: async () => true, releaseWebhookDelivery: jest.fn() }));
jest.mock('../../../src/lib/github-app', () => ({ githubWebhookSecrets: async () => [], verifyHubSignature: () => true, handleInstallationWebhook: jest.fn() }));
jest.mock('../../../src/lib/gitlab-app', () => ({ gitlabWebhookSecrets: async () => [], verifyGitlabTokenAgainst: () => true }));
jest.mock('../../../src/lib/gitlab', () => ({ triggerPipeline: jest.fn() }));
jest.mock('../../../src/lib/k8s', () => ({}));
jest.mock('../../../src/lib/clickup', () => ({ extractTaskId: () => null, postComment: jest.fn(), formatPreviewComment: jest.fn() }));
const mockTeardown = jest.fn(async (..._a: any[]) => ({ terminated: 2 }));
const mockDeployPreview = jest.fn(async (..._a: any[]) => ({ success: true, deployed: true, message: 'Preview deploy triggered' }));
jest.mock('../../../src/lib/preview-push', () => ({ teardownPreview: (...a: any[]) => mockTeardown(...a), deployPreviewPush: (...a: any[]) => mockDeployPreview(...a) }));
import router from '../../../src/routes/webhooks';
const app = express(); app.use(express.json(), router);

const github = (payload: any) => request(app).post('/webhooks/github').set('x-github-event', 'pull_request').send(payload);
const gitlab = (attrs: any) => request(app).post('/webhooks/gitlab').set('x-gitlab-event', 'Merge Request Hook')
  .send({ object_attributes: { iid: 7, title: 'Add cart', source_branch: 'feature/x', last_commit: { id: 'a'.repeat(40) }, ...attrs }, project: { http_url: 'https://gitlab.com/acme/app.git' } });
const pr = (over: any) => ({ pull_request: { number: 3, head: { ref: 'feature/x', sha: 'a'.repeat(40) }, base: { repo: { clone_url: 'https://github.com/acme/app.git' } }, ...over } });

beforeEach(() => jest.clearAllMocks());

it.each([[false], [true]])('removes the preview when a GitHub pull request closes (merged: %s)', async merged => {
  const result = await github({ action: 'closed', ...pr({ merged }) });
  expect(result.status).toBe(200);
  expect(mockTeardown).toHaveBeenCalledWith('p', 'feature/x', { merged });
  expect(result.body).toEqual(expect.objectContaining({ success: true, merged, terminated: 2 }));
});

it.each([['close', false], ['merge', true]])('removes the preview when a GitLab merge request is %sd, never marking it deployed', async (action, merged) => {
  const result = await gitlab({ action });
  expect(mockTeardown).toHaveBeenCalledWith('p', 'feature/x', { merged });
  expect(result.body.merged).toBe(merged);
});

it('ignores a merge request update without new commits', async () => {
  const result = await gitlab({ action: 'update' });
  expect(result.body.message).toContain('without new commits');
  expect(mockDeployPreview).not.toHaveBeenCalled();
});

it('deploys a merge request update that brings new commits', async () => {
  await gitlab({ action: 'update', oldrev: 'b'.repeat(40) });
  expect(mockDeployPreview).toHaveBeenCalledWith({ id: 'p', name: 'shop' }, expect.objectContaining({ provider: 'gitlab', branch: 'feature/x', commitSha: 'a'.repeat(40), recordSkipped: true }));
});
