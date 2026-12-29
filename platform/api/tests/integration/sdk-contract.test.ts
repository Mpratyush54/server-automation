/**
 * SDK -> API contract. Every request body here is produced by the SDK's own code (sdk-node's
 * client, logger, metrics and heartbeat; the browser SDKs' metrics batcher and crash event
 * builder), posted to the real Express routes with an SDK token, and checked for a 2xx answer
 * and the write it should cause. Only storage (Mongo models, the Postgres repositories and the
 * error-issue writer) is replaced, so a field the API stopped accepting fails here.
 *
 * Module resolution: SDK sources are imported by relative path. sdk-node's own dependencies
 * (axios, pg, ...) resolve from sdk-node/node_modules (CI installs them for this job); the
 * browser SDK files used here (api-metrics.ts, crash-event.ts) import nothing.
 */
process.env.TELEMETRY_QUEUE = 'off'; // process inline, so the write is visible when the request returns

jest.mock('@kubernetes/client-node', () => ({
  KubeConfig: class { loadFromDefault() {} makeApiClient() { return {}; } },
  CustomObjectsApi: class {},
}));
jest.mock('../../src/lib/k8s', () => ({
  checkK8sConnection: jest.fn().mockResolvedValue(true),
  getK8sNodes: jest.fn().mockResolvedValue([]),
  getK8sNodeMetrics: jest.fn().mockResolvedValue({ metricsAvailable: false, nodes: [] }),
  getK8sNamespaces: jest.fn().mockResolvedValue([]),
  getK8sPods: jest.fn().mockResolvedValue([]),
  getPodLogs: jest.fn().mockResolvedValue(''),
  deletePod: jest.fn().mockResolvedValue(true),
  updateArgoCDApp: jest.fn().mockResolvedValue(true),
}));
jest.mock('../../src/lib/lokilog', () => ({ forwardToLoki: jest.fn().mockResolvedValue(true) }));
jest.mock('../../src/config/mongoose', () => ({ connectMongo: jest.fn().mockResolvedValue(true) }));

/** Everything the routes wrote, by store. */
const mockWrites = {
  logs: [] as any[],
  apiMetrics: [] as any[],
  metricsRaw: [] as any[],
  errorDocs: [] as any[],
  errorEvents: [] as any[],
  repos: {} as Record<string, any[]>,
};

jest.mock('../../src/schemas/Log', () => ({
  LogModel: { insertMany: jest.fn(async (docs: any[]) => { mockWrites.logs.push(...docs); return docs; }) },
}));
jest.mock('../../src/schemas/ApiMetric', () => ({
  ApiMetricModel: { insertMany: jest.fn(async (docs: any[]) => { mockWrites.apiMetrics.push(...docs); return docs; }) },
}));
jest.mock('../../src/schemas/MetricsRaw', () => ({
  MetricsRawModel: {
    create: jest.fn(async (doc: any) => { mockWrites.metricsRaw.push(doc); return doc; }),
    insertMany: jest.fn(async (docs: any[]) => { mockWrites.metricsRaw.push(...docs); return docs; }),
  },
}));
jest.mock('../../src/schemas/ErrorDoc', () => ({
  ErrorDocModel: { findOneAndUpdate: jest.fn(async (filter: any) => { mockWrites.errorDocs.push(filter); return {}; }) },
}));
jest.mock('../../src/schemas/BugReport', () => ({ BugReportModel: { create: jest.fn().mockResolvedValue({ _id: 'b1' }) } }));
jest.mock('../../src/schemas/SdkEvent', () => ({ SdkEventModel: { create: jest.fn().mockResolvedValue({}) } }));
jest.mock('../../src/schemas/FeatureFlag', () => ({
  FeatureFlagModel: { find: jest.fn().mockResolvedValue([]), findOne: jest.fn().mockResolvedValue(null) },
}));

// Error events are validated by the real route; the Postgres issue writer is replaced.
jest.mock('../../src/lib/error-tracking', () => ({
  ...jest.requireActual('../../src/lib/error-tracking'),
  processErrorEvent: jest.fn(async (payload: any) => { mockWrites.errorEvents.push(payload); }),
}));

const mockIds = {
  project: '5d1f3c2a-7b4e-4c6d-9a8b-0e1f2a3b4c5d',
  projectName: 'contract-shop',
  registration: '6e2a4d3b-8c5f-4d7e-8b9c-1f2a3b4c5d6e',
  serverToken: 'sdk_live_contract_server_0000000001',
  browserToken: 'sdk_live_contract_browser_000000001',
};

/** A tiny in-memory repository: findOne/find match plain `where` fields; save upserts and records. */
function mockRepo(name: string, rows: any[]) {
  const matches = (row: any, where: any) => !where || Object.entries(where).every(([k, v]) =>
    v === null || typeof v !== 'object' ? row[k] === v : true);
  const record = (row: any) => { (mockWrites.repos[name] ||= []).push({ ...row }); };
  return {
    findOne: async ({ where }: any = {}) => rows.find((r) => matches(r, where)) || null,
    find: async ({ where }: any = {}) => rows.filter((r) => matches(r, where)),
    findOneBy: async (where: any) => rows.find((r) => matches(r, where)) || null,
    count: async () => rows.length,
    create: (data: any) => ({ ...data }),
    save: async (row: any) => {
      if (!row.id) row.id = `${name}-${rows.length + 1}`;
      const i = rows.findIndex((r) => r.id === row.id);
      if (i >= 0) rows[i] = row; else rows.push(row);
      record(row);
      return row;
    },
    update: async () => ({ affected: 1 }),
    insert: async () => ({ identifiers: [] }),
    delete: async () => ({ affected: 0 }),
  };
}

const mockTables: Record<string, any[]> = {
  SdkCredential: [
    { id: 'c1', projectId: mockIds.project, name: 'server', token: mockIds.serverToken, status: 'active', kind: 'server', environmentId: null },
    { id: 'c2', projectId: mockIds.project, name: 'browser', token: mockIds.browserToken, status: 'active', kind: 'browser', environmentId: null },
  ],
  Project: [{ id: mockIds.project, name: mockIds.projectName, stack: 'nodejs', isActive: true, deletedAt: null }],
  ServiceRegistration: [{ id: mockIds.registration, projectId: mockIds.project, serviceName: mockIds.projectName, status: 'offline', lastSeen: null }],
  DbConnection: [],
};
const mockDs = {
  getRepository: (entity: any) => {
    const name = typeof entity === 'string' ? entity : entity?.name;
    return mockRepo(name, (mockTables[name] ||= []));
  },
  query: async () => [],
  transaction: async (fn: any) => fn(mockDs),
};
jest.mock('../../src/config/database', () => ({ getDb: jest.fn(async () => mockDs) }));

// Registration and config loading are covered by sdk-api.test.ts; here they only hand the
// client the ids a real server would.
jest.mock('../../../../sdk-node/src/registration', () => ({
  RegistrationClient: class {
    async register() { return { id: mockIds.registration, projectId: mockIds.project }; }
    async deregister() { return undefined; }
    async getDbCredentials() { return {}; }
  },
}));
jest.mock('../../../../sdk-node/src/config', () => ({
  ConfigClient: class {
    configure() {}
    async loadAll() {}
    warnEnvConflicts() {}
    get(_key: string, fallback?: unknown) { return fallback; }
    startBackgroundRefresh() {}
    stopBackgroundRefresh() {}
    setFallbacks() {}
  },
}));

import express from 'express';
import { Server } from 'http';
import request from 'supertest';
import apiRouter from '../../src/routes/api';
import { PlatformClient } from '../../../../sdk-node/src/client';
import { PostgresManager } from '../../../../sdk-node/src/db/postgres';
import * as reactMetrics from '../../../../sdk-react/src/api-metrics';
import * as angularMetrics from '../../../../sdk-angular/src/api-metrics';
import { crashErrorEvent as reactCrashEvent } from '../../../../sdk-react/src/crash-event';
import { crashErrorEvent as angularCrashEvent } from '../../../../sdk-angular/src/crash-event';

type Seen = { url: string; status: number; body?: unknown };
const lastOf = <T>(list: T[]): T => list[list.length - 1];

describe('SDK -> API telemetry contract', () => {
  let app: express.Express;
  let server: Server;
  let base: string;

  beforeAll((done) => {
    app = express();
    app.use(express.json({ limit: '2mb' }));
    app.use('/api', apiRouter);
    server = app.listen(0, () => {
      base = `http://127.0.0.1:${(server.address() as any).port}`;
      done();
    });
  });
  afterAll((done) => { server.close(() => done()); });

  describe('sdk-node', () => {
    const sdk = new PlatformClient();
    const seen: Seen[] = [];
    let heartbeatTick: (() => Promise<void>) | undefined;
    const last = (path: string) => [...seen].reverse().find((s) => s.url.endsWith(path));

    beforeAll(async () => {
      (sdk as any).http.interceptors.response.use(
        (r: any) => { seen.push({ url: r.config.url, status: r.status, body: r.data }); return r; },
        (e: any) => { seen.push({ url: e.config?.url, status: e.response?.status ?? 0, body: e.response?.data }); return Promise.reject(e); },
      );
      // Keep the 15 s heartbeat callback so the test can run it on demand.
      const realSetInterval = global.setInterval;
      const spy = jest.spyOn(global, 'setInterval').mockImplementation(((fn: any, ms?: number, ...rest: any[]) => {
        if (ms === 15000) { heartbeatTick = fn; return realSetInterval(() => undefined, 2 ** 30); }
        return realSetInterval(fn, ms, ...rest);
      }) as any);
      try {
        await sdk.init({
          projectName: mockIds.projectName,
          environmentName: 'production',
          platformUrl: base,
          sdkToken: mockIds.serverToken,
          version: '1.4.2',
          databases: [],
        });
      } finally {
        spy.mockRestore();
      }
    });

    afterAll(async () => {
      sdk.db.postgres = undefined;
      await sdk.shutdown();
    });

    it('heartbeat: accepted and marks the service online', async () => {
      expect(heartbeatTick).toBeDefined();
      await heartbeatTick!();
      expect(last('/api/sdk/heartbeat')).toMatchObject({ status: 200 });
      const raw = lastOf(mockWrites.metricsRaw);
      expect(raw).toMatchObject({ projectId: mockIds.project, registrationId: mockIds.registration, environment: 'production' });
      expect(mockTables.ServiceRegistration[0]).toMatchObject({ status: 'online' });
    });

    it('db: pool health in the heartbeat is saved per database', async () => {
      const pg = new PostgresManager({});
      Object.assign(pg as any, { connected: true, pool: { totalCount: 10, idleCount: 8 } });
      sdk.db.postgres = pg;
      try {
        await heartbeatTick!();
      } finally {
        sdk.db.postgres = undefined;
      }
      expect(last('/api/sdk/heartbeat')).toMatchObject({ status: 200 });
      expect(lastOf(mockWrites.metricsRaw).dbHealth).toEqual({ postgres: { status: 'connected', activeCount: 2, idleCount: 8 } });
      expect(mockTables.DbConnection).toEqual([
        expect.objectContaining({ registrationId: mockIds.registration, projectId: mockIds.project, dbType: 'postgres', status: 'connected', activeCount: 2, idleCount: 8 }),
      ]);
    });

    it('logs: stored under the token project, errors also tracked', async () => {
      sdk.logger.info('contract: order placed', { orderId: 'o-1' });
      sdk.logger.error('contract: payment failed', { errorType: 'PaymentError', stackHash: 'contract-hash' });
      await (sdk.logger as any).flush();
      expect(last('/api/sdk/logs')).toMatchObject({ status: 201, body: { received: 2 } });
      expect(mockWrites.logs).toEqual(expect.arrayContaining([
        expect.objectContaining({ projectId: mockIds.project, environment: 'production', level: 'INFO', message: 'contract: order placed' }),
        expect.objectContaining({ projectId: mockIds.project, level: 'ERROR', message: 'contract: payment failed' }),
      ]));
      expect(mockWrites.errorDocs).toContainEqual(expect.objectContaining({ projectId: mockIds.project, errorType: 'PaymentError', stackHash: 'contract-hash' }));
    });

    it('errors: captureException is accepted and handed to the issue writer', async () => {
      await sdk.captureException(new RangeError('contract: quantity out of range'));
      expect(last('/api/sdk/errors')).toMatchObject({ status: 202 });
      const written = lastOf(mockWrites.errorEvents);
      expect(written.projectId).toBe(mockIds.project);
      expect(written.event).toMatchObject({ type: 'RangeError', message: 'contract: quantity out of range', release: '1.4.2', environment: 'production' });
      expect(written.event.frames.length).toBeGreaterThan(0);
    });

    it('api-metrics: the middleware batch is stored with a normalized route', async () => {
      const middleware = sdk.expressMiddleware();
      const finish: Array<() => void> = [];
      const res: any = { statusCode: 404, on: (event: string, cb: () => void) => { if (event === 'finish') finish.push(cb); } };
      middleware({ path: '/api/orders/8812', method: 'POST' } as any, res, () => undefined);
      finish.forEach((cb) => cb());
      await (sdk.metrics as any).flush();
      expect(last('/api/sdk/api-metrics')).toMatchObject({ status: 201 });
      expect(mockWrites.apiMetrics).toContainEqual(expect.objectContaining({
        projectId: mockIds.project, route: '/api/orders/:id', method: 'POST', statusCode: 404,
      }));
    });
  });

  describe.each([
    ['sdk-react', reactMetrics, reactCrashEvent],
    ['sdk-angular', angularMetrics, angularCrashEvent],
  ])('%s', (_name, metrics, crashErrorEvent) => {
    it('api-metrics: a batcher flush is accepted and stored', async () => {
      const bodies: any[] = [];
      const batcher = new metrics.ApiMetricsBatcher({ projectId: mockIds.project, send: (body) => bodies.push(body), win: null });
      // Built the way the SDK's interceptor builds it (telemetry.ts / http-interceptor.ts).
      batcher.add({
        route: metrics.normalizeApiRoute('https://api.shop.example.test/carts/42/items?ref=home'),
        method: 'GET',
        statusCode: 200,
        durationMs: 37,
        environment: 'production',
        timestamp: new Date().toISOString(),
      });
      batcher.stop();
      expect(bodies).toHaveLength(1);

      const before = mockWrites.apiMetrics.length;
      const res = await request(app).post('/api/sdk/api-metrics').set('Authorization', `Bearer ${mockIds.browserToken}`).send(bodies[0]);
      expect(res.status).toBe(201);
      expect(mockWrites.apiMetrics.slice(before)).toEqual([
        expect.objectContaining({ projectId: mockIds.project, route: '/carts/:id/items', method: 'GET', statusCode: 200, durationMs: 37, environment: 'production' }),
      ]);
    });

    it('crash event: accepted, and the stack is parsed into frames', async () => {
      const error = new TypeError("Cannot read properties of undefined (reading 'total')");
      error.stack = `TypeError: Cannot read properties of undefined (reading 'total')
    at CartSummary.render (https://shop.example.test/main.4f2a.js:1:20345)
    at https://shop.example.test/vendor.9c1d.js:2:1180`;
      const body = crashErrorEvent(error, { environment: 'production', release: 'web-2.0.0', redact: (s: string) => s });

      const before = mockWrites.errorEvents.length;
      const res = await request(app).post('/api/sdk/errors').set('Authorization', `Bearer ${mockIds.browserToken}`).send(body);
      expect(res.status).toBe(202);
      const written = mockWrites.errorEvents.slice(before);
      expect(written).toHaveLength(1);
      expect(written[0].projectId).toBe(mockIds.project);
      expect(written[0].event).toMatchObject({ type: 'TypeError', release: 'web-2.0.0', environment: 'production' });
      expect(written[0].event.frames).toEqual([
        expect.objectContaining({ file: 'https://shop.example.test/main.4f2a.js', line: 1, column: expect.any(Number) }),
        expect.objectContaining({ file: 'https://shop.example.test/vendor.9c1d.js', line: 2 }),
      ]);
    });
  });

  it('a browser token cannot send a heartbeat (server-only route)', async () => {
    const res = await request(app).post('/api/sdk/heartbeat').set('Authorization', `Bearer ${mockIds.browserToken}`).send({ projectId: mockIds.project });
    expect(res.status).toBe(403);
  });
});
