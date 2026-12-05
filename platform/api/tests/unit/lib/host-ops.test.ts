import { readFileSync } from 'fs';
import { join } from 'path';
import { parseAllDocuments } from 'yaml';

const mockRelease = jest.fn(async () => undefined);
const mockAcquire = jest.fn(async (): Promise<any> => ({ release: mockRelease }));
jest.mock('../../../src/lib/locks', () => ({ acquireLock: (...a: any[]) => (mockAcquire as any)(...a), platformLockKey: (op: string) => `lock:platform:${op}` }));
jest.mock('../../../src/lib/kube-config', () => ({ loadKubeConfig: jest.fn() }));
jest.mock('@kubernetes/client-node', () => ({ KubeConfig: class {}, CoreV1Api: 'core', BatchV1Api: 'batch', AuthorizationV1Api: 'authz' }));

import {
  HOST_OP_IMAGE, HOST_OP_INPUT_SECRET, HOST_OPS_ENABLE_COMMAND, HostOpBusyError, HostOpDisabledError, HostOpInvalidError, NSENTER, hostOperationsEnabled, hostOpsDisabledBody, PLATFORMCTL, hostOpJobName, hostOpStatus, readHostOp,
  renderHostOpJob, scrubHostOpLog, setHostOpClientsForTests, startHostOp, validateHostOpArgs, deleteInputOnceStarted, setInputWatchForTests,
} from '../../../src/lib/host-ops';

const job = (name: string, kind: string, status: any = {}, created = '2026-12-01T00:00:00Z') => ({
  metadata: { name, uid: `uid-${name}`, creationTimestamp: created, labels: { 'platform.io/host-op': kind }, annotations: { 'platform.io/summary': kind } },
  status,
});

function fakeClients(jobs: any[] = []) {
  const core = {
    createNamespacedSecret: jest.fn(async (a: any) => a.body),
    deleteNamespacedSecret: jest.fn(async () => { throw { code: 404 }; }),
    listNamespacedPod: jest.fn(async (): Promise<any> => ({ items: [] })),
    readNamespacedPodLog: jest.fn(async (): Promise<any> => ''),
  };
  const batch = {
    listNamespacedJob: jest.fn(async () => ({ items: jobs })),
    createNamespacedJob: jest.fn(async (a: any) => ({ ...a.body, metadata: { ...a.body.metadata, uid: 'new-uid', creationTimestamp: '2026-12-05T00:00:00Z' } })),
    readNamespacedJob: jest.fn(async ({ name }: any) => { const j = jobs.find((x) => x.metadata.name === name); if (!j) throw { code: 404 }; return j; }),
    deleteNamespacedJob: jest.fn(async () => ({})),
  };
  const authz = { createSelfSubjectAccessReview: jest.fn(async (): Promise<any> => ({ status: { allowed: true } })) };
  return { core, batch, authz } as any;
}

beforeEach(() => { jest.clearAllMocks(); setHostOpClientsForTests(null); });

describe('argument allowlist', () => {
  it('accepts exactly what the admission policy accepts', () => {
    expect(validateHostOpArgs('backup', ['backup', '--all'])).toBe(true);
    expect(validateHostOpArgs('backup', ['backup', '--all', '--verbose'])).toBe(false);
    expect(validateHostOpArgs('restore-test', ['backup', 'restore-test', '--identity-from-env', '--from=20261115T030000.000000000Z'])).toBe(true);
    expect(validateHostOpArgs('restore-test', ['backup', 'restore-test', '--identity-from-env', '--from=../x y'])).toBe(false);
    expect(validateHostOpArgs('backup-target', ['backup', 'target', 'set', '--bucket=cairn-backups', '--endpoint=https://acc.r2.cloudflarestorage.com', '--region=auto', '--prefix=server-a'])).toBe(true);
    expect(validateHostOpArgs('backup-target', ['backup', 'target', 'set', '--bucket=cairn', '--local'])).toBe(false);
    expect(validateHostOpArgs('backup-target', ['backup', 'target', 'set', '--bucket=x;rm'])).toBe(false);
    expect(validateHostOpArgs('backup-key', ['backup', 'init', `--recipient=age1${'q'.repeat(58)}`, '--keep-daily=7', '--replace'])).toBe(true);
    expect(validateHostOpArgs('backup-key', ['backup', 'init', '--recipient=AGE-SECRET-KEY-1X'])).toBe(false);
    expect(validateHostOpArgs('backup-schedule', ['backup', 'schedule', '--at=02:15', '--keep-weekly=4'])).toBe(true);
    expect(validateHostOpArgs('backup-schedule', ['backup', 'schedule', '--at=24:00'])).toBe(false);
    expect(validateHostOpArgs('backup-schedule', ['schedule', 'backup', '--off'])).toBe(false);
    expect(validateHostOpArgs('backup-schedule', ['backup', 'schedule'])).toBe(false);
  });

  it('uses the same regular expressions as the admission policy', () => {
    const rbac = readFileSync(join(__dirname, '../../../../../platformctl/internal/manifests/data/platform-api-rbac.yaml'), 'utf8');
    const policy = parseAllDocuments(rbac).map((d) => d.toJS()).find((d: any) => d?.kind === 'ValidatingAdmissionPolicy' && d.metadata.name === 'platform-host-operations');
    expect(policy).toBeTruthy();
    const text = JSON.stringify(policy);
    for (const fragment of [
      "--from=[0-9A-Za-z.-]{1,64}", "--bucket=[a-z0-9][a-z0-9.-]{1,62}", "--recipient=age1[0-9a-z]{50,70}", "--at=([01][0-9]|2[0-3]):[0-5][0-9]",
      'platform-host-op-input', `'${HOST_OP_IMAGE}'`, "'/usr/local/bin/platformctl'",
    ]) expect(text).toContain(fragment);
  });
});

describe('renderHostOpJob', () => {
  it('renders the pinned host boundary with input only from the Secret', () => {
    const j = renderHostOpJob({ kind: 'restore-test', args: ['backup', 'restore-test', '--identity-from-env'], requestedBy: 'a@b.c', summary: 'Restore\ntest', input: { PLATFORMCTL_AGE_IDENTITY: 'secret-value' }, lowPriority: true }, 'platform-op-restore-test-abc-0000');
    const pod = j.spec.template.spec;
    expect(pod).toMatchObject({ hostPID: true, automountServiceAccountToken: false, restartPolicy: 'Never' });
    expect(pod.volumes).toBeUndefined();
    expect(pod.containers).toHaveLength(1);
    const c = pod.containers[0];
    expect(c.image).toMatch(/^ubuntu:24.04@sha256:[0-9a-f]{64}$/);
    expect(c.command).toEqual([...NSENTER, 'nice', '-n', '19', 'ionice', '-c', '3', PLATFORMCTL]);
    expect(c.env).toEqual([{ name: 'PLATFORMCTL_AGE_IDENTITY', valueFrom: { secretKeyRef: { name: HOST_OP_INPUT_SECRET, key: 'PLATFORMCTL_AGE_IDENTITY' } } }]);
    expect(JSON.stringify(j)).not.toContain('secret-value');
    expect(j.metadata.annotations['platform.io/summary']).toBe('Restore test');
    expect(j.spec.backoffLimit).toBe(0);
  });

  it('refuses arguments or inputs outside the allowlist', () => {
    expect(() => renderHostOpJob({ kind: 'backup', args: ['provision', '--auto'], requestedBy: 'x', summary: 'x' }, 'n')).toThrow(HostOpInvalidError);
    expect(() => renderHostOpJob({ kind: 'backup', args: ['backup', '--all'], requestedBy: 'x', summary: 'x', input: { PATH: '/tmp' } as any }, 'n')).toThrow(HostOpInvalidError);
  });

  it('names Jobs as valid, unique DNS labels', () => {
    const n = hostOpJobName('backup-schedule', 1764892800000, 0.5);
    expect(n).toMatch(/^platform-op-backup-schedule-[0-9a-z]+-[0-9a-z]{4}$/);
    expect(n.length).toBeLessThanOrEqual(63);
  });
});

describe('status', () => {
  it('maps Job and pod state', () => {
    expect(hostOpStatus(job('a', 'backup', { succeeded: 1, completionTime: '2026-12-01T01:00:00Z' }))).toMatchObject({ state: 'succeeded', finishedAt: '2026-12-01T01:00:00.000Z' });
    expect(hostOpStatus(job('a', 'backup', { failed: 1, conditions: [{ type: 'Failed', status: 'True', reason: 'BackoffLimitExceeded' }] })).state).toBe('failed');
    expect(hostOpStatus(job('a', 'backup', { active: 1 })).state).toBe('running');
    expect(hostOpStatus(job('a', 'backup', {})).state).toBe('pending');
    const pulling = hostOpStatus(job('a', 'backup', { active: 1 }), { status: { containerStatuses: [{ state: { waiting: { reason: 'ImagePullBackOff' } } }] } });
    expect(pulling.state).toBe('pending');
    expect(pulling.reason).toContain('outbound internet');
  });

  it('scrubs keys from logs', () => {
    const key = 'AGE-SECRET-KEY-1' + 'Q'.repeat(58);
    expect(scrubHostOpLog(`x ${key} y supersecretvalue`, ['supersecretvalue'])).toBe('x [redacted] y [redacted]');
  });
});

describe('startHostOp', () => {
  it('refuses while another task runs', async () => {
    const c = fakeClients([job('platform-op-backup-1-aaaa', 'backup', { active: 1 })]);
    await expect(startHostOp({ kind: 'backup', args: ['backup', '--all'], requestedBy: 'x', summary: 'Back up now' }, c)).rejects.toBeInstanceOf(HostOpBusyError);
    expect(c.batch.createNamespacedJob).not.toHaveBeenCalled();
    expect(mockRelease).toHaveBeenCalled();
  });

  it('refuses when another API replica holds the start lock', async () => {
    mockAcquire.mockResolvedValueOnce(null);
    const c = fakeClients();
    await expect(startHostOp({ kind: 'backup', args: ['backup', '--all'], requestedBy: 'x', summary: 's' }, c)).rejects.toBeInstanceOf(HostOpBusyError);
    expect(c.batch.createNamespacedJob).not.toHaveBeenCalled();
  });

  it('creates the Job, then the input Secret owned by it, and prunes old runs', async () => {
    const old = Array.from({ length: 12 }, (_, i) => job(`platform-op-backup-target-${i}-aaaa`, 'backup-target', { succeeded: 1 }, `2026-11-${String(10 + i).padStart(2, '0')}T00:00:00Z`));
    const c = fakeClients(old);
    const s = await startHostOp({ kind: 'backup-target', args: ['backup', 'target', 'set', '--bucket=b-1'], requestedBy: 'admin@x', summary: 'Set', input: { BACKUP_S3_ACCESS_KEY: 'AKIAEXAMPLE', BACKUP_S3_SECRET_KEY: 'very-secret-key' } }, c);
    expect(s.kind).toBe('backup-target');
    expect(c.batch.deleteNamespacedJob).toHaveBeenCalledTimes(3); // 12 finished - 9 kept (+ the new one = 10)
    const secret = c.core.createNamespacedSecret.mock.calls[0][0].body;
    expect(secret.metadata.name).toBe(HOST_OP_INPUT_SECRET);
    expect(secret.metadata.ownerReferences[0]).toMatchObject({ kind: 'Job', uid: 'new-uid' });
    expect(secret.stringData).toEqual({ BACKUP_S3_ACCESS_KEY: 'AKIAEXAMPLE', BACKUP_S3_SECRET_KEY: 'very-secret-key' });
    expect(c.batch.createNamespacedJob.mock.invocationCallOrder[0]).toBeLessThan(c.core.createNamespacedSecret.mock.invocationCallOrder[0]);
    expect(JSON.stringify(c.batch.createNamespacedJob.mock.calls[0][0].body)).not.toContain('very-secret-key');
  });

  it('removes the Job when its input cannot be stored', async () => {
    const c = fakeClients();
    c.core.createNamespacedSecret.mockRejectedValueOnce(new Error('forbidden'));
    await expect(startHostOp({ kind: 'restore-test', args: ['backup', 'restore-test', '--identity-from-env'], requestedBy: 'x', summary: 's', input: { PLATFORMCTL_AGE_IDENTITY: 'k' } }, c)).rejects.toThrow('forbidden');
    expect(c.batch.deleteNamespacedJob).toHaveBeenCalled();
  });
});

describe('off by default', () => {
  it('refuses to start while the API may not create Jobs, before taking the lock', async () => {
    const c = fakeClients();
    c.authz.createSelfSubjectAccessReview.mockResolvedValue({ status: { allowed: false } });
    await expect(startHostOp({ kind: 'backup', args: ['backup', '--all'], requestedBy: 'x', summary: 's' }, c)).rejects.toBeInstanceOf(HostOpDisabledError);
    expect(c.batch.createNamespacedJob).not.toHaveBeenCalled();
    expect(mockAcquire).not.toHaveBeenCalled();
    const review = c.authz.createSelfSubjectAccessReview.mock.calls[0][0].body;
    expect(review.spec.resourceAttributes).toEqual({ namespace: 'platform', group: 'batch', resource: 'jobs', verb: 'create' });
  });

  it('reads a failed access review, or no authorization client, as off', async () => {
    const c = fakeClients();
    c.authz.createSelfSubjectAccessReview.mockRejectedValue(new Error('unreachable'));
    expect(await hostOperationsEnabled(c)).toBe(false);
    expect(await hostOperationsEnabled({ ...c, authz: undefined })).toBe(false);
  });

  it('caches the status-page answer briefly but always asks when given clients', async () => {
    const c = fakeClients();
    setHostOpClientsForTests(c);
    expect(await hostOperationsEnabled(undefined, 1_000)).toBe(true);
    c.authz.createSelfSubjectAccessReview.mockResolvedValue({ status: { allowed: false } });
    expect(await hostOperationsEnabled(undefined, 5_000)).toBe(true);
    expect(await hostOperationsEnabled(undefined, 20_000)).toBe(false);
    expect(await hostOperationsEnabled(c)).toBe(false);
    expect(c.authz.createSelfSubjectAccessReview).toHaveBeenCalledTimes(3);
  });

  it('explains how to turn it on', () => {
    const b = hostOpsDisabledBody('sudo platformctl backup --all');
    expect(b).toMatchObject({ code: 'host_operations_disabled', enableCommand: HOST_OPS_ENABLE_COMMAND, serverCommand: 'sudo platformctl backup --all' });
    expect(HOST_OPS_ENABLE_COMMAND).toBe('sudo platformctl host-operations enable');
    expect(new HostOpDisabledError().status).toBe(403);
  });
});

describe('input Secret lifetime', () => {
  afterEach(() => setInputWatchForTests((name, uid, c) => { deleteInputOnceStarted(name, uid, c).catch(() => undefined); }));

  it('starts watching the run as soon as its input is stored', async () => {
    const watch = jest.fn();
    setInputWatchForTests(watch);
    const c = fakeClients();
    c.core.createNamespacedSecret.mockImplementation(async (a: any) => ({ ...a.body, metadata: { ...a.body.metadata, uid: 'secret-uid' } }));
    const s = await startHostOp({ kind: 'restore-test', args: ['backup', 'restore-test', '--identity-from-env'], requestedBy: 'x', summary: 's', input: { PLATFORMCTL_AGE_IDENTITY: 'k' } }, c);
    expect(watch).toHaveBeenCalledWith(s.name, 'secret-uid', c);
    watch.mockClear();
    await startHostOp({ kind: 'backup', args: ['backup', '--all'], requestedBy: 'x', summary: 's' }, fakeClients());
    expect(watch).not.toHaveBeenCalled();
  });

  it('deletes only that Secret, once the container started, without a status read', async () => {
    const c = fakeClients([job('platform-op-restore-test-1-aaaa', 'restore-test', { active: 1 })]);
    c.core.deleteNamespacedSecret.mockResolvedValue({});
    c.core.listNamespacedPod
      .mockResolvedValueOnce({ items: [{ metadata: { name: 'p' }, status: { containerStatuses: [{ state: { waiting: { reason: 'ContainerCreating' } } }] } }] })
      .mockResolvedValue({ items: [{ metadata: { name: 'p' }, status: { containerStatuses: [{ state: { running: {} } }] } }] });
    const sleep = jest.fn(async () => undefined);
    expect(await deleteInputOnceStarted('platform-op-restore-test-1-aaaa', 'secret-uid', c, { sleep })).toBe(true);
    expect(sleep).toHaveBeenCalledTimes(1);
    expect(c.core.deleteNamespacedSecret).toHaveBeenCalledTimes(1);
    expect(c.core.deleteNamespacedSecret.mock.calls[0][0]).toMatchObject({ name: HOST_OP_INPUT_SECRET, body: { preconditions: { uid: 'secret-uid' } } });
  });

  it('a newer run\'s Secret (uid mismatch, 409) is left alone without an error', async () => {
    const c = fakeClients([job('platform-op-backup-target-1-aaaa', 'backup-target', { succeeded: 1 })]);
    c.core.deleteNamespacedSecret.mockRejectedValue({ code: 409 });
    expect(await deleteInputOnceStarted('platform-op-backup-target-1-aaaa', 'old-uid', c, { sleep: async () => undefined })).toBe(true);
  });
});

describe('readHostOp', () => {
  it('returns the log and deletes the input once the container started', async () => {
    const c = fakeClients([job('platform-op-backup-1-aaaa', 'backup', { active: 1 })]);
    c.core.listNamespacedPod.mockResolvedValue({ items: [{ metadata: { name: 'p' }, status: { containerStatuses: [{ state: { running: {} } }] } }] });
    c.core.readNamespacedPodLog.mockResolvedValue('  · postgres\n');
    setHostOpClientsForTests(c);
    const op = await readHostOp('platform-op-backup-1-aaaa');
    expect(op).toMatchObject({ state: 'running', log: '  · postgres\n' });
    expect(c.core.deleteNamespacedSecret).toHaveBeenCalled();
  });

  it('ignores unknown or malformed names', async () => {
    setHostOpClientsForTests(fakeClients());
    expect(await readHostOp('platform-op-backup-1-aaaa')).toBeNull();
    expect(await readHostOp('../../etc')).toBeNull();
  });
});
