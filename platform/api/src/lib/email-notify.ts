/**
 * Who gets which e-mail: deploy results and alert e-mails to project members, filtered by
 * their notification preferences (lib/notification-prefs.ts). Sending goes through
 * lib/mail.ts (queue, rate limit, single safe retry).
 */
import { In } from 'typeorm';
import { usersOptedIn, NotificationType } from './notification-prefs';
import { deployFailedEmail, deploySucceededEmail, inviteEmail } from './email-templates';
import { portalUrl } from './email-config';
import { mailConfigured, sendMail, MailResult } from './mail';

async function db() {
  const { getDb } = await import('../config/database');
  return getDb();
}

/** Active users' e-mail addresses for ids, in input order. */
async function emailsFor(userIds: string[]): Promise<string[]> {
  if (!userIds.length) return [];
  const { User } = await import('../entities/User');
  const users = await (await db()).getRepository(User).find({ where: { id: In(userIds) } });
  return userIds
    .map((id) => users.find((u) => u.id === id))
    .filter((u): u is NonNullable<typeof u> => !!u && u.isActive !== false && !!u.email)
    .map((u) => u.email);
}

async function projectMemberIds(projectId: string): Promise<string[]> {
  const { ProjectMember } = await import('../entities/ProjectMember');
  const members = await (await db()).getRepository(ProjectMember).find({ where: { projectId } });
  return members.map((m) => m.userId);
}

/**
 * People a project-wide deploy e-mail can reach: the project's members plus active admins and
 * global DevOps users, who see every project without a membership row (lib/project-access.ts).
 * On a single-admin install the admin is usually not a member of any project, so without this
 * "Any deploy fails in my projects" and "Deploys finish in my projects" reached nobody. Each
 * person still has to opt in.
 */
async function deployAudienceIds(projectId: string): Promise<string[]> {
  const { User, UserRole } = await import('../entities/User');
  const globalUsers = await (await db()).getRepository(User).find({
    where: { role: In([UserRole.ADMIN, UserRole.DEVOPS]), isActive: true },
  });
  return [...new Set([...(await projectMemberIds(projectId)), ...globalUsers.map((u) => u.id)])];
}

/** Members of a project who opted in to `type`, as e-mail addresses. */
export async function optedInMemberEmails(projectId: string, type: NotificationType): Promise<string[]> {
  if (!projectId) return [];
  return emailsFor(await usersOptedIn(await projectMemberIds(projectId), type));
}

/**
 * "Email them a sign-in link" when an admin creates an account. The e-mail never contains
 * the password: only the sign-in URL and the username. Queued; returns at once.
 */
export async function queueInviteEmail(p: {
  to: string; name: string; username?: string | null; invitedBy?: string | null; signInUrl: string;
}): Promise<'queued' | 'not_configured'> {
  if (!(await mailConfigured())) return 'not_configured';
  void sendMail({ ...inviteEmail(p), to: [p.to], kind: 'invite' });
  return 'queued';
}

export interface DeployResultPayload {
  success?: boolean;
  deploymentId?: string;
  projectId?: string;
  projectName?: string;
  environment?: string;
  version?: string;
  error?: string;
  url?: string;
  commitSha?: string;
}

/**
 * Recipients of a deploy result:
 *  - failed: the person who started it (deployFailedMine, on by default, whether or not they are
 *    a member) plus members, admins and global DevOps users who opted in to deployFailedProjects;
 *  - finished: members, admins and global DevOps users who opted in to deploySucceeded.
 * Deactivated users never get mail (emailsFor).
 */
export async function deployRecipients(p: DeployResultPayload): Promise<{ to: string[]; deployedBy: string | null }> {
  let projectId = p.projectId || '';
  let deployerId: string | null = null;
  if (p.deploymentId) {
    const { Deployment } = await import('../entities/Deployment');
    const dep = await (await db()).getRepository(Deployment).findOne({ where: { id: p.deploymentId } });
    if (dep) {
      projectId = projectId || dep.projectId;
      deployerId = dep.deployedById || null;
    }
  }
  const ids: string[] = [];
  let deployedBy: string | null = null;
  if (!p.success && deployerId) {
    const { User } = await import('../entities/User');
    const deployer = await (await db()).getRepository(User).findOne({ where: { id: deployerId } });
    deployedBy = deployer?.name || deployer?.email || null;
    if ((await usersOptedIn([deployerId], 'deployFailedMine')).length) ids.push(deployerId);
  }
  if (projectId) {
    const audience = await deployAudienceIds(projectId);
    ids.push(...(await usersOptedIn(audience, p.success ? 'deploySucceeded' : 'deployFailedProjects')));
  }
  const unique = [...new Set(ids)];
  return { to: await emailsFor(unique), deployedBy };
}

/**
 * Outbox handler for `deploy.email`. Never throws: lib/mail.ts already retried once where it
 * was safe, and throwing here would make the outbox send the same message again.
 */
export async function notifyDeployResult(p: DeployResultPayload): Promise<MailResult | null> {
  try {
    const { to, deployedBy } = await deployRecipients(p);
    if (!to.length) return null;
    const base = portalUrl();
    const projectLink = base && p.projectId ? `${base}/projects/${encodeURIComponent(p.projectId)}` : null;
    const content = p.success
      ? deploySucceededEmail({
        projectName: p.projectName || 'project', environment: p.environment || '', version: p.version,
        commitSha: p.commitSha, url: p.url || projectLink,
      })
      : deployFailedEmail({
        projectName: p.projectName || 'project', environment: p.environment || '', version: p.version,
        error: p.error || 'Unknown failure', deployedBy, url: projectLink,
      });
    return await sendMail({ ...content, to, kind: p.success ? 'deploy_succeeded' : 'deploy_failed' });
  } catch (err: any) {
    console.warn('[mail] deploy notification skipped:', String(err?.message || err).slice(0, 200));
    return null;
  }
}
