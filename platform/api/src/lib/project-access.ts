import { getDb } from '../config/database';
import { ProjectMember, ProjectAccessRole, PROJECT_ROLE_RANK } from '../entities/ProjectMember';
import { UserRole } from '../entities/User';
import { AuthenticatedRequest } from '../middleware/auth';

/** Platform admins / global devops bypass project membership. */
export function isGlobalProjectAdmin(user?: { role?: string } | null): boolean {
  const role = user?.role;
  return role === UserRole.ADMIN || role === UserRole.DEVOPS;
}

export async function getProjectMembership(
  projectId: string,
  userId: string,
): Promise<ProjectMember | null> {
  const ds = await getDb();
  return ds.getRepository(ProjectMember).findOne({ where: { projectId, userId } });
}

export async function userCanAccessProject(
  projectId: string,
  user: { id: string; role: string } | undefined,
  minRole: ProjectAccessRole = ProjectAccessRole.VIEWER,
): Promise<boolean> {
  if (!user) return false;
  if (isGlobalProjectAdmin(user)) return true;
  const membership = await getProjectMembership(projectId, user.id);
  if (!membership) return false;
  return PROJECT_ROLE_RANK[membership.role] >= PROJECT_ROLE_RANK[minRole];
}

/** The person an agent acts for: a connected assistant's approver, or an agent token's owner. */
export function agentPerson(agent: { delegatedUser?: { id: string; role: string } | null; owner?: { id: string; role: string } | null } | null | undefined): { id: string; role: string } | null {
  return agent?.delegatedUser || agent?.owner || null;
}

function agentHasScope(req: AuthenticatedRequest, scope: string): boolean {
  const scopes = req.agentToken?.scopes || [];
  return scopes.includes('*') || scopes.includes(scope);
}

export async function requireProjectAccess(
  req: AuthenticatedRequest,
  projectId: string,
  minRole: ProjectAccessRole = ProjectAccessRole.VIEWER,
): Promise<{ ok: true; membership: ProjectMember | null } | { ok: false; status: number; error: string }> {
  // Agents with projects:read may view projects; mutating minRoles still require human JWT.
  // An agent is limited to the projects the person it acts for can see: the approver of a
  // connected assistant (remote MCP), or the owner of an agent token. Only tokens created before
  // ownership was recorded (no owner) keep seeing every project.
  if (req.agentToken) {
    if (minRole === ProjectAccessRole.VIEWER && agentHasScope(req, 'projects:read')) {
      const person = agentPerson(req.agentToken);
      if (person && !(await userCanAccessProject(projectId, person, ProjectAccessRole.VIEWER))) {
        return { ok: false, status: 403, error: 'Forbidden: no access to this project' };
      }
      return { ok: true, membership: null };
    }
    return { ok: false, status: 403, error: 'Forbidden: agent token cannot perform this project action' };
  }

  const user = req.user;
  if (!user) return { ok: false, status: 401, error: 'Unauthorized' };
  if (isGlobalProjectAdmin(user)) return { ok: true, membership: null };
  const membership = await getProjectMembership(projectId, user.id);
  if (!membership) {
    return { ok: false, status: 403, error: 'Forbidden: no access to this project' };
  }
  if (PROJECT_ROLE_RANK[membership.role] < PROJECT_ROLE_RANK[minRole]) {
    return { ok: false, status: 403, error: `Forbidden: requires project role ${minRole} or higher` };
  }
  return { ok: true, membership };
}

export async function listAccessibleProjectIds(
  user: { id: string; role: string } | undefined,
  agent?: { scopes: string[]; delegatedUser?: { id: string; role: string }; owner?: { id: string; role: string } | null } | null,
): Promise<string[] | null> {
  // null = all projects
  const agentCanRead = !!agent && (agent.scopes.includes('*') || agent.scopes.includes('projects:read'));
  const person = agentPerson(agent);
  if (agent && person) {
    // Connected assistant or owned agent token: only the projects its person can see, and only
    // with projects:read.
    if (!agentCanRead) return [];
    user = person;
  } else if (agentCanRead) {
    return null;
  }
  if (!user) return [];
  if (isGlobalProjectAdmin(user)) return null;
  const ds = await getDb();
  const rows = await ds.getRepository(ProjectMember).find({ where: { userId: user.id } });
  return rows.map((r) => r.projectId);
}

export async function ensureProjectOwner(projectId: string, userId: string): Promise<void> {
  const ds = await getDb();
  const repo = ds.getRepository(ProjectMember);
  const existing = await repo.findOne({ where: { projectId, userId } });
  if (existing) {
    if (existing.role !== ProjectAccessRole.OWNER) {
      existing.role = ProjectAccessRole.OWNER;
      await repo.save(existing);
    }
    return;
  }
  await repo.save(repo.create({
    projectId,
    userId,
    role: ProjectAccessRole.OWNER,
    grantedById: userId,
  }));
}
