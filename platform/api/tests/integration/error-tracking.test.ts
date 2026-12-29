import express from 'express';
import request from 'supertest';
import router from '../../src/routes/error-tracking';
import { ingestTelemetry } from '../../src/lib/telemetry-queue';
import { requireProjectAccess } from '../../src/lib/project-access';
import { verifyIngestToken, originAllowed } from '../../src/lib/telemetry-tokens';
import { getDb } from '../../src/config/database';
import { AlertEvent, setAlertEventTestHook } from '../../src/lib/alert-events';
jest.mock('../../src/config/database', () => ({ getDb: jest.fn() }));
jest.mock('../../src/lib/telemetry-queue', () => ({ ingestTelemetry: jest.fn(), TelemetryBackpressureError: class extends Error {} }));
jest.mock('../../src/lib/project-access', () => ({ requireProjectAccess: jest.fn(), userCanAccessProject: jest.fn() }));
jest.mock('../../src/lib/telemetry-tokens', () => ({ verifyIngestToken: jest.fn(), originAllowed: jest.fn() }));
jest.mock('../../src/middleware/auth', () => ({
  allowBrowserSdkToken: (r: any, _: any, next: any) => { r.browserSdkTokenAllowed = true; next(); },
  sdkTokenAuth: (r: any, s: any, next: any) => { if (!r.header('Authorization')) return s.sendStatus(401); r.projectId = '11111111-1111-4111-8111-111111111111'; next(); },
  expressAuthenticate: (r: any, s: any, next: any) => { if (!r.header('Authorization')) return s.sendStatus(401); if (r.header('Authorization') === 'Bearer ci') r.agentToken = { scopes: ['projects:read'] }; next(); },
}));
const app = express(); app.use(express.json()); app.use(router);
const project = '11111111-1111-4111-8111-111111111111';
const payload = { type: 'Error', message: 'test', frames: [], environment: 'prod', release: '1.0.0', projectId: 'attacker' };
beforeEach(() => { jest.clearAllMocks(); (requireProjectAccess as jest.Mock).mockResolvedValue({ ok: true }); });
test('ingest requires auth, binds project from credential and is write-only', async () => {
  expect((await request(app).post('/sdk/errors').send(payload)).status).toBe(401);
  const res = await request(app).post('/sdk/errors').set('Authorization', 'Bearer browser').send(payload);
  expect(res.status).toBe(202); expect(res.body).toEqual({ accepted: true });
  expect(ingestTelemetry).toHaveBeenCalledWith('errors', project, { projectId: project, event: expect.not.objectContaining({ projectId: 'attacker' }), receivedAt: expect.any(String) });
});
test('RUM verifies browser origin and environment comes from signed claims', async () => {
  (verifyIngestToken as jest.Mock).mockResolvedValue({ ok: true, claims: { typ: 'web', projectId: project, environment: 'signed-env', origins: [] } });
  (originAllowed as jest.Mock).mockReturnValue(false);
  expect((await request(app).post('/errors/rum').send(payload)).status).toBe(403);
  (originAllowed as jest.Mock).mockReturnValue(true);
  expect((await request(app).post('/errors/rum').send(payload)).status).toBe(202);
  expect(ingestTelemetry).toHaveBeenCalledWith('errors', project, expect.objectContaining({ event: expect.objectContaining({ environment: 'signed-env' }) }));
});
test('CI project read grant cannot upload source maps; denied project cannot list or triage', async () => {
  expect((await request(app).post(`/projects/${project}/releases/1/sourcemaps`).set('Authorization', 'Bearer ci').send({ file: 'a.js', map: {} })).status).toBe(403);
  (requireProjectAccess as jest.Mock).mockResolvedValue({ ok: false, status: 403, error: 'Forbidden' });
  expect((await request(app).get(`/projects/${project}/errors`).set('Authorization', 'Bearer human')).status).toBe(403);
  expect((await request(app).patch(`/projects/${project}/errors/${project}`).set('Authorization', 'Bearer human').send({ status: 'resolved' })).status).toBe(403);
  expect(getDb).not.toHaveBeenCalled();
});
test('triage of an unknown issue is 404; a real update returns the issue row', async () => {
  const issueId = '22222222-2222-4222-8222-222222222222';
  // TypeORM answers UPDATE … RETURNING with [rows, affectedCount].
  const query = jest.fn().mockResolvedValueOnce([[], 0]);
  (getDb as jest.Mock).mockResolvedValue({ query });
  expect((await request(app).patch(`/projects/${project}/errors/${issueId}`).set('Authorization', 'Bearer human').send({ status: 'open' })).status).toBe(404);
  query.mockResolvedValueOnce([[{ id: issueId, status: 'ignored', environment: 'prod', fingerprint: 'f', title: 't' }], 1]);
  const ok = await request(app).patch(`/projects/${project}/errors/${issueId}`).set('Authorization', 'Bearer human').send({ status: 'ignored' });
  expect(ok.status).toBe(200);
  expect(ok.body).toMatchObject({ id: issueId, status: 'ignored' });
});
describe('triage closes the alert the issue opened', () => {
  const issueId = '33333333-3333-4333-8333-333333333333';
  let alerts: AlertEvent[];
  beforeEach(() => { alerts = []; setAlertEventTestHook((e) => alerts.push(e)); });
  afterEach(() => setAlertEventTestHook(null));
  const row = (status: string) => [[{ id: issueId, status, environment: 'prod', fingerprint: 'fp1', title: 'TypeError: x' }], 1];

  test.each(['resolved', 'ignored'])('%s publishes a resolved event with the issue dedupe key', async (status) => {
    const query = jest.fn().mockResolvedValueOnce(row(status));
    (getDb as jest.Mock).mockResolvedValue({ query });
    expect((await request(app).patch(`/projects/${project}/errors/${issueId}`).set('Authorization', 'Bearer human').send({ status })).status).toBe(200);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({ projectId: project, environment: 'prod', source: 'error-tracking', dedupeKey: 'error:fp1:prod', status: 'resolved' });
  });

  test('reopening or assigning does not resolve the alert', async () => {
    const query = jest.fn().mockResolvedValueOnce(row('open'));
    (getDb as jest.Mock).mockResolvedValue({ query });
    expect((await request(app).patch(`/projects/${project}/errors/${issueId}`).set('Authorization', 'Bearer human').send({ status: 'open' })).status).toBe(200);
    expect(alerts).toHaveLength(0);
  });

  test('resolving stamps resolved_at; any other status change clears it', async () => {
    const query = jest.fn().mockResolvedValue(row('resolved'));
    (getDb as jest.Mock).mockResolvedValue({ query });
    await request(app).patch(`/projects/${project}/errors/${issueId}`).set('Authorization', 'Bearer human').send({ status: 'resolved' });
    expect(query.mock.calls[0][0]).toMatch(/resolved_at=CASE WHEN \$3='resolved' THEN now\(\) WHEN \$3 IS NOT NULL THEN NULL ELSE resolved_at END/);
  });
});
