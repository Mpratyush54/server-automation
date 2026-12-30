/**
 * A project always keeps at least one owner: changing the last owner's role (PUT, or POST for an
 * existing member) and removing the last owner are refused with code last_owner.
 */
import 'reflect-metadata';
import express from 'express';
import request from 'supertest';
import { MemoryRepo } from '../helpers/memory-repo';

const mockRepos: Record<string, MemoryRepo<any>> = {};
jest.mock('../../src/config/database', () => ({
  getDb: async () => ({ getRepository: (entity: any) => mockRepos[typeof entity === 'string' ? entity : entity.name] }),
}));
jest.mock('../../src/middleware/auth', () => ({
  expressAuthenticate: (req: any, _res: any, next: any) => { req.user = { id: req.get('x-user') || 'owner-1', role: req.get('x-role') || 'developer' }; next(); },
  expressRequireRole: () => (_req: any, _res: any, next: any) => next(),
  requireAgentScopeOrRole: () => (_req: any, _res: any, next: any) => next(),
  requireRecentMfa: () => (_req: any, _res: any, next: any) => next(),
  logAudit: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('@kubernetes/client-node', () => ({ KubeConfig: class {} }));
jest.mock('../../src/lib/k8s', () => ({ operateProjectWorkloads: jest.fn().mockResolvedValue(undefined), previewResourceName: () => 'preview' }));
jest.mock('../../src/lib/gitlab', () => ({ triggerPipeline: jest.fn() }));
jest.mock('../../src/lib/clickup', () => ({ extractTaskId: () => null }));
jest.mock('../../src/config/mongoose', () => ({ connectMongo: jest.fn() }));

import projects from '../../src/routes/projects';

const PROJECT = '11111111-1111-4111-8111-111111111111';

function app() {
  const a = express();
  a.use(express.json());
  a.use(projects);
  return a;
}

beforeEach(() => {
  for (const k of Object.keys(mockRepos)) delete mockRepos[k];
  mockRepos.ProjectMember = new MemoryRepo<any>();
  mockRepos.User = new MemoryRepo<any>();
  mockRepos.ProjectMember.rows.push(
    { id: 'm-owner', projectId: PROJECT, userId: 'owner-1', role: 'owner' },
    { id: 'm-dev', projectId: PROJECT, userId: 'dev-1', role: 'developer' },
  );
  mockRepos.User.rows.push(
    { id: 'owner-1', email: 'owner@example.test', name: 'Owner' },
    { id: 'dev-1', email: 'dev@example.test', name: 'Dev' },
  );
});

describe('last project owner', () => {
  it('refuses to demote the last owner (PUT)', async () => {
    const r = await request(app()).put(`/projects/${PROJECT}/members/m-owner`).send({ role: 'developer' });
    expect(r.status).toBe(400);
    expect(r.body.code).toBe('last_owner');
    expect(mockRepos.ProjectMember.rows.find((m) => m.id === 'm-owner')!.role).toBe('owner');
  });

  it('refuses to demote the last owner through POST for an existing member', async () => {
    const r = await request(app()).post(`/projects/${PROJECT}/members`).send({ email: 'owner@example.test', role: 'viewer' });
    expect(r.status).toBe(400);
    expect(r.body.code).toBe('last_owner');
    expect(mockRepos.ProjectMember.rows.find((m) => m.id === 'm-owner')!.role).toBe('owner');
  });

  it('refuses to remove the last owner (DELETE)', async () => {
    const r = await request(app()).delete(`/projects/${PROJECT}/members/m-owner`);
    expect(r.status).toBe(400);
    expect(r.body.code).toBe('last_owner');
  });

  it('allows the change when another owner remains', async () => {
    mockRepos.ProjectMember.rows.find((m) => m.id === 'm-dev')!.role = 'owner';
    const r = await request(app()).put(`/projects/${PROJECT}/members/m-owner`).send({ role: 'developer' });
    expect(r.status).toBe(200);
    expect(mockRepos.ProjectMember.rows.find((m) => m.id === 'm-owner')!.role).toBe('developer');
  });

  it('still lets an owner keep the owner role or change other members', async () => {
    expect((await request(app()).put(`/projects/${PROJECT}/members/m-owner`).send({ role: 'owner' })).status).toBe(200);
    expect((await request(app()).put(`/projects/${PROJECT}/members/m-dev`).send({ role: 'viewer' })).status).toBe(200);
  });

  it('applies to global admins too (the bypass does not skip the guard)', async () => {
    const r = await request(app()).put(`/projects/${PROJECT}/members/m-owner`).set('x-role', 'admin').set('x-user', 'someone').send({ role: 'devops' });
    expect(r.status).toBe(400);
    expect(r.body.code).toBe('last_owner');
  });
});
