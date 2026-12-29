/**
 * GitLab push webhooks: registered when a project is linked to a GitLab repository, idempotently
 * (a hook that already points here is updated, never added twice). All HTTP is mocked.
 */
const mockCreds = jest.fn(async () => ({ apiToken: 'token', secret: 'hook-secret' }));
jest.mock('../../../src/lib/gitlab-app', () => ({ gitlabWebhookCredentials: () => mockCreds() }));
jest.mock('../../../src/lib/github-app', () => ({}));
jest.mock('../../../src/lib/redis', () => ({}));
jest.mock('../../../src/config/database', () => ({ getDb: jest.fn() }));
import { checkGitlabProjectHook, ensureGitlabProjectHook, GitlabHookError, isSameHookUrl, requestGitlabHookSync } from '../../../src/lib/gitlab-webhook';

const REPO = 'https://gitlab.com/acme/shop.git';
const HOOK = 'https://cairn.example.com/api/webhooks/gitlab';
const HOOKS = 'https://gitlab.com/api/v4/projects/acme%2Fshop/hooks';
const json = (status: number, body: unknown) => ({ ok: status >= 200 && status < 300, status, json: async () => body, text: async () => JSON.stringify(body) });

let calls: Array<{ url: string; method: string; body: any }>;
function mockGitlab(existing: any[], answer: (method: string) => any = () => json(201, { id: 9, url: HOOK, push_events: true, merge_requests_events: true })) {
  calls = [];
  global.fetch = jest.fn(async (url: string, init: any = {}) => {
    const method = init.method || 'GET';
    calls.push({ url, method, body: init.body ? JSON.parse(init.body) : undefined });
    if (method === 'GET') return json(200, existing);
    return answer(method);
  }) as any;
}

beforeEach(() => { jest.clearAllMocks(); mockCreds.mockResolvedValue({ apiToken: 'token', secret: 'hook-secret' }); delete process.env.GITLAB_URL; });

it('adds the hook with push and merge request events and the stored secret', async () => {
  mockGitlab([]);
  const result = await ensureGitlabProjectHook(REPO, HOOK);
  expect(result).toEqual(expect.objectContaining({ action: 'created', registered: true, hookId: 9, pushEvents: true, mergeRequestEvents: true }));
  expect(calls[1]).toEqual({ url: HOOKS, method: 'POST', body: expect.objectContaining({ url: HOOK, token: 'hook-secret', push_events: true, merge_requests_events: true }) });
});

it('updates the hook that already points here instead of adding a second one', async () => {
  mockGitlab([{ id: 4, url: 'https://other.example/hook' }, { id: 5, url: `${HOOK}/`, push_events: false }], () => json(200, { id: 5, url: HOOK, push_events: true, merge_requests_events: true }));
  const result = await ensureGitlabProjectHook(REPO, HOOK);
  expect(result.action).toBe('updated');
  expect(calls.map(c => `${c.method} ${c.url}`)).toEqual([`GET ${HOOKS}?per_page=100`, `PUT ${HOOKS}/5`]);
});

it('reports whether the hook exists', async () => {
  mockGitlab([{ id: 5, url: HOOK, push_events: true, merge_requests_events: false }]);
  expect(await checkGitlabProjectHook(REPO, HOOK)).toEqual({ provider: 'gitlab', registered: true, hookId: 5, url: HOOK, pushEvents: true, mergeRequestEvents: false });
  mockGitlab([]);
  expect((await checkGitlabProjectHook(REPO, HOOK)).registered).toBe(false);
});

it('explains what is missing, with a code the portal can show', async () => {
  mockCreds.mockResolvedValueOnce({ apiToken: '', secret: 'hook-secret' });
  await expect(ensureGitlabProjectHook(REPO, HOOK)).rejects.toMatchObject({ code: 'gitlab_hook_not_configured', status: 409 });
  await expect(ensureGitlabProjectHook('https://github.com/acme/shop.git', HOOK)).rejects.toMatchObject({ code: 'gitlab_repository_unsupported' });
  mockGitlab([], () => json(403, { message: '403 Forbidden' }));
  const err = await ensureGitlabProjectHook(REPO, HOOK).catch(e => e);
  expect(err).toBeInstanceOf(GitlabHookError);
  expect(err.code).toBe('gitlab_hook_failed');
  expect(err.message).not.toContain('Forbidden');
});

it('compares hook addresses without case or trailing slash differences', () => {
  expect(isSameHookUrl('https://Cairn.example.com/api/webhooks/gitlab/', HOOK)).toBe(true);
  expect(isSameHookUrl('https://cairn.example.com/api/webhooks/github', HOOK)).toBe(false);
});

it('registers in the background after linking, and reports the result', async () => {
  mockGitlab([]);
  const done = await new Promise<any>(resolve => requestGitlabHookSync({ id: 'p', repositoryUrl: REPO }, HOOK, resolve));
  expect(done).toEqual({ ok: true, action: 'created' });
  const skipped = jest.fn();
  requestGitlabHookSync({ id: 'p', repositoryUrl: 'https://github.com/acme/shop.git' }, HOOK, skipped);
  await new Promise(r => setImmediate(r));
  expect(skipped).not.toHaveBeenCalled();
});

it('sends events to the public API address before the request host', () => {
  const { gitlabHookUrl } = jest.requireActual('../../../src/lib/gitlab-webhook');
  const saved = { api: process.env.API_PUBLIC_URL, domain: process.env.DOMAIN };
  try {
    delete process.env.API_PUBLIC_URL; delete process.env.DOMAIN;
    expect(gitlabHookUrl('10.0.0.1:3000', 'http')).toBe('http://10.0.0.1:3000/api/webhooks/gitlab');
    process.env.DOMAIN = 'cairn.example.com';
    expect(gitlabHookUrl('10.0.0.1:3000', 'http')).toBe('https://cairn.example.com/api/webhooks/gitlab');
    process.env.API_PUBLIC_URL = 'https://api.example.com/';
    expect(gitlabHookUrl('10.0.0.1:3000', 'http')).toBe('https://api.example.com/api/webhooks/gitlab');
  } finally {
    if (saved.api === undefined) delete process.env.API_PUBLIC_URL; else process.env.API_PUBLIC_URL = saved.api;
    if (saved.domain === undefined) delete process.env.DOMAIN; else process.env.DOMAIN = saved.domain;
  }
});
