import express from 'express';
import request from 'supertest';
import router from '../../src/routes/releases';
import { requireProjectAccess } from '../../src/lib/project-access';
import { getDb } from '../../src/config/database';
import { Deployment } from '../../src/entities/Deployment';
import { Environment } from '../../src/entities/Environment';
jest.mock('../../src/config/database', () => ({ getDb: jest.fn() }));
jest.mock('../../src/config/mongoose', () => ({ connectMongo: jest.fn() }));
jest.mock('../../src/lib/project-access', () => ({ requireProjectAccess: jest.fn() }));
jest.mock('../../src/middleware/auth', () => ({
  expressAuthenticate: (r: any, s: any, next: any) => (r.header('Authorization') ? next() : s.sendStatus(401)),
}));

const app = express(); app.use(express.json()); app.use(router);
const project = '11111111-1111-4111-8111-111111111111';
const PROD = '22222222-2222-4222-8222-222222222222';
const STAGING = '33333333-3333-4333-8333-333333333333';

test('release markers carry the environment id and name for the portal filter', async () => {
  (requireProjectAccess as jest.Mock).mockResolvedValue({ ok: true });
  const deployments = [
    { id: 'd1', projectId: project, environmentId: PROD, version: '1.2.0', deployedAt: new Date('2026-12-01T10:00:00Z'), createdAt: new Date() },
    { id: 'd2', projectId: project, environmentId: STAGING, version: '1.3.0', deployedAt: new Date('2026-12-02T10:00:00Z'), createdAt: new Date() },
    { id: 'd3', projectId: project, environmentId: PROD, version: '1.4.0', deployedAt: null, createdAt: new Date() },
    { id: 'd4', projectId: project, environmentId: null, version: '0.9.0', deployedAt: new Date('2026-11-01T10:00:00Z'), createdAt: new Date() },
  ];
  const envFind = jest.fn().mockResolvedValue([{ id: PROD, name: 'production' }, { id: STAGING, name: 'staging' }]);
  (getDb as jest.Mock).mockResolvedValue({
    getRepository: (entity: unknown) => ({ find: entity === Deployment ? jest.fn().mockResolvedValue(deployments) : entity === Environment ? envFind : jest.fn() }),
  });
  const res = await request(app).get(`/projects/${project}/releases`).set('Authorization', 'Bearer human');
  expect(res.status).toBe(200);
  // Only deploys that finished are markers.
  expect(res.body.map((r: any) => [r.id, r.environmentId, r.environmentName])).toEqual([
    ['d1', PROD, 'production'],
    ['d2', STAGING, 'staging'],
    ['d4', null, null],
  ]);
  // Environment names come from this project only.
  expect(envFind).toHaveBeenCalledWith(expect.objectContaining({ where: { projectId: project } }));
});
