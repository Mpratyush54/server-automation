import express from 'express';
import request from 'supertest';

const mockUser: any = { id: 'u1', role: 'admin', email: 'admin@example.com' };
const mockState = { mfa: true };
const mockAudit = jest.fn(async (_a: any) => undefined);
jest.mock('../../../src/middleware/auth', () => ({
  expressAuthenticate: (req: any, _res: any, next: any) => { req.user = { ...mockUser }; req.humanJwt = true; next(); },
  expressRequireRole: (roles: string[]) => (req: any, res: any, next: any) =>
    (req.user.role === 'admin' || roles.includes(req.user.role) ? next() : res.status(403).json({ error: 'Forbidden' })),
  requireHumanJwt: (_req: any, _res: any, next: any) => next(),
  requireRecentMfa: () => (_req: any, res: any, next: any) => (mockState.mfa ? next() : res.status(401).json({ error: 'step_up_required' })),
  logAudit: (a: any) => mockAudit(a),
}));
jest.mock('@kubernetes/client-node', () => ({ KubeConfig: class {}, CoreV1Api: 'core', BatchV1Api: 'batch' }));
jest.mock('../../../src/lib/kube-config', () => ({ loadKubeConfig: jest.fn() }));
const mockStart = jest.fn();
const mockEnabled = jest.fn(async (): Promise<boolean> => true);
jest.mock('../../../src/lib/host-ops', () => {
  const actual = jest.requireActual('../../../src/lib/host-ops');
  return {
    ...actual, startHostOp: (...a: any[]) => mockStart(...a), activeHostOp: async () => null, listHostOps: async () => [], readHostOp: async () => null,
    hostOperationsEnabled: () => mockEnabled(),
  };
});

import router, { parseUpgradeHistory, setUpgradeHistoryReaderForTests } from '../../../src/routes/upgrade';
import { setReleaseFetcherForTests } from '../../../src/lib/release-check';
import { HostOpBusyError, HostOpDisabledError, validateHostOpArgs } from '../../../src/lib/host-ops';

const app = express();
app.use(express.json(), router);

beforeEach(() => {
  jest.clearAllMocks();
  mockUser.role = 'admin';
  mockState.mfa = true;
  mockEnabled.mockResolvedValue(true);
  process.env.PLATFORM_IMAGE_TAG = '2.0.6';
  setReleaseFetcherForTests(async () => ({ tag_name: 'v2.0.7', name: 'v2.0.7' }));
  setUpgradeHistoryReaderForTests(async () => JSON.stringify([{ From: 'v2.0.5', To: 'v2.0.6', Status: 'succeeded', Started: '2026-12-01T00:00:00Z' }]));
  mockStart.mockImplementation(async (op: any) => ({ name: 'platform-op-upgrade-x-0000', kind: 'upgrade', state: 'pending', summary: op.summary }));
});
afterAll(() => setReleaseFetcherForTests(null));

it('offers the promoted release with the exact confirmation text', async () => {
  const res = await request(app).get('/platform/upgrade');
  expect(res.status).toBe(200);
  expect(res.body).toMatchObject({ current: 'v2.0.6', updateAvailable: true, canUpgrade: true, confirmation: 'v2.0.6 -> v2.0.7', releaseInfo: 'available' });
  expect(res.body.hostOperations.enabled).toBe(true);
  expect(res.body.history[0]).toMatchObject({ from: 'v2.0.5', to: 'v2.0.6', status: 'succeeded' });
});

it('shows nothing to upgrade with no outbound internet access', async () => {
  setReleaseFetcherForTests(async () => { throw new Error('offline'); });
  const res = await request(app).get('/platform/upgrade');
  expect(res.body).toMatchObject({ latest: null, updateAvailable: false, canUpgrade: false, releaseInfo: 'unavailable', serverCommand: 'sudo platformctl upgrade' });
  const post = await request(app).post('/platform/upgrade').send({ to: 'v2.0.7', confirm: 'v2.0.6 -> v2.0.7' });
  expect(post.status).toBe(409);
  expect(mockStart).not.toHaveBeenCalled();
});

it('starts exactly `platformctl upgrade --to=<tag> --yes` and audits it', async () => {
  const res = await request(app).post('/platform/upgrade').send({ to: 'v2.0.7', confirm: 'v2.0.6 -> v2.0.7' });
  expect(res.status).toBe(202);
  const op = mockStart.mock.calls[0][0];
  expect(op).toMatchObject({ kind: 'upgrade', args: ['upgrade', '--to=v2.0.7', '--yes'] });
  expect(validateHostOpArgs('upgrade', op.args)).toBe(true);
  expect(mockAudit).toHaveBeenCalledWith(expect.objectContaining({ action: 'platform.upgrade.start', metadata: { from: 'v2.0.6', to: 'v2.0.7' } }));
});

it('requires the typed confirmation, the promoted release and a forward move', async () => {
  expect((await request(app).post('/platform/upgrade').send({ to: 'v2.0.7' })).status).toBe(400);
  expect((await request(app).post('/platform/upgrade').send({ to: 'v2.0.7', confirm: 'yes' })).status).toBe(400);
  expect((await request(app).post('/platform/upgrade').send({ to: 'v2.0.8', confirm: 'v2.0.6 -> v2.0.8' })).status).toBe(400);
  process.env.PLATFORM_IMAGE_TAG = '2.0.7';
  expect((await request(app).post('/platform/upgrade').send({ to: 'v2.0.7', confirm: 'v2.0.7 -> v2.0.7' })).status).toBe(400);
  expect(mockStart).not.toHaveBeenCalled();
});

it('needs an admin and a recent second factor', async () => {
  mockUser.role = 'devops';
  expect((await request(app).get('/platform/upgrade')).status).toBe(403);
  expect((await request(app).post('/platform/upgrade').send({ to: 'v2.0.7', confirm: 'v2.0.6 -> v2.0.7' })).status).toBe(403);
  mockUser.role = 'admin';
  mockState.mfa = false;
  expect((await request(app).post('/platform/upgrade').send({ to: 'v2.0.7', confirm: 'v2.0.6 -> v2.0.7' })).status).toBe(401);
  expect(mockStart).not.toHaveBeenCalled();
});

it('allows one upgrade at a time', async () => {
  mockStart.mockRejectedValueOnce(new HostOpBusyError({ name: 'n', kind: 'upgrade', state: 'running', summary: 'Upgrade v2.0.6 to v2.0.7' } as any));
  const res = await request(app).post('/platform/upgrade').send({ to: 'v2.0.7', confirm: 'v2.0.6 -> v2.0.7' });
  expect(res.status).toBe(409);
  expect(res.body.active.summary).toContain('Upgrade');
  expect(mockAudit).not.toHaveBeenCalled();
});

it('refuses a server without a release version', async () => {
  process.env.PLATFORM_IMAGE_TAG = 'latest';
  expect((await request(app).post('/platform/upgrade').send({ to: 'v2.0.7', confirm: 'latest -> v2.0.7' })).status).toBe(409);
});

describe('with portal host operations off (the default)', () => {
  beforeEach(() => { mockEnabled.mockResolvedValue(false); });

  it('still shows the new version, with the server command instead of the button', async () => {
    const res = await request(app).get('/platform/upgrade');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      updateAvailable: true, canUpgrade: false, serverCommand: 'sudo platformctl upgrade --to v2.0.7',
      hostOperations: { enabled: false, enableCommand: 'sudo platformctl host-operations enable' },
    });
  });

  it('answers 403 host_operations_disabled before step-up, with both commands', async () => {
    mockState.mfa = false;
    const res = await request(app).post('/platform/upgrade').send({ to: 'v2.0.7', confirm: 'v2.0.6 -> v2.0.7' });
    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({
      code: 'host_operations_disabled', enableCommand: 'sudo platformctl host-operations enable', serverCommand: 'sudo platformctl upgrade --to v2.0.7',
    });
    expect(mockStart).not.toHaveBeenCalled();
    expect(mockAudit).not.toHaveBeenCalled();
  });

  it('answers 403 when turned off between the check and the start', async () => {
    mockEnabled.mockResolvedValue(true);
    mockStart.mockRejectedValueOnce(new HostOpDisabledError());
    const res = await request(app).post('/platform/upgrade').send({ to: 'v2.0.7', confirm: 'v2.0.6 -> v2.0.7' });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('host_operations_disabled');
    expect(mockAudit).not.toHaveBeenCalled();
  });
});

it('parses the platformctl history defensively', () => {
  expect(parseUpgradeHistory('nope')).toEqual([]);
  const h = parseUpgradeHistory(JSON.stringify([{ From: 'a', To: 'b', Status: 'failed', Error: 'x'.repeat(900) }, { From: 'b', To: 'c', Status: 'succeeded' }]));
  expect(h[0].to).toBe('c');
  expect(h[1].error).toHaveLength(500);
});

it('only allows a plain stable upgrade in the argument allowlist', () => {
  expect(validateHostOpArgs('upgrade', ['upgrade', '--to=v2.0.7', '--yes'])).toBe(true);
  expect(validateHostOpArgs('upgrade', ['upgrade', '--to=v2.0.7', '--yes', '--allow-unreleased'])).toBe(false);
  expect(validateHostOpArgs('upgrade', ['upgrade', '--to=v2.0.7-rc.1', '--yes'])).toBe(false);
  expect(validateHostOpArgs('upgrade', ['upgrade', '--to=v2.0.7', '--restore-failed-migration'])).toBe(false);
});
