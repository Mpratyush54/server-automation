/**
 * Notification preferences and who gets which e-mail: failed deploys (deployer + opted-in
 * members), finished deploys (opt-in), alert e-mail to members, invites, and the outbox
 * handler never throwing (so an accepted message is not sent twice).
 */
import { MemoryRepo } from '../../helpers/memory-repo';

const mockRepos: Record<string, MemoryRepo<any>> = {};
function mockRepo(name: string): MemoryRepo<any> {
  if (!mockRepos[name]) mockRepos[name] = new MemoryRepo();
  return mockRepos[name];
}
jest.mock('../../../src/config/database', () => ({
  getDb: async () => ({ getRepository: (entity: any) => mockRepo(typeof entity === 'string' ? entity : entity?.name) }),
}));

import {
  DEFAULT_PREFS, getPrefs, parsePrefsInput, setPrefs, usersOptedIn, withDefaults,
} from '../../../src/lib/notification-prefs';
import { deployRecipients, notifyDeployResult, optedInMemberEmails, queueInviteEmail } from '../../../src/lib/email-notify';
import { setMailDepsForTests } from '../../../src/lib/mail';
import type { ResolvedEmailConfig } from '../../../src/lib/email-config';

const CFG: ResolvedEmailConfig = { source: 'env', provider: 'custom', host: 'smtp.example.test', fromEmail: 'noreply@example.test' };
const PROJECT = '11111111-1111-4111-8111-111111111111';

function seed() {
  mockRepo('User').rows.push(
    { id: 'u-deployer', email: 'deployer@example.test', name: 'Dee', isActive: true },
    { id: 'u-member', email: 'member@example.test', name: 'Mem', isActive: true },
    { id: 'u-optin', email: 'optin@example.test', name: 'Opt', isActive: true },
    { id: 'u-inactive', email: 'gone@example.test', name: 'Gone', isActive: false },
    { id: 'u-outsider', email: 'outsider@example.test', name: 'Out', isActive: true },
  );
  mockRepo('ProjectMember').rows.push(
    { id: 'm1', projectId: PROJECT, userId: 'u-deployer' },
    { id: 'm2', projectId: PROJECT, userId: 'u-member' },
    { id: 'm3', projectId: PROJECT, userId: 'u-optin' },
    { id: 'm4', projectId: PROJECT, userId: 'u-inactive' },
  );
  mockRepo('UserNotificationPrefs').rows.push(
    { id: 'p1', userId: 'u-optin', prefs: { deployFailedProjects: true, deploySucceeded: true } },
    { id: 'p2', userId: 'u-inactive', prefs: { deployFailedProjects: true } },
    { id: 'p3', userId: 'u-member', prefs: { alerts: false } },
  );
  mockRepo('Deployment').rows.push({ id: 'd1', projectId: PROJECT, deployedById: 'u-deployer' });
}

let sent: { to: string[]; subject: string; kind: string }[];
beforeEach(() => {
  for (const k of Object.keys(mockRepos)) delete mockRepos[k];
  sent = [];
  setMailDepsForTests({
    resolve: async () => CFG,
    transport: async (_c, m) => { sent.push({ to: m.to, subject: m.subject, kind: m.kind }); },
    sleep: async () => {},
  });
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  jest.restoreAllMocks();
  setMailDepsForTests(null);
});

describe('notification preferences', () => {
  it('defaults: own failed deploys and alerts on, the rest off', () => {
    expect(DEFAULT_PREFS).toEqual({ deployFailedMine: true, deployFailedProjects: false, deploySucceeded: false, alerts: true });
    expect(withDefaults({ alerts: false, junk: true, deploySucceeded: 'yes' } as any)).toEqual({ ...DEFAULT_PREFS, alerts: false });
  });

  it('validates input: known keys, booleans only', () => {
    expect(parsePrefsInput({ alerts: false })).toEqual({ alerts: false });
    expect(() => parsePrefsInput({ marketing: true })).toThrow(/unknown/);
    expect(() => parsePrefsInput({ alerts: 'no' })).toThrow(/true or false/);
    expect(() => parsePrefsInput([])).toThrow(/object/);
  });

  it('saves partial updates and reads them back', async () => {
    expect(await getPrefs('u-new')).toEqual(DEFAULT_PREFS);
    await setPrefs('u-new', { alerts: false });
    await setPrefs('u-new', { deploySucceeded: true });
    expect(await getPrefs('u-new')).toEqual({ ...DEFAULT_PREFS, alerts: false, deploySucceeded: true });
    expect(mockRepo('UserNotificationPrefs').rows).toHaveLength(1);
  });

  it('usersOptedIn applies defaults to users without a row', async () => {
    seed();
    expect(await usersOptedIn(['u-deployer', 'u-member', 'u-optin'], 'alerts')).toEqual(['u-deployer', 'u-optin']);
    expect(await usersOptedIn(['u-deployer', 'u-member', 'u-optin'], 'deployFailedProjects')).toEqual(['u-optin']);
    expect(await usersOptedIn([], 'alerts')).toEqual([]);
  });
});

describe('failed deploy e-mail', () => {
  it('goes to the deployer and members who opted in, not inactive users or outsiders', async () => {
    seed();
    const r = await deployRecipients({ success: false, deploymentId: 'd1', projectId: PROJECT });
    expect(r.to.sort()).toEqual(['deployer@example.test', 'optin@example.test']);
    expect(r.deployedBy).toBe('Dee');
  });

  it('respects the deployer opting out', async () => {
    seed();
    mockRepo('UserNotificationPrefs').rows.push({ id: 'p4', userId: 'u-deployer', prefs: { deployFailedMine: false } });
    expect((await deployRecipients({ success: false, deploymentId: 'd1' })).to).toEqual(['optin@example.test']);
  });

  it('finished deploys only go to members who opted in', async () => {
    seed();
    expect((await deployRecipients({ success: true, deploymentId: 'd1', projectId: PROJECT })).to).toEqual(['optin@example.test']);
  });

  it('single-admin install: the admin who deployed gets the failure without being a member', async () => {
    mockRepo('User').rows.push({ id: 'u-admin', email: 'admin@example.test', name: 'Ada', role: 'admin', isActive: true });
    mockRepo('Deployment').rows.push({ id: 'd-admin', projectId: PROJECT, deployedById: 'u-admin' });
    const r = await deployRecipients({ success: false, deploymentId: 'd-admin', projectId: PROJECT });
    expect(r.to).toEqual(['admin@example.test']);
    // Finished deploys stay opt-in.
    expect((await deployRecipients({ success: true, deploymentId: 'd-admin', projectId: PROJECT })).to).toEqual([]);
  });

  it('admins and global DevOps who opted in are reached for every project; deactivated ones never', async () => {
    seed();
    mockRepo('User').rows.push(
      { id: 'u-admin', email: 'admin@example.test', role: 'admin', isActive: true },
      { id: 'u-devops', email: 'devops@example.test', role: 'devops', isActive: true },
      { id: 'u-admin-off', email: 'old-admin@example.test', role: 'admin', isActive: false },
      { id: 'u-dev', email: 'dev@example.test', role: 'developer', isActive: true },
    );
    mockRepo('UserNotificationPrefs').rows.push(
      { id: 'pa', userId: 'u-admin', prefs: { deployFailedProjects: true, deploySucceeded: true } },
      { id: 'pd', userId: 'u-devops', prefs: { deployFailedProjects: true } },
      { id: 'po', userId: 'u-admin-off', prefs: { deployFailedProjects: true, deploySucceeded: true } },
      { id: 'pv', userId: 'u-dev', prefs: { deployFailedProjects: true, deploySucceeded: true } },
    );
    const failed = await deployRecipients({ success: false, deploymentId: 'd1', projectId: PROJECT });
    expect(failed.to.sort()).toEqual(['admin@example.test', 'deployer@example.test', 'devops@example.test', 'optin@example.test']);
    const finished = await deployRecipients({ success: true, deploymentId: 'd1', projectId: PROJECT });
    expect(finished.to.sort()).toEqual(['admin@example.test', 'optin@example.test']);
  });

  it('a deactivated deployer gets nothing', async () => {
    seed();
    mockRepo('User').rows.find((u: any) => u.id === 'u-deployer').isActive = false;
    expect((await deployRecipients({ success: false, deploymentId: 'd1', projectId: PROJECT })).to).toEqual(['optin@example.test']);
  });

  it('the outbox handler sends one message with a text part', async () => {
    seed();
    const r = await notifyDeployResult({ success: false, deploymentId: 'd1', projectId: PROJECT, projectName: 'shop', environment: 'production', error: 'image pull failed' });
    expect(r).toMatchObject({ ok: true, attempts: 1 });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ kind: 'deploy_failed', subject: 'Deploy failed: shop (production)' });
  });

  it('never throws, even when the mail server fails or the lookup breaks', async () => {
    seed();
    setMailDepsForTests({ resolve: async () => CFG, transport: async () => { throw Object.assign(new Error('x'), { code: 'ECONNECTION', command: 'DATA' }); }, sleep: async () => {} });
    await expect(notifyDeployResult({ success: false, deploymentId: 'd1', projectName: 'shop' })).resolves.toMatchObject({ ok: false, attempts: 1 });
    mockRepos.Deployment = { findOne: async () => { throw new Error('db down'); } } as any;
    await expect(notifyDeployResult({ success: false, deploymentId: 'd1' })).resolves.toBeNull();
  });

  it('old outbox messages without ids send nothing', async () => {
    seed();
    expect(await notifyDeployResult({ success: false, projectName: 'shop' })).toBeNull();
    expect(sent).toHaveLength(0);
  });
});

describe('alert e-mail recipients', () => {
  it('members who kept alerts on (default) or opted in', async () => {
    seed();
    expect((await optedInMemberEmails(PROJECT, 'alerts')).sort()).toEqual(['deployer@example.test', 'optin@example.test']);
    expect(await optedInMemberEmails('', 'alerts')).toEqual([]);
  });
});

describe('invite e-mail', () => {
  it('is queued with the sign-in link when e-mail is set up', async () => {
    const status = await queueInviteEmail({ to: 'new@example.test', name: 'New', signInUrl: 'https://cairn.example.test/login' });
    expect(status).toBe('queued');
    await new Promise((r) => setTimeout(r, 10));
    expect(sent).toEqual([expect.objectContaining({ to: ['new@example.test'], kind: 'invite' })]);
  });

  it('reports not_configured without e-mail settings', async () => {
    setMailDepsForTests({ resolve: async () => null });
    expect(await queueInviteEmail({ to: 'new@example.test', name: 'New', signInUrl: 'https://x.test/login' })).toBe('not_configured');
    await new Promise((r) => setTimeout(r, 10));
    expect(sent).toHaveLength(0);
  });
});
