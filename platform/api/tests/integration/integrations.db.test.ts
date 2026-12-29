/**
 * Settings -> Integrations against real Postgres: changing or clearing a saved value reaches the
 * code that uses it without a restart, on this replica at once and on others within the cache
 * period, and the API never writes saved values into process.env (lib/integration-settings.ts).
 * Same opt-in credentials as migrations.db.test.ts (MIGRATION_TEST_PG_HOST).
 */
jest.mock('@kubernetes/client-node', () => ({
  KubeConfig: jest.fn().mockImplementation(() => ({
    loadFromCluster: jest.fn(),
    loadFromDefault: jest.fn(),
    makeApiClient: jest.fn().mockReturnValue({}),
  })),
  CoreV1Api: jest.fn(),
  AppsV1Api: jest.fn(),
  NetworkingV1Api: jest.fn(),
  CustomObjectsApi: jest.fn(),
  BatchV1Api: jest.fn(),
}));

jest.mock('../../src/middleware/auth', () => {
  const actual = jest.requireActual('../../src/middleware/auth');
  return {
    ...actual,
    expressAuthenticate: (req: any, _res: any, next: any) => {
      req.user = { id: 'devops-1', role: 'devops', roleId: null, email: 'ops@example.test', name: 'Ops' };
      req.humanJwt = true;
      next();
    },
    logAudit: jest.fn(async () => {}),
  };
});

jest.mock('../../src/lib/notify', () => ({ notifyUser: jest.fn(async () => {}) }));

import express from 'express';
import request from 'supertest';
import { DataSource } from 'typeorm';
import { randomUUID } from 'crypto';
import * as database from '../../src/config/database';
import { IntegrationSettings } from '../../src/entities/IntegrationSettings';
import routes from '../../src/routes/settings';
import { resolveIntegrations } from '../../src/lib/integrations';
import {
  configuredGitlabUrl, integrationValue, invalidateIntegrationsCache, primeIntegrations,
} from '../../src/lib/integration-settings';

const enabled = process.env.MIGRATION_TEST_PG_HOST;
const ENV_KEYS = [
  'GITHUB_TOKEN', 'GITHUB_ORG', 'GITLAB_TOKEN', 'GITLAB_GROUP', 'GITLAB_URL', 'CLICKUP_API_TOKEN', 'CLICKUP_LIST_ID',
  'GITHUB_CLIENT_ID', 'GITHUB_CLIENT_SECRET', 'GITLAB_CLIENT_ID', 'GITLAB_CLIENT_SECRET', 'INTEGRATIONS_CACHE_TTL_MS',
];

(enabled ? describe : describe.skip)('integration settings real Postgres', () => {
  let db: DataSource; let admin: DataSource;
  const schema = `integrations_test_${randomUUID().replace(/-/g, '')}`;
  const conn = {
    type: 'postgres' as const, host: enabled, port: Number(process.env.MIGRATION_TEST_PG_PORT || 5432),
    username: process.env.MIGRATION_TEST_PG_USER || 'postgres', password: process.env.MIGRATION_TEST_PG_PASSWORD || 'postgres',
    database: 'postgres',
  };
  const saved: Record<string, string | undefined> = {};

  const app = () => {
    const a = express();
    a.use(express.json());
    a.use('/api', routes);
    return a;
  };
  const put = (body: Record<string, unknown>) => request(app()).put('/api/settings/integrations').send(body);
  const envSnapshot = () => JSON.stringify(Object.keys(process.env).sort().map((k) => [k, process.env[k]]));

  beforeAll(async () => {
    for (const k of ENV_KEYS) { saved[k] = process.env[k]; delete process.env[k]; }
    // The environment the API booted with: the fallback when nothing is saved.
    process.env.GITHUB_TOKEN = 'boot-github-token';
    process.env.GITLAB_URL = 'https://gitlab.boot.example';
    // A real cache period, so the test shows a save on this replica skips it.
    process.env.INTEGRATIONS_CACHE_TTL_MS = '10000';
    admin = await new DataSource(conn).initialize();
    await admin.query(`CREATE SCHEMA "${schema}"`);
    db = await new DataSource({
      ...conn, schema, entities: [IntegrationSettings], synchronize: true,
      extra: { options: `-c search_path=${schema},public` },
    }).initialize();
    jest.spyOn(database, 'getDb').mockResolvedValue(db);
  }, 60_000);

  afterAll(async () => {
    jest.restoreAllMocks();
    for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
    invalidateIntegrationsCache();
    if (db?.isInitialized) await db.destroy();
    if (admin?.isInitialized) { await admin.query(`DROP SCHEMA "${schema}" CASCADE`); await admin.destroy(); }
  });

  beforeEach(async () => {
    await db.getRepository(IntegrationSettings).clear();
    invalidateIntegrationsCache();
  });

  it('falls back to the boot environment when nothing is saved', async () => {
    expect(await integrationValue('githubToken')).toBe('boot-github-token');
    expect(await integrationValue('clickupListId')).toBe('');
    expect((await resolveIntegrations()).gitlabUrl).toBe('https://gitlab.boot.example');
  });

  it('a save reaches the code that uses it at once, without touching process.env', async () => {
    const before = envSnapshot();
    expect(await integrationValue('githubToken')).toBe('boot-github-token'); // primes the cache
    const r = await put({ githubToken: 'saved-github-token', clickupListId: 'list-42', gitlabUrl: 'https://git.saved.example/' });
    expect(r.status).toBe(200);
    expect(await integrationValue('githubToken')).toBe('saved-github-token');
    expect(await integrationValue('clickupListId')).toBe('list-42');
    const resolved = await resolveIntegrations();
    expect(resolved.githubToken).toBe('saved-github-token');
    expect(resolved.gitlabUrl).toBe('https://git.saved.example');
    await primeIntegrations();
    expect(configuredGitlabUrl()).toBe('https://git.saved.example');
    expect(envSnapshot()).toBe(before);
    expect(process.env.GITHUB_TOKEN).toBe('boot-github-token');
  });

  it('clearing a saved secret falls back to the boot environment, not the old value', async () => {
    await put({ githubToken: 'saved-github-token', gitlabToken: 'saved-gitlab-token' }).expect(200);
    expect(await integrationValue('gitlabToken')).toBe('saved-gitlab-token');
    const before = envSnapshot();
    await put({ githubToken: null, gitlabToken: null }).expect(200);
    expect(await integrationValue('githubToken')).toBe('boot-github-token');
    expect(await integrationValue('gitlabToken')).toBe('');
    const row = (await db.getRepository(IntegrationSettings).find())[0];
    expect(row.githubToken).toBeNull();
    expect(row.gitlabToken).toBeNull();
    expect(envSnapshot()).toBe(before);
  });

  it('an empty secret keeps the saved one; an empty text setting clears it', async () => {
    await put({ clickupToken: 'saved-clickup', clickupListId: 'list-1' }).expect(200);
    await put({ clickupToken: '', clickupListId: '' }).expect(200);
    expect(await integrationValue('clickupToken')).toBe('saved-clickup');
    expect(await integrationValue('clickupListId')).toBe('');
  });

  it('GET shows saved secrets masked and reflects a clear', async () => {
    await put({ githubToken: 'saved-github-token-123456' }).expect(200);
    let get = await request(app()).get('/api/settings/integrations').expect(200);
    expect(JSON.stringify(get.body)).not.toContain('saved-github-token-123456');
    expect(get.body.resolved.githubToken).toBe(true);
    await put({ githubToken: null }).expect(200);
    get = await request(app()).get('/api/settings/integrations').expect(200);
    expect(get.body.githubToken).toMatchObject({ set: false });
    // Still resolved: the boot environment has a token.
    expect(get.body.resolved.githubToken).toBe(true);
  });

  it("another replica's save is seen within the cache period, without a restart", async () => {
    process.env.INTEGRATIONS_CACHE_TTL_MS = '200';
    try {
      await put({ githubOrg: 'org-one' }).expect(200);
      expect(await integrationValue('githubOrg')).toBe('org-one');
      // Another replica saves straight to the shared database (no invalidation reaches us).
      await db.query(`UPDATE "${schema}".integration_settings SET github_org = 'org-two'`);
      await new Promise((r) => setTimeout(r, 300));
      expect(await integrationValue('githubOrg')).toBe('org-two');
      await db.query(`UPDATE "${schema}".integration_settings SET github_org = NULL`);
      await new Promise((r) => setTimeout(r, 300));
      expect(await integrationValue('githubOrg')).toBe('');
    } finally {
      process.env.INTEGRATIONS_CACHE_TTL_MS = '10000';
    }
  });
});
