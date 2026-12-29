import {
  configuredGitlabUrl, integrationValue, invalidateIntegrationsCache, maskSecret, primeIntegrations, publicAuthProviders, resolveIntegrations,
} from '../../../src/lib/integrations';

jest.mock('../../../src/config/database', () => ({
  getDb: jest.fn(),
}));

describe('integrations', () => {
  const { getDb } = require('../../../src/config/database');

  const row = {
    id: 'int-1',
    githubClientId: 'gh-id',
    githubClientSecret: 'gh-secret',
    githubToken: 'ghp_saved',
    githubOrg: 'acme',
    gitlabUrl: 'https://gitlab.example.com',
    gitlabClientId: 'gl-id',
    gitlabClientSecret: 'gl-secret',
    gitlabToken: 'glpat_saved',
    gitlabGroup: 'platform',
    clickupToken: 'pk_saved',
    clickupListId: '123',
    githubLoginEnabled: true,
    gitlabLoginEnabled: true,
  };

  let rowNow: any = row;

  beforeEach(() => {
    jest.clearAllMocks();
    delete process.env.GITHUB_TOKEN;
    delete process.env.GITLAB_TOKEN;
    delete process.env.CLICKUP_API_TOKEN;
    rowNow = row;
    getDb.mockResolvedValue({
      getRepository: () => ({
        find: jest.fn().mockImplementation(async () => [rowNow]),
        save: jest.fn().mockImplementation((d: any) => Promise.resolve(d)),
        create: jest.fn().mockImplementation((d: any) => d),
      }),
    });
  });

  it('masks secrets without exposing the value', () => {
    expect(maskSecret('')).toEqual({ set: false, hint: '' });
    expect(maskSecret('ghp_abcdefghij')).toEqual({ set: true, hint: 'ghp_…ghij' });
  });

  it('resolves DB values over env and reports login ready', async () => {
    process.env.GITHUB_TOKEN = 'env-should-lose';
    const cfg = await resolveIntegrations();
    expect(cfg.githubToken).toBe('ghp_saved');
    expect(cfg.githubLoginEnabled).toBe(true);
    expect(cfg.gitlabLoginEnabled).toBe(true);
    const pub = publicAuthProviders(cfg);
    expect(pub.github).toEqual({ enabled: true, configured: true });
    expect(pub.gitlab.configured).toBe(true);
    expect(pub.gitlab.url).toBe('https://gitlab.example.com');
  });

  it('never copies saved values into process.env', async () => {
    await resolveIntegrations();
    expect(await integrationValue('githubToken')).toBe('ghp_saved');
    expect(process.env.GITHUB_TOKEN).toBeUndefined();
    expect(process.env.GITLAB_TOKEN).toBeUndefined();
    expect(process.env.CLICKUP_API_TOKEN).toBeUndefined();
  });

  it('a cleared setting is gone, not left over from an earlier save', async () => {
    delete process.env.GITHUB_ORG;
    delete process.env.CLICKUP_LIST_ID;
    expect(await integrationValue('githubOrg')).toBe('acme');
    rowNow = { ...row, githubOrg: null, clickupListId: null, githubToken: null, githubClientId: null };
    expect(await integrationValue('githubOrg')).toBe('');
    expect(await integrationValue('clickupListId')).toBe('');
    expect(await integrationValue('githubToken')).toBe('');
    const cfg = await resolveIntegrations();
    expect(cfg.githubOrg).toBe('');
    expect(cfg.githubToken).toBe('');
    expect(cfg.githubClientId).toBe('');
    expect(cfg.githubLoginEnabled).toBe(false);
  });

  it('falls back to the environment the API started with when the setting is cleared', async () => {
    process.env.GITLAB_GROUP = 'from-env';
    try {
      rowNow = { ...row, gitlabGroup: null };
      expect(await integrationValue('gitlabGroup')).toBe('from-env');
    } finally {
      delete process.env.GITLAB_GROUP;
    }
  });

  it('falls back to the environment when the database is unreachable', async () => {
    process.env.GITHUB_TOKEN = 'env-token';
    getDb.mockRejectedValue(new Error('connection refused'));
    expect(await integrationValue('githubToken')).toBe('env-token');
  });

  it('caches the row for at most the TTL and drops it on invalidate', async () => {
    process.env.INTEGRATIONS_CACHE_TTL_MS = '60000';
    try {
      invalidateIntegrationsCache();
      expect(await integrationValue('githubOrg')).toBe('acme');
      rowNow = { ...row, githubOrg: 'renamed' };
      expect(await integrationValue('githubOrg')).toBe('acme');
      invalidateIntegrationsCache();
      expect(await integrationValue('githubOrg')).toBe('renamed');
    } finally {
      process.env.INTEGRATIONS_CACHE_TTL_MS = '0';
      invalidateIntegrationsCache();
    }
  });

  it('URL parsing uses the saved GitLab address once the server primed the cache', async () => {
    process.env.GITLAB_URL = 'https://gitlab.env.example';
    try {
      // Tests run with no cache (TTL 0): the environment.
      expect(configuredGitlabUrl()).toBe('https://gitlab.env.example');
      process.env.INTEGRATIONS_CACHE_TTL_MS = '60000';
      invalidateIntegrationsCache();
      await primeIntegrations();
      expect(configuredGitlabUrl()).toBe('https://gitlab.example.com');
    } finally {
      delete process.env.GITLAB_URL;
      process.env.INTEGRATIONS_CACHE_TTL_MS = '0';
      invalidateIntegrationsCache();
    }
  });

  it('disables login when the row flag is off even if credentials exist', async () => {
    getDb.mockResolvedValue({
      getRepository: () => ({
        find: jest.fn().mockResolvedValue([{ ...row, githubLoginEnabled: false, gitlabLoginEnabled: false }]),
        save: jest.fn(),
        create: jest.fn(),
      }),
    });
    const cfg = await resolveIntegrations();
    expect(cfg.githubLoginEnabled).toBe(false);
    expect(cfg.gitlabLoginEnabled).toBe(false);
  });
});
