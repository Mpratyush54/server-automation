import { API_PERMISSION_ROLES } from './api-access.generated';

/**
 * Gated actions in the portal and the API route each one calls.
 *
 * `permission` is the role gate or RBAC permission the route checks (null when the route only
 * checks project membership). `projectRole` is the least project role the route's
 * requireProjectAccess call asks for (null when it does not check the project). role-gates.spec.ts
 * checks every permission against api-access.generated.ts, which the API's role-parity test keeps
 * in step with the routes.
 */
export type ProjectRole = 'owner' | 'devops' | 'developer' | 'viewer';

export interface UiGate {
  route: string;
  permission: string | null;
  projectRole: ProjectRole | null;
}

export const UI_GATES = {
  // Project page
  deleteProject: { route: 'DELETE /projects/:id', permission: 'role.projects.delete', projectRole: 'owner' },
  editProjectSettings: { route: 'PUT /projects/:id', permission: null, projectRole: 'devops' },
  manageMembers: { route: 'POST /projects/:id/members', permission: null, projectRole: 'owner' },
  createSdkToken: { route: 'POST /projects/:projectId/tokens', permission: 'role.sdk-tokens.manage', projectRole: 'devops' },
  revokeSdkToken: { route: 'DELETE /projects/:projectId/tokens/:tokenId', permission: 'role.sdk-tokens.manage', projectRole: 'devops' },
  runCommand: { route: 'POST /projects/:projectId/environments/:environmentId/commands', permission: 'role.app-commands.run', projectRole: 'developer' },
  editAutoscaling: { route: 'PUT /projects/:projectId/environments/:environmentId/autoscaling', permission: 'role.autoscaling.update', projectRole: 'devops' },
  editResources: { route: 'PUT /projects/:projectId/environments/:environmentId/resources', permission: 'role.app-resources.update', projectRole: 'devops' },
  editDomain: { route: 'PUT /projects/:projectId/environments/:environmentId/domain', permission: null, projectRole: 'devops' },
  provisionDatabase: { route: 'POST /projects/:projectId/databases/provision', permission: 'role.databases.provision', projectRole: 'devops' },
  removeDbConnection: { route: 'DELETE /db-connections/:id', permission: 'role.db-connections.manage', projectRole: 'devops' },
  backupDatabase: { route: 'POST /projects/:projectId/databases/backup', permission: 'role.databases.backup', projectRole: 'devops' },

  // Deployments
  triggerDeploy: { route: 'POST /deploy', permission: 'role.deployments.trigger', projectRole: 'developer' },
  rollbackDeployment: { route: 'POST /rollback', permission: 'role.deployments.rollback', projectRole: 'devops' },
  restartDeployment: { route: 'POST /deployments/:id/restart', permission: 'role.deployments.restart', projectRole: 'devops' },

  // Approvals and agent tokens
  manageAgentTokens: { route: 'GET /agent-tokens', permission: 'role.agent-tokens.manage', projectRole: null },
  approveAgentCommands: { route: 'POST /agent/commands/:id/approve', permission: 'role.agent-commands.operate', projectRole: null },
  reviewAgentActions: { route: 'GET /agent/actions/pending', permission: 'role.agent-actions.review', projectRole: null },

  // People
  manageUsers: { route: 'POST /users', permission: 'role.users.manage', projectRole: null },
  inviteUser: { route: 'POST /users/invite', permission: 'users.create', projectRole: null },
  resetUserMfa: { route: 'POST /users/:id/mfa/reset', permission: 'role.users.mfa-reset', projectRole: null },

  // Settings tabs and actions
  settingsSignIn: { route: 'GET /settings/integrations/git', permission: 'role.settings.git.read', projectRole: null },
  manageGitApps: { route: 'POST /settings/integrations/github/manifest', permission: 'role.settings.git.manage', projectRole: null },
  readIntegrations: { route: 'GET /settings/integrations', permission: 'role.settings.integrations.read', projectRole: null },
  saveIntegrations: { route: 'PUT /settings/integrations', permission: 'role.settings.integrations.update', projectRole: null },
  settingsEmail: { route: 'GET /settings/email', permission: 'role.settings.email', projectRole: null },
  settingsStorage: { route: 'GET /settings/storage', permission: 'role.settings.storage', projectRole: null },
  settingsUsage: { route: 'GET /usage/settings', permission: 'role.usage.settings', projectRole: null },
  settingsRotate: { route: 'POST /settings/rotate-secrets', permission: 'role.settings.rotate-secrets', projectRole: null },
  settingsSecurity: { route: 'GET /settings/mfa', permission: 'role.settings.mfa.read', projectRole: null },
  manageMfaPolicy: { route: 'PUT /settings/mfa', permission: 'role.settings.mfa.manage', projectRole: null },
  settingsBackups: { route: 'GET /settings/backups/setup', permission: 'role.backups.read', projectRole: null },
  configureBackups: { route: 'PUT /settings/backups/destination', permission: 'role.backups.configure', projectRole: null },
  settingsDns: { route: 'GET /dns/records', permission: 'role.dns-records.read', projectRole: null },
  settingsLicense: { route: 'GET /license', permission: 'role.license.read', projectRole: null },
  settingsUpgrade: { route: 'GET /platform/upgrade', permission: 'role.platform.upgrade', projectRole: null },
} as const satisfies Record<string, UiGate>;

export type UiGateName = keyof typeof UI_GATES;

/** Same ranks as the API's PROJECT_ROLE_RANK (entities/ProjectMember.ts). */
export const PROJECT_ROLE_RANK: Record<ProjectRole, number> = { viewer: 1, developer: 2, devops: 3, owner: 4 };

/** Whether a built-in role holds a permission, from the API's role gates and RBAC presets. */
export function roleHasPermission(role: string | null | undefined, permission: string): boolean {
  if (!role) return false;
  return (API_PERMISSION_ROLES[permission] || []).includes(role);
}

/**
 * Mirrors the API's requireProjectAccess: platform admins and DevOps pass every project; others
 * need a membership at least `min`.
 */
export function projectRoleAllows(globalRole: string | null | undefined, membershipRole: string | null | undefined, min: ProjectRole): boolean {
  if (globalRole === 'admin' || globalRole === 'devops') return true;
  const rank = PROJECT_ROLE_RANK[membershipRole as ProjectRole];
  return !!rank && rank >= PROJECT_ROLE_RANK[min];
}
