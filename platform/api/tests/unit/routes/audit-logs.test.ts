/**
 * GET /audit-logs: project scope is applied before the page limit (a Tech Lead sees their
 * project's rows even when 100+ newer rows belong to other projects), cursor paging through
 * X-Next-Cursor, and project/action filters.
 */
import 'reflect-metadata';
import express from 'express';
import request from 'supertest';
import { MemoryRepo } from '../../helpers/memory-repo';

const mockMembers = new MemoryRepo<any>();
const mockAudit: { rows: any[] } = { rows: [] };
jest.mock('../../../src/config/database', () => ({
  getDb: async () => ({
    getRepository: (entity: any) => {
      const name = typeof entity === 'string' ? entity : entity?.name;
      if (name === 'ProjectMember') return mockMembers;
      if (name === 'AuditLog') {
        const { fakeAuditQuery } = require('../../helpers/fake-audit-query');
        return { createQueryBuilder: () => fakeAuditQuery(mockAudit.rows) };
      }
      throw new Error(`unexpected repository ${name}`);
    },
  }),
}));
jest.mock('../../../src/config/mongoose', () => ({ connectMongo: jest.fn() }));
jest.mock('../../../src/schemas/Log', () => ({ LogModel: { find: jest.fn(), countDocuments: jest.fn() } }));
jest.mock('../../../src/middleware/auth', () => ({
  expressAuthenticate: (req: any, _res: any, next: any) => { req.user = { id: req.get('x-user'), role: req.get('x-role') }; next(); },
  expressRequireRole: () => (_req: any, _res: any, next: any) => next(),
  requireAgentScopeOrRole: (_scopes: string[], roles: string[]) => (req: any, res: any, next: any) =>
    req.user.role === 'admin' || roles.includes(req.user.role) ? next() : res.status(403).json({ error: 'Forbidden' }),
}));

import auditLogs, { parseAuditCursor } from '../../../src/routes/audit-logs';

const MINE = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const LEAD = '33333333-0000-4000-8000-000000000001';

function app() {
  const a = express();
  a.use(auditLogs);
  return a;
}
const asLead = (r: request.Test) => r.set('x-user', LEAD).set('x-role', 'tech_lead');
const asOps = (r: request.Test) => r.set('x-user', 'ops').set('x-role', 'devops');

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const at = (minutesAgo: number) => new Date(Date.UTC(2026, 11, 1, 12, 0, 0) - minutesAgo * 60_000).toISOString();

beforeEach(() => {
  mockMembers.rows = [{ id: 'm1', projectId: MINE, userId: LEAD, role: 'devops' }];
  // 150 newer rows of another project, then 3 rows of the lead's project.
  mockAudit.rows = [
    ...Array.from({ length: 150 }, (_, i) => ({ id: id(1000 + i), action: 'deploy.started', metadata: { projectId: OTHER }, performedAt: at(i) })),
    { id: id(1), action: 'deploy.started', metadata: { projectId: MINE }, performedAt: at(200) },
    { id: id(2), action: 'secret.updated', metadata: { projectId: MINE }, performedAt: at(201) },
    { id: id(3), action: 'project.updated', targetType: 'Project', targetId: MINE, metadata: null, performedAt: at(202) },
  ];
});

describe('GET /audit-logs', () => {
  it("shows a Tech Lead their project's rows behind 150 newer rows of other projects", async () => {
    const r = await asLead(request(app()).get('/audit-logs'));
    expect(r.status).toBe(200);
    expect(r.body.map((l: any) => l.id)).toEqual([id(1), id(2), id(3)]);
    expect(r.headers['x-next-cursor']).toBeUndefined();
  });

  it('a Tech Lead without projects gets an empty list', async () => {
    mockMembers.rows = [];
    const r = await asLead(request(app()).get('/audit-logs'));
    expect(r.body).toEqual([]);
  });

  it('pages with limit and the X-Next-Cursor header, without gaps or repeats', async () => {
    const seen: string[] = [];
    let before = '';
    for (let i = 0; i < 10; i++) {
      const r = await asOps(request(app()).get('/audit-logs').query({ limit: 70, ...(before ? { before } : {}) }));
      expect(r.status).toBe(200);
      seen.push(...r.body.map((l: any) => l.id));
      before = r.headers['x-next-cursor'] || '';
      if (!before) break;
    }
    expect(seen).toHaveLength(153);
    expect(new Set(seen).size).toBe(153);
  });

  it('caps limit at 200 and defaults to 100', async () => {
    expect((await asOps(request(app()).get('/audit-logs'))).body).toHaveLength(100);
    expect((await asOps(request(app()).get('/audit-logs').query({ limit: 5000 }))).body).toHaveLength(153);
    mockAudit.rows = [...mockAudit.rows, ...Array.from({ length: 100 }, (_, i) => ({ id: id(5000 + i), action: 'x.y', metadata: null, performedAt: at(300 + i) }))];
    expect((await asOps(request(app()).get('/audit-logs').query({ limit: 5000 }))).body).toHaveLength(200);
  });

  it('filters by project and action', async () => {
    let r = await asOps(request(app()).get('/audit-logs').query({ projectId: MINE }));
    expect(r.body.map((l: any) => l.id)).toEqual([id(1), id(2), id(3)]);
    r = await asOps(request(app()).get('/audit-logs').query({ projectId: MINE, action: 'deploy' }));
    expect(r.body.map((l: any) => l.id)).toEqual([id(1)]);
    r = await asOps(request(app()).get('/audit-logs').query({ action: 'secret.updated' }));
    expect(r.body.map((l: any) => l.id)).toEqual([id(2)]);
  });

  it("refuses another project's filter for a Tech Lead", async () => {
    const r = await asLead(request(app()).get('/audit-logs').query({ projectId: OTHER }));
    expect(r.status).toBe(404);
  });

  it('rejects a bad cursor or project id', async () => {
    let r = await asOps(request(app()).get('/audit-logs').query({ before: 'nonsense' }));
    expect(r.status).toBe(400);
    expect(r.body.error).toBe('invalid_cursor');
    r = await asOps(request(app()).get('/audit-logs').query({ projectId: 'shop' }));
    expect(r.status).toBe(400);
  });

  it('developers cannot read the audit log', async () => {
    const r = await request(app()).get('/audit-logs').set('x-user', 'dev').set('x-role', 'developer');
    expect(r.status).toBe(403);
  });
});

describe('parseAuditCursor', () => {
  it('keeps microseconds and the row id', () => {
    expect(parseAuditCursor(`2026-12-01T10:00:00.123456_${id(1)}`)).toEqual({ ts: '2026-12-01T10:00:00.123456', id: id(1) });
    expect(parseAuditCursor('2026-12-01T10:00:00_x')).toBeNull();
    expect(parseAuditCursor(`2026-12-01 10:00:00_${id(1)}; DROP TABLE x`)).toBeNull();
  });
});
