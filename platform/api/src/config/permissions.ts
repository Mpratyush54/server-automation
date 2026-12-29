export const PERMISSIONS = {
  // Users
  'users.list': 'List all users',
  'users.create': 'Create new users',
  'users.update': 'Update user details',
  'users.delete': 'Delete users',
  'users.assign-role': 'Assign roles to users',
  'users.read-profile': 'View any user profile',

  // Projects
  'projects.list': 'List all projects',
  'projects.create': 'Create projects',
  'projects.update': 'Update project settings',
  'projects.delete': 'Delete projects',
  'projects.read': 'View project details',

  // Deployments
  'deployments.trigger': 'Trigger deployments',
  'deployments.terminate': 'Terminate deployments',
  'deployments.restart': 'Restart deployments',
  'deployments.scale': 'Scale deployments',
  'deployments.read': 'View deployment details',
  'deployments.rollback': 'Rollback deployments',

  // Databases
  'databases.provision': 'Provision new databases',
  'databases.backup': 'Trigger database backups',
  'databases.restore': 'Restore database backups',
  'databases.delete': 'Delete databases',
  'databases.create-connection': 'Create database connections',
  'databases.delete-connection': 'Delete database connections',
  'databases.read': 'View database details',

  // Config
  'config.read': 'View project configuration',
  'config.update': 'Update project configuration',
  'config.delete': 'Delete project configuration',
  'config.manage-feature-flags': 'Manage feature flags',

  // Secrets
  'secrets.list': 'List secrets (values masked)',
  'secrets.read': 'View secret details',
  'secrets.reveal': 'Reveal secret plaintext values',
  'secrets.create': 'Create secrets',
  'secrets.update': 'Update secrets',
  'secrets.delete': 'Delete secrets',
  'secrets.export': 'Export secrets as .env',
  'secrets.import': 'Bulk import secrets',
  'secrets.rollback': 'Rollback secret to previous version',

  // Alerts
  'alerts.list': 'List alerts',
  'alerts.create': 'Create alerts',
  'alerts.update': 'Update alerts',
  'alerts.delete': 'Delete alerts',

  // Logs & Metrics
  'logs.read': 'View application logs',
  'logs.search': 'Search logs',
  'metrics.read': 'View API metrics',
  'metrics.read-rpm': 'View RPM metrics',

  // Settings
  'settings.smtp.read': 'View SMTP settings',
  'settings.smtp.manage': 'Manage SMTP settings',
  'settings.storage.read': 'View storage providers',
  'settings.storage.manage': 'Manage storage providers',

  // Infrastructure / Cluster
  'cluster.read': 'View cluster status',
  'cluster.manage': 'Manage cluster resources',
  'cluster.pods.read': 'View pods',
  'cluster.pods.delete': 'Delete pods',

  // CI/CD
  'cicd.register-webhook': 'Register webhooks',
  'cicd.read': 'View CI/CD pipelines',

  // Bootstrap
  'bootstrap.init': 'Initialize platform',
  'bootstrap.read': 'View bootstrap status',

  // Audit
  'audit.read': 'View audit logs',

  // SDK
  'sdk.send-logs': 'Send SDK logs',
  'sdk.send-metrics': 'Send SDK metrics',
  'sdk.send-bug-reports': 'Submit bug reports',

  // Auth
  'auth.login': 'Login',
  'auth.manage-tokens': 'Manage API tokens',
} as const;

export type Permission = keyof typeof PERMISSIONS;

export function isKnownPermission(p: unknown): p is Permission {
  return typeof p === 'string' && Object.prototype.hasOwnProperty.call(PERMISSIONS, p);
}

/** Built-in role hierarchy (higher = more privilege). Used to stop privilege escalation on role grants. */
export const ROLE_RANK: Record<string, number> = {
  viewer: 1,
  developer: 2,
  tech_lead: 3,
  devops: 4,
  admin: 5,
};

export const ROLE_PRESETS: Record<string, Permission[]> = {
  admin: Object.keys(PERMISSIONS) as Permission[],
  devops: [
    'users.list', 'users.create', 'users.update', 'users.read-profile',
    'projects.list', 'projects.create', 'projects.update', 'projects.delete', 'projects.read',
    'deployments.trigger', 'deployments.terminate', 'deployments.restart', 'deployments.scale', 'deployments.read', 'deployments.rollback',
    'databases.provision', 'databases.backup', 'databases.restore', 'databases.delete', 'databases.create-connection', 'databases.delete-connection', 'databases.read',
    'config.read', 'config.update', 'config.delete', 'config.manage-feature-flags',
    'secrets.list', 'secrets.read', 'secrets.reveal', 'secrets.create', 'secrets.update', 'secrets.delete', 'secrets.export', 'secrets.import', 'secrets.rollback',
    'alerts.list', 'alerts.create', 'alerts.update', 'alerts.delete',
    'logs.read', 'logs.search', 'metrics.read', 'metrics.read-rpm',
    'settings.smtp.read', 'settings.smtp.manage', 'settings.storage.read', 'settings.storage.manage',
    'cluster.read', 'cluster.manage', 'cluster.pods.read', 'cluster.pods.delete',
    'cicd.register-webhook', 'cicd.read',
    'bootstrap.init', 'bootstrap.read',
    'audit.read',
    'sdk.send-logs', 'sdk.send-metrics', 'sdk.send-bug-reports',
    'auth.login', 'auth.manage-tokens',
  ],
  tech_lead: [
    'users.list', 'users.read-profile',
    'projects.list', 'projects.create', 'projects.update', 'projects.read',
    'deployments.trigger', 'deployments.terminate', 'deployments.read', 'deployments.rollback',
    'databases.read',
    'config.read', 'config.update', 'config.manage-feature-flags',
    'secrets.list', 'secrets.read', 'secrets.reveal', 'secrets.create', 'secrets.update', 'secrets.export', 'secrets.import',
    'alerts.list', 'alerts.create', 'alerts.update',
    'logs.read', 'logs.search', 'metrics.read', 'metrics.read-rpm',
    'cicd.read',
    'audit.read',
    'auth.login',
  ],
  developer: [
    'users.read-profile',
    'projects.list', 'projects.read',
    'deployments.trigger', 'deployments.read',
    'databases.read',
    'config.read',
    'alerts.list',
    'logs.read', 'metrics.read',
    'auth.login',
  ],
  viewer: [
    'projects.list', 'projects.read',
    'deployments.read',
    'logs.read',
    'metrics.read',
    'auth.login',
  ],
};

/**
 * Named role gates: the routes that admit people by built-in role rather than by RBAC permission.
 * Each route that used a literal role list now names one of these, so the portal can ask for the
 * same name (`/users/me` returns the gates a person passes in `permissions`).
 *
 * Admins always pass a role gate, so they are not listed. An empty list means admins only.
 * Agent tokens never pass a plain role gate (see expressRequireRole); requireAgentScopeOrRole
 * accepts a gate for its human side.
 *
 * Names start with `role.` so they never collide with an RBAC permission above.
 * tests/unit/role-parity.test.ts records which gate each route uses and who it admits.
 */
const DEVOPS = 'devops';
const TECH_LEAD = 'tech_lead';
const DEVELOPER = 'developer';

export const ROLE_GATES = {
  // People and access
  'role.users.list': [DEVOPS, TECH_LEAD],
  'role.users.manage': [DEVOPS],
  'role.users.mfa-reset': [],
  'role.settings.mfa.read': [DEVOPS],
  'role.settings.mfa.manage': [],
  'role.oauth.signing-key.rotate': [],
  'role.license.read': [],

  // Projects
  'role.projects.create': [DEVOPS, TECH_LEAD],
  'role.projects.delete': [DEVOPS],
  'role.sdk-tokens.manage': [DEVOPS, TECH_LEAD],
  'role.project-secrets.write': [DEVOPS, TECH_LEAD],
  'role.usage.quota.update': [DEVOPS, TECH_LEAD],

  // Deployments
  'role.deployments.trigger': [DEVOPS, TECH_LEAD, DEVELOPER],
  'role.deployments.terminate': [DEVOPS, TECH_LEAD, DEVELOPER],
  'role.deployments.rollback': [DEVOPS, TECH_LEAD],
  'role.deployments.restart': [DEVOPS],
  'role.deployments.scale': [DEVOPS],
  'role.autoscaling.update': [DEVOPS],
  'role.app-resources.update': [DEVOPS],
  'role.app-commands.run': [DEVOPS, TECH_LEAD],

  // Configuration
  'role.config.update': [DEVOPS, TECH_LEAD],
  'role.config.delete': [DEVOPS],
  'role.config.feature-flags': [DEVOPS, TECH_LEAD],
  'role.cicd.register-webhook': [DEVOPS, TECH_LEAD],

  // Alerts and reports
  'role.alerts.write': [DEVOPS, TECH_LEAD],
  'role.alerts.delete': [DEVOPS],
  'role.bug-reports.delete': [DEVOPS, TECH_LEAD],
  'role.audit-logs.read': [DEVOPS, TECH_LEAD],

  // Databases and backups
  'role.databases.provision': [DEVOPS],
  'role.databases.backup': [DEVOPS],
  'role.databases.restore': [DEVOPS],
  'role.db-connections.manage': [DEVOPS],
  'role.backups.read': [DEVOPS],
  'role.backups.configure': [],

  // Cluster and platform
  'role.bootstrap.init': [DEVOPS],
  'role.bootstrap.read': [DEVOPS],
  'role.cluster.read': [DEVOPS],
  'role.cluster.pods.delete': [DEVOPS],
  'role.metrics.jobs.read': [DEVOPS],
  'role.dns-records.read': [DEVOPS],
  'role.platform.upgrade': [],
  'role.usage.read': [DEVOPS],
  'role.usage.settings': [DEVOPS],

  // Settings
  'role.settings.email': [],
  'role.settings.integrations.read': [DEVOPS],
  'role.settings.integrations.update': [DEVOPS],
  'role.settings.rotate-secrets': [DEVOPS],
  'role.settings.storage': [DEVOPS],
  'role.settings.git.read': [DEVOPS],
  'role.settings.git.manage': [],
  'role.git.repositories.list': [DEVOPS, TECH_LEAD],

  // Assistants and agents
  'role.agent-tokens.manage': [DEVOPS],
  'role.agent-actions.review': [DEVOPS, TECH_LEAD],
  'role.agent-commands.review': [DEVOPS, TECH_LEAD],
  'role.agent-commands.operate': [DEVOPS],
} as const satisfies Record<string, readonly string[]>;

export type RoleGate = keyof typeof ROLE_GATES;

export function isRoleGate(name: unknown): name is RoleGate {
  return typeof name === 'string' && Object.prototype.hasOwnProperty.call(ROLE_GATES, name);
}

/** Every built-in role a gate admits, admin first. */
export function rolesForGate(gate: RoleGate): string[] {
  return ['admin', ...(ROLE_GATES[gate] as readonly string[]).filter((r) => r !== 'admin')];
}

/** Whether a built-in role passes a gate (admins always do). */
export function rolePassesGate(role: string | null | undefined, gate: RoleGate): boolean {
  return !!role && rolesForGate(gate).includes(role);
}

/** The role gates a built-in role passes, for `/users/me`. */
export function gatesForRole(role: string | null | undefined): RoleGate[] {
  return (Object.keys(ROLE_GATES) as RoleGate[]).filter((g) => rolePassesGate(role, g));
}
