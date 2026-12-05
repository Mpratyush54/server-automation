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
const mockActive = jest.fn(async (): Promise<any> => null);
const mockList = jest.fn(async (): Promise<any[]> => []);
const mockRead = jest.fn(async (): Promise<any> => null);
const mockEnabled = jest.fn(async (): Promise<boolean> => true);
jest.mock('../../../src/lib/host-ops', () => {
  const actual = jest.requireActual('../../../src/lib/host-ops');
  return {
    ...actual,
    startHostOp: (...a: any[]) => mockStart(...a),
    activeHostOp: () => mockActive(),
    listHostOps: () => mockList(),
    readHostOp: () => mockRead(),
    hostOperationsEnabled: () => mockEnabled(),
  };
});

import router, { extractIdentity, parseBackupSettings, setConfigMapReaderForTests } from '../../../src/routes/backup-setup';
import { HostOpBusyError, HostOpDisabledError, validateHostOpArgs } from '../../../src/lib/host-ops';

const app = express();
app.use(express.json(), router);
const settingsJson = JSON.stringify({ recipient: `age1${'q'.repeat(58)}`, retention: { daily: 7, weekly: 4, monthly: 12 }, components: ['config', 'postgres'], target: 'external', scheduleAt: '02:15' });
let configMaps: Record<string, Record<string, string> | null> = {};

beforeEach(() => {
  jest.clearAllMocks();
  mockUser.role = 'admin';
  mockState.mfa = true;
  mockEnabled.mockResolvedValue(true);
  configMaps = {};
  setConfigMapReaderForTests(async (name) => configMaps[name] ?? null);
  mockStart.mockImplementation(async (op: any) => ({ name: `platform-op-${op.kind}-x-0000`, kind: op.kind, state: 'pending', summary: op.summary }));
});

it('creates the key in the API, passes only the public half to platformctl and shows the private half once', async () => {
  const res = await request(app).post('/settings/backups/key').send({ retention: { daily: 10, weekly: 4, monthly: 6 } });
  expect(res.status).toBe(202);
  expect(res.headers['cache-control']).toBe('no-store');
  expect(res.body.identity).toMatch(/^AGE-SECRET-KEY-1[0-9A-Z]{58}$/);
  expect(res.body.recipient).toMatch(/^age1/);
  const op = mockStart.mock.calls[0][0];
  expect(op.kind).toBe('backup-key');
  expect(op.args).toEqual(['backup', 'init', `--recipient=${res.body.recipient}`, '--keep-daily=10', '--keep-weekly=4', '--keep-monthly=6']);
  expect(validateHostOpArgs('backup-key', op.args)).toBe(true);
  expect(JSON.stringify(op)).not.toContain(res.body.identity);
  expect(JSON.stringify(mockAudit.mock.calls)).not.toContain(res.body.identity);
  expect(mockAudit).toHaveBeenCalledWith(expect.objectContaining({ action: 'backup.key.create', userId: 'u1' }));
});

it('does not replace an existing key unless asked', async () => {
  configMaps['platform-backup-settings'] = { 'settings.json': settingsJson };
  expect((await request(app).post('/settings/backups/key').send({})).status).toBe(409);
  expect(mockStart).not.toHaveBeenCalled();
  const res = await request(app).post('/settings/backups/key').send({ replace: true });
  expect(res.status).toBe(202);
  expect(mockStart.mock.calls[0][0].args).toContain('--replace');
  // Keeps the saved retention.
  expect(mockStart.mock.calls[0][0].args).toContain('--keep-monthly=12');
});

it('sends bucket keys only as Job input and never audits them', async () => {
  const res = await request(app).put('/settings/backups/destination').send({ endpoint: 'https://acc.r2.cloudflarestorage.com/', bucket: 'cairn-backups', region: 'auto', prefix: '/server-a/', accessKey: 'AKIAEXAMPLE', secretKey: 'super-secret-value' });
  expect(res.status).toBe(202);
  const op = mockStart.mock.calls[0][0];
  expect(op.args).toEqual(['backup', 'target', 'set', '--bucket=cairn-backups', '--endpoint=https://acc.r2.cloudflarestorage.com', '--region=auto', '--prefix=server-a']);
  expect(validateHostOpArgs('backup-target', op.args)).toBe(true);
  expect(op.input).toEqual({ BACKUP_S3_ACCESS_KEY: 'AKIAEXAMPLE', BACKUP_S3_SECRET_KEY: 'super-secret-value' });
  expect(JSON.stringify(op.args)).not.toContain('super-secret');
  expect(JSON.stringify(mockAudit.mock.calls)).not.toContain('super-secret');
  expect(JSON.stringify(res.body)).not.toContain('super-secret');
  expect(mockAudit.mock.calls[0][0].metadata).toEqual({ endpointHost: 'acc.r2.cloudflarestorage.com', bucket: 'cairn-backups', region: 'auto', prefix: 'server-a' });
});

it('validates destination fields', async () => {
  for (const body of [
    { bucket: 'Bad_Bucket', accessKey: 'abc', secretKey: 'def' },
    { bucket: 'ok-bucket', endpoint: 'ftp://x', accessKey: 'abc', secretKey: 'def' },
    { bucket: 'ok-bucket', prefix: 'a/../b', accessKey: 'abc', secretKey: 'def' },
    { bucket: 'ok-bucket', accessKey: '', secretKey: 'def' },
    { bucket: 'ok-bucket', accessKey: 'a\nb', secretKey: 'def' },
  ]) {
    expect((await request(app).put('/settings/backups/destination').send(body)).status).toBe(400);
  }
  expect(mockStart).not.toHaveBeenCalled();
});

it('sets or turns off the nightly schedule', async () => {
  let res = await request(app).put('/settings/backups/schedule').send({ enabled: true, time: '03:30', retention: { daily: 7, weekly: 4, monthly: 12 } });
  expect(res.status).toBe(202);
  expect(mockStart.mock.calls[0][0].args).toEqual(['backup', 'schedule', '--at=03:30', '--keep-daily=7', '--keep-weekly=4', '--keep-monthly=12']);
  res = await request(app).put('/settings/backups/schedule').send({ enabled: false });
  expect(mockStart.mock.calls[1][0].args).toEqual(['backup', 'schedule', '--off']);
  expect((await request(app).put('/settings/backups/schedule').send({ enabled: true, time: '3:30' })).status).toBe(400);
  expect((await request(app).put('/settings/backups/schedule').send({ enabled: true, time: '03:30', retention: { daily: 0, weekly: 1, monthly: 1 } })).status).toBe(400);
});

it('runs a backup now at low priority', async () => {
  const res = await request(app).post('/settings/backups/run');
  expect(res.status).toBe(202);
  expect(mockStart.mock.calls[0][0]).toMatchObject({ kind: 'backup', args: ['backup', '--all'], lowPriority: true });
  expect(mockAudit).toHaveBeenCalledWith(expect.objectContaining({ action: 'backup.run' }));
});

it('runs a restore test with the identity as Job input only', async () => {
  const key = 'AGE-SECRET-KEY-1' + 'Q'.repeat(58);
  const res = await request(app).post('/settings/backups/restore-test').send({ identity: `# created: 2026-12-01\n# public key: age1x\n${key}\n`, backupId: '20261115T030000.000000000Z' });
  expect(res.status).toBe(202);
  const op = mockStart.mock.calls[0][0];
  expect(op.args).toEqual(['backup', 'restore-test', '--identity-from-env', '--from=20261115T030000.000000000Z']);
  expect(op.input).toEqual({ PLATFORMCTL_AGE_IDENTITY: key });
  expect(JSON.stringify(mockAudit.mock.calls)).not.toContain(key);
  expect((await request(app).post('/settings/backups/restore-test').send({ identity: 'age1publickey' })).status).toBe(400);
});

it('needs the admin role and a recent second factor for changes', async () => {
  mockUser.role = 'devops';
  expect((await request(app).post('/settings/backups/run')).status).toBe(403);
  expect((await request(app).get('/settings/backups/setup')).status).toBe(200);
  mockUser.role = 'admin';
  mockState.mfa = false;
  const res = await request(app).post('/settings/backups/run');
  expect(res.status).toBe(401);
  expect(res.body.error).toBe('step_up_required');
  expect(mockStart).not.toHaveBeenCalled();
});

it('answers 409 with the running task', async () => {
  mockStart.mockRejectedValueOnce(new HostOpBusyError({ name: 'n', kind: 'backup', state: 'running', summary: 'Back up now' } as any));
  const res = await request(app).post('/settings/backups/run');
  expect(res.status).toBe(409);
  expect(res.body.active.summary).toBe('Back up now');
  expect(mockAudit).not.toHaveBeenCalled();
});

it('shows settings, destination and history', async () => {
  configMaps['platform-backup-settings'] = { 'settings.json': settingsJson };
  configMaps['platform-backup-target'] = { mode: 'external', endpointHost: 's3.example.com', bucket: 'b-1', prefix: '', region: 'auto' };
  mockList.mockResolvedValueOnce([{ name: 'platform-op-backup-x-0000', kind: 'backup', state: 'succeeded' }]);
  const res = await request(app).get('/settings/backups/setup');
  expect(res.status).toBe(200);
  expect(res.body.settings).toMatchObject({ scheduleAt: '02:15', retention: { daily: 7 } });
  expect(res.body.storage.mode).toBe('external');
  expect(res.body.history).toHaveLength(1);
  expect(res.body.hostOperations.enabled).toBe(true);
});

describe('with portal host operations off (the default)', () => {
  beforeEach(() => { mockEnabled.mockResolvedValue(false); });

  it('refuses every change with 403, the enable command and the server command, before step-up', async () => {
    mockState.mfa = false; // not asked for: the action cannot run anyway
    const cases: Array<[string, string, any, string]> = [
      ['put', '/settings/backups/destination', { bucket: 'b-1', accessKey: 'AKIAEXAMPLE', secretKey: 'secret-value' }, 'sudo platformctl backup target set'],
      ['post', '/settings/backups/key', {}, 'sudo platformctl backup init'],
      ['post', '/settings/backups/key', { replace: true }, 'sudo platformctl backup init --replace'],
      ['put', '/settings/backups/schedule', { time: '03:00' }, 'sudo platformctl backup schedule --at'],
      ['put', '/settings/backups/schedule', { enabled: false }, 'sudo platformctl backup schedule --off'],
      ['post', '/settings/backups/run', {}, 'sudo platformctl backup --all'],
      ['post', '/settings/backups/restore-test', { identity: 'AGE-SECRET-KEY-1' + 'Q'.repeat(58) }, 'platformctl backup restore-test'],
    ];
    for (const [method, path, body, command] of cases) {
      const res = await (request(app) as any)[method](path).send(body);
      expect(res.status).toBe(403);
      expect(res.body).toMatchObject({ code: 'host_operations_disabled', enableCommand: 'sudo platformctl host-operations enable' });
      expect(res.body.serverCommand).toContain(command);
      expect(res.body.identity).toBeUndefined();
    }
    expect(mockStart).not.toHaveBeenCalled();
    expect(mockAudit).not.toHaveBeenCalled();
  });

  it('still shows status, settings, history and the server commands', async () => {
    configMaps['platform-backup-settings'] = { 'settings.json': settingsJson };
    const res = await request(app).get('/settings/backups/setup');
    expect(res.status).toBe(200);
    expect(res.body.hostOperations).toEqual({ enabled: false, enableCommand: 'sudo platformctl host-operations enable' });
    expect(res.body.settings.scheduleAt).toBe('02:15');
    expect(res.body.serverCommands.run).toBe('sudo platformctl backup --all');
  });

  it('answers 403 when turned off between the check and the start', async () => {
    mockEnabled.mockResolvedValue(true);
    mockStart.mockRejectedValueOnce(new HostOpDisabledError());
    const res = await request(app).post('/settings/backups/run');
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('host_operations_disabled');
    expect(mockAudit).not.toHaveBeenCalled();
  });
});

it('parses settings and identities defensively', () => {
  expect(parseBackupSettings('not json')).toBeNull();
  expect(parseBackupSettings(JSON.stringify({ recipient: 'AGE-SECRET-KEY-1X' }))).toBeNull();
  expect(parseBackupSettings(JSON.stringify({ recipient: `age1${'q'.repeat(58)}`, scheduleAt: '99:99' }))!.scheduleAt).toBe('');
  expect(extractIdentity('AGE-SECRET-KEY-1' + 'Q'.repeat(58))).toBeTruthy();
  expect(extractIdentity(`AGE-SECRET-KEY-1${'Q'.repeat(58)}\nAGE-SECRET-KEY-1${'P'.repeat(58)}`)).toBeNull();
  expect(extractIdentity(42)).toBeNull();
});
