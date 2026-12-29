import 'reflect-metadata';
const mockConfigMaps: Record<string, Record<string, string> | null> = {};
const mockCustom: Record<string, any> = {};
const mockMemberships: { projectId: string; userId: string; role: string }[] = [];

jest.mock('@kubernetes/client-node', () => {
  class CoreV1Api {}
  class CustomObjectsApi {}
  return {
    CoreV1Api, CustomObjectsApi,
    KubeConfig: class {
      makeApiClient(api: any) {
        if (api === CoreV1Api) {
          return {
            readNamespacedConfigMap: async ({ name }: any) => {
              const data = mockConfigMaps[name];
              if (!data) throw Object.assign(new Error('not found'), { code: 404 });
              return { data };
            },
          };
        }
        return {
          getNamespacedCustomObject: async ({ plural }: any) => {
            if (!mockCustom[plural]) throw Object.assign(new Error('not found'), { code: 404 });
            return mockCustom[plural];
          },
        };
      }
    },
  };
});
jest.mock('../../../src/lib/kube-config', () => ({ loadKubeConfig: () => undefined }));
jest.mock('../../../src/config/database', () => ({
  getDb: async () => ({
    getRepository: () => ({
      findOne: async ({ where }: any) => mockMemberships.find(m => m.projectId === where.projectId && m.userId === where.userId) ?? null,
    }),
  }),
  AppDataSource: { query: async () => [{ last_archived_time: '2026-12-28T10:00:00Z', last_failed_time: null }] },
}));
jest.mock('../../../src/middleware/auth', () => ({
  ...jest.requireActual('../../../src/middleware/auth'),
  expressAuthenticate: (req: any, res: any, next: any) => {
    if (!req.headers['x-user']) return res.status(401).json({ error: 'Unauthorized' });
    req.user = { id: req.headers['x-user'], role: req.headers['x-role'] || 'viewer' };
    next();
  },
}));

import express from 'express';
import request from 'supertest';
import router from '../../../src/routes/backups';

const app = express().use(express.json()).use(router);
const recipient = `age1${'q'.repeat(58)}`;
const status = { id: '20261228T021500Z', success: true, finishedAt: '2026-12-28T02:20:00Z', durationSeconds: 300, bytes: 1234, lastSuccessTimestamp: Date.parse('2026-12-28T02:20:00Z') / 1000 };

beforeEach(() => {
  for (const k of Object.keys(mockConfigMaps)) delete mockConfigMaps[k];
  for (const k of Object.keys(mockCustom)) delete mockCustom[k];
  mockMemberships.length = 0;
  mockMemberships.push({ projectId: 'project-a', userId: 'viewer-a', role: 'viewer' });
  mockConfigMaps['platform-backup-backup'] = {
    'status.json': JSON.stringify(status),
    'history.json': JSON.stringify([{ ...status, id: 'older', finishedAt: '2026-12-27T02:20:00Z' }, status]),
  };
  mockConfigMaps['platform-backup-settings'] = { 'settings.json': JSON.stringify({ recipient, scheduleAt: '02:15' }) };
  mockConfigMaps['platform-backup-target'] = { mode: 'external', endpointHost: 's3.example.com', bucket: 'cairn-backups', prefix: 'srv', region: 'auto' };
  mockCustom.clusters = { spec: { backup: { barmanObjectStore: {} } }, status: { conditions: [{ type: 'ContinuousArchiving', status: 'True' }], firstRecoverabilityPoint: '2026-12-01T00:00:00Z', lastSuccessfulBackup: '2026-12-28T03:00:00Z' } };
});

const coverage = (project: string, user?: string, role?: string) => {
  const r = request(app).get(`/projects/${project}/backups/coverage`);
  if (user) r.set('x-user', user);
  if (role) r.set('x-role', role);
  return r;
};

it('requires sign-in', async () => {
  expect((await coverage('project-a')).status).toBe(401);
});

it('lets a project viewer read coverage without storage details', async () => {
  const res = await coverage('project-a', 'viewer-a');
  expect(res.status).toBe(200);
  expect(res.body).toEqual({
    nightlyScheduled: true,
    lastRunAt: '2026-12-28T02:20:00.000Z',
    lastRunSucceeded: true,
    lastSuccessAt: '2026-12-28T02:20:00.000Z',
    offsite: true,
    pointInTime: { from: '2026-12-01T00:00:00.000Z', to: '2026-12-28T10:00:00.000Z' },
  });
  const text = JSON.stringify(res.body);
  for (const secret of ['cairn-backups', 's3.example.com', 'srv', recipient, '1234', '20261228T021500Z']) expect(text).not.toContain(secret);
});

it('does not let a viewer of project A read project B', async () => {
  const res = await coverage('project-b', 'viewer-a');
  expect(res.status).toBe(403);
  expect(res.body).not.toHaveProperty('nightlyScheduled');
});

it('lets global DevOps read any project', async () => {
  expect((await coverage('project-b', 'ops', 'devops')).status).toBe(200);
});

it('reports nightly backups that are off and hides a failing recovery window', async () => {
  mockConfigMaps['platform-backup-settings'] = { 'settings.json': JSON.stringify({ recipient, scheduleAt: '' }) };
  mockCustom.clusters.status.conditions = [{ type: 'ContinuousArchiving', status: 'False' }];
  delete mockConfigMaps['platform-backup-target'];
  const res = await coverage('project-a', 'viewer-a');
  expect(res.body).toMatchObject({ nightlyScheduled: false, offsite: false, pointInTime: null });
});

it('works before any backup ran or settings were published', async () => {
  delete mockConfigMaps['platform-backup-backup'];
  delete mockConfigMaps['platform-backup-settings'];
  delete mockCustom.clusters;
  const res = await coverage('project-a', 'viewer-a');
  expect(res.status).toBe(200);
  expect(res.body).toEqual({ nightlyScheduled: null, lastRunAt: null, lastRunSucceeded: null, lastSuccessAt: null, offsite: true, pointInTime: null });
});

it('returns run history newest first from GET /settings/backups', async () => {
  const res = await request(app).get('/settings/backups').set('x-user', 'ops').set('x-role', 'devops');
  expect(res.status).toBe(200);
  expect(res.body.nightlyScheduled).toBe(true);
  expect(res.body.history.map((h: any) => h.id)).toEqual(['20261228T021500Z', 'older']);
});

it('keeps GET /settings/backups working for a ConfigMap without history', async () => {
  mockConfigMaps['platform-backup-backup'] = { 'status.json': JSON.stringify(status) };
  const res = await request(app).get('/settings/backups').set('x-user', 'ops').set('x-role', 'devops');
  expect(res.status).toBe(200);
  expect(res.body.history).toEqual([]);
  expect(res.body.items[0].status.id).toBe(status.id);
});
