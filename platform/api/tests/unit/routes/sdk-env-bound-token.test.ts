/**
 * Environment-bound SDK tokens (the platform-managed token in each namespace's cairn-sdk
 * Secret): valid only for their own project AND environment, and refused once the
 * environment is gone. Project-wide tokens keep working for every environment.
 */
jest.mock('@kubernetes/client-node', () => ({
  KubeConfig: jest.fn().mockImplementation(() => ({
    loadFromCluster: jest.fn(), loadFromDefault: jest.fn(), makeApiClient: jest.fn().mockReturnValue({}),
  })),
  CoreV1Api: jest.fn(), AppsV1Api: jest.fn(), NetworkingV1Api: jest.fn(), CustomObjectsApi: jest.fn(),
}));
jest.mock('../../../src/lib/telemetry-processors', () => ({
  processLogs: jest.fn(async () => {}), processApiMetrics: jest.fn(async () => {}), processTelemetryEvent: jest.fn(async () => {}),
}));
jest.mock('../../../src/config/mongoose', () => ({ connectMongo: jest.fn(async () => true) }));
const mockResolveDb = jest.fn(async (..._a: any[]) => ({ postgres: { status: 'error', error: 'x' } }));
jest.mock('../../../src/lib/project-db-ensure', () => ({ resolveProjectDbCredentials: (...a: any[]) => mockResolveDb(...a) }));

const PROJ = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const DEV_ENV = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const BOUND = 'sdk_live_boundtoken0000000000000000000000';
const WIDE = 'sdk_live_widetoken00000000000000000000000';
const creds: Record<string, any> = {
  [BOUND]: { id: 'b', token: BOUND, projectId: PROJ, status: 'active', kind: 'server', environmentId: DEV_ENV, managed: true },
  [WIDE]: { id: 'w', token: WIDE, projectId: PROJ, status: 'active', kind: 'server', environmentId: null, managed: false },
};
let envRow: any = { id: DEV_ENV, projectId: PROJ, name: 'development', isActive: true };
const repos: Record<string, any> = {
  SdkCredential: { findOne: jest.fn(async ({ where }: any) => (creds[where.token] && where.status === 'active' ? { ...creds[where.token] } : null)) },
  Project: { findOne: jest.fn(async ({ where }: any) => (where.id === PROJ ? { id: PROJ, name: 'demo' } : null)) },
  Environment: { findOne: jest.fn(async ({ where }: any) => (envRow && where.id === envRow.id && where.projectId === PROJ ? { ...envRow } : null)), find: jest.fn(async () => []) },
  ProjectConfig: { find: jest.fn(async () => []) },
  Secret: { find: jest.fn(async () => []) },
};
jest.mock('../../../src/config/database', () => ({
  getDb: jest.fn().mockImplementation(async () => ({
    getRepository: (e: any) => repos[typeof e === 'string' ? e : e.name] || { findOne: jest.fn(async () => null), find: jest.fn(async () => []) },
  })),
}));

import express from 'express';
import request from 'supertest';
import sdkRouter from '../../../src/routes/sdk';
import { setRedisClientForTests } from '../../../src/lib/redis';
import { setIngestSigningKeyForTests } from '../../../src/lib/telemetry-tokens';

let app: express.Express;
const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });

beforeAll(() => {
  setIngestSigningKeyForTests('t'.repeat(64));
  setRedisClientForTests(null);
  app = express();
  app.use(express.json());
  app.use('/api', sdkRouter);
});
beforeEach(() => {
  envRow = { id: DEV_ENV, projectId: PROJ, name: 'development', isActive: true };
  mockResolveDb.mockClear();
});

it('refuses another environment on register, config and db-credentials', async () => {
  const reg = await request(app).post('/api/sdk/register').set(bearer(BOUND)).send({ projectName: 'demo', environmentName: 'production' });
  expect(reg.status).toBe(403);
  expect(reg.body.error).toMatch(/environment/);
  expect((await request(app).get(`/api/sdk/config?projectId=${PROJ}&environmentId=production`).set(bearer(BOUND))).status).toBe(403);
  expect((await request(app).get(`/api/sdk/db-credentials?projectId=${PROJ}&environment=production`).set(bearer(BOUND))).status).toBe(403);
  expect(mockResolveDb).not.toHaveBeenCalled();
});

it('serves its own environment, by name or id, and defaults to it', async () => {
  expect((await request(app).get(`/api/sdk/db-credentials?projectId=${PROJ}&environment=development`).set(bearer(BOUND))).status).toBe(200);
  expect(mockResolveDb).toHaveBeenLastCalledWith(PROJ, 'demo', 'development', expect.any(Array));
  expect((await request(app).get(`/api/sdk/db-credentials?projectId=${PROJ}&environment=${DEV_ENV}`).set(bearer(BOUND))).status).toBe(200);
  expect(mockResolveDb).toHaveBeenLastCalledWith(PROJ, 'demo', 'development', expect.any(Array));
  expect((await request(app).get(`/api/sdk/db-credentials?projectId=${PROJ}`).set(bearer(BOUND))).status).toBe(200);
  expect(mockResolveDb).toHaveBeenLastCalledWith(PROJ, 'demo', 'development', expect.any(Array));
  const cfg = await request(app).get(`/api/sdk/config?projectId=${PROJ}&environmentId=${DEV_ENV}`).set(bearer(BOUND));
  expect([401, 403]).not.toContain(cfg.status);
});

it('is rejected once its environment no longer exists', async () => {
  envRow = null;
  const r = await request(app).get(`/api/sdk/config?projectId=${PROJ}`).set(bearer(BOUND));
  expect(r.status).toBe(401);
  expect(r.body.error).toMatch(/environment no longer exists/);
});

it('leaves project-wide tokens valid for every environment', async () => {
  expect((await request(app).get(`/api/sdk/db-credentials?projectId=${PROJ}&environment=production`).set(bearer(WIDE))).status).toBe(200);
  expect(mockResolveDb).toHaveBeenLastCalledWith(PROJ, 'demo', 'production', expect.any(Array));
});
