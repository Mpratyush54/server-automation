import { UserRole } from '../entities/User';
import { ProjectAccessRole } from '../entities/ProjectMember';
import { isValidEnvKey } from './environment-vars';
import { AutoscalingError, validateAutoscaling } from './autoscaling';

/**
 * Typed actions an AI agent may request (routes/agent-actions.ts). Each one waits for a person to
 * approve it in the portal; the API then carries it out through its own route, as the person the
 * agent acts for (lib/agent-action-exec.ts), so the normal role, project and audit checks apply.
 *
 * This module is pure: parsing, the approval rules and the HTTP request to replay.
 */
export const AGENT_ACTION_TYPES = ['deploy', 'rollback', 'env.set', 'env.unset', 'deploy_folder.set', 'autoscaling.set'] as const;
export type AgentActionType = typeof AGENT_ACTION_TYPES[number];

/** One scope per kind of action, granted on agent tokens and remote MCP connections. */
export const AGENT_ACTION_SCOPES = ['actions:deploy', 'actions:rollback', 'actions:env', 'actions:deploy-folder', 'actions:autoscaling'] as const;

/** Pending actions expire after this long (AGENT_ACTION_TTL_MINUTES, default 60). */
export function agentActionTtlMs(): number {
  const n = Number(process.env.AGENT_ACTION_TTL_MINUTES);
  return (Number.isFinite(n) && n > 0 ? Math.min(n, 24 * 60) : 60) * 60_000;
}

/**
 * Destructive actions and commands must be approved by someone other than the person the agent
 * acts for. AGENT_APPROVAL_ALLOW_OWNER=1 lifts that for single-operator installs.
 */
export function ownerMayApproveDestructive(): boolean {
  return process.env.AGENT_APPROVAL_ALLOW_OWNER === '1' || process.env.AGENT_APPROVAL_ALLOW_OWNER === 'true';
}

export class ActionInputError extends Error {
  constructor(message: string, public status = 400) { super(message); }
}

export interface ParsedAction {
  params: Record<string, unknown>;
  /** Write-only value (env.set): stored encrypted, never in params or responses. */
  value?: string;
  /** Environment the action targets, when it has one (looked up by the route). */
  environmentId?: string | null;
  environmentName?: string | null;
}

export interface ActionHttpRequest {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  /** Path below /api. */
  path: string;
  body?: Record<string, unknown>;
  query?: Record<string, string>;
}

export interface ActionContext {
  /** Name of the target environment (production makes deploys and variable changes destructive). */
  environmentName?: string | null;
}

export interface AgentActionDef {
  type: AgentActionType;
  scope: typeof AGENT_ACTION_SCOPES[number];
  /** MCP tool that submits it. */
  tool: string;
  label: string;
  /** Global roles the person the agent acts for needs (the target route checks them again). */
  ownerRoles: UserRole[];
  /** Global roles that may approve. */
  approverRoles: UserRole[];
  /** Project role the approver needs on the target project. */
  approverProjectRole: ProjectAccessRole;
  parse(raw: Record<string, unknown>): ParsedAction;
  destructive(params: Record<string, unknown>, ctx: ActionContext): boolean;
  summary(params: Record<string, unknown>, ctx: ActionContext): string;
  request(params: Record<string, unknown>, value: string | undefined, reason: string): ActionHttpRequest;
}

const ALL_WRITERS = [UserRole.ADMIN, UserRole.DEVOPS, UserRole.TECH_LEAD, UserRole.DEVELOPER];
const LEADS = [UserRole.ADMIN, UserRole.DEVOPS, UserRole.TECH_LEAD];
const OPS = [UserRole.ADMIN, UserRole.DEVOPS];
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const REF_RE = /^[A-Za-z0-9][A-Za-z0-9._/@+-]{0,199}$/;
const SHA_RE = /^[0-9a-f]{7,64}$/i;
const TAG_RE = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/;
const MAX_VALUE_BYTES = 64 * 1024;

function str(raw: Record<string, unknown>, key: string, required: boolean): string | undefined {
  const v = raw[key];
  if (v === undefined || v === null || v === '') {
    if (required) throw new ActionInputError(`${key} is required`);
    return undefined;
  }
  if (typeof v !== 'string') throw new ActionInputError(`${key} must be a string`);
  return v.trim();
}

function uuid(raw: Record<string, unknown>, key: string, required = true): string | undefined {
  const v = str(raw, key, required);
  if (v !== undefined && !UUID_RE.test(v)) throw new ActionInputError(`${key} must be a UUID`);
  return v;
}

function matching(raw: Record<string, unknown>, key: string, re: RegExp, rule: string): string | undefined {
  const v = str(raw, key, false);
  if (v !== undefined && !re.test(v)) throw new ActionInputError(`${key} ${rule}`);
  return v;
}

/** Repository-relative folder: no absolute paths, no `..`, plain characters only. */
export function parseDeployFolder(v: unknown, required: boolean): string | undefined {
  if (v === undefined || v === null || v === '') {
    if (required) throw new ActionInputError('deployFolder is required');
    return undefined;
  }
  if (typeof v !== 'string') throw new ActionInputError('deployFolder must be a string');
  const folder = v.trim().replace(/\/+$/, '');
  if (!folder || folder.length > 200 || folder.startsWith('/') || !/^[A-Za-z0-9._/-]+$/.test(folder)
    || folder.split('/').some((part) => part === '' || part === '.' || part === '..')) {
    throw new ActionInputError('deployFolder must be a relative folder in the repository (letters, digits, . _ - /, no ..)');
  }
  return folder;
}

function compact(o: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));
}

const isProduction = (ctx: ActionContext) => String(ctx.environmentName || '').toLowerCase() === 'production';
const envLabel = (p: Record<string, unknown>, ctx: ActionContext) => ctx.environmentName || p.environmentName || p.environmentId || 'global';

export const AGENT_ACTIONS: Record<AgentActionType, AgentActionDef> = {
  deploy: {
    type: 'deploy',
    scope: 'actions:deploy',
    tool: 'platform_request_deploy',
    label: 'Deploy',
    ownerRoles: ALL_WRITERS,
    approverRoles: LEADS,
    approverProjectRole: ProjectAccessRole.DEVELOPER,
    parse(raw) {
      const projectId = uuid(raw, 'projectId')!;
      const environmentId = uuid(raw, 'environmentId', false);
      const environmentName = str(raw, 'environmentName', false);
      if (!environmentId && !environmentName) throw new ActionInputError('environmentId or environmentName is required');
      const params = compact({
        projectId,
        environmentId,
        environmentName,
        ref: matching(raw, 'ref', REF_RE, 'must be a branch, tag or ref name'),
        commitSha: matching(raw, 'commitSha', SHA_RE, 'must be a hex commit SHA'),
        imageTag: matching(raw, 'imageTag', TAG_RE, 'must be an image tag'),
        version: matching(raw, 'version', TAG_RE, 'must be a version label'),
        deployFolder: parseDeployFolder(raw.deployFolder, false),
      });
      return { params, environmentId: environmentId ?? null, environmentName: environmentName ?? null };
    },
    destructive: (_p, ctx) => isProduction(ctx),
    summary: (p, ctx) => `Deploy ${p.imageTag ? `image ${p.imageTag}` : p.commitSha ? `commit ${String(p.commitSha).slice(0, 12)}` : `ref ${p.ref || 'default branch'}`}`
      + ` to ${envLabel(p, ctx)}${p.deployFolder ? ` from folder ${p.deployFolder}` : ''}`,
    request: (p) => ({
      method: 'POST',
      path: '/deploy',
      body: compact({
        projectId: p.projectId,
        environmentId: p.environmentId,
        environmentName: p.environmentName,
        branch: p.ref,
        commitSha: p.commitSha,
        imageTag: p.imageTag,
        version: p.version,
        // gitPath is today's per-deploy folder; deployFolder is passed through for the
        // per-environment deploy folder (accepted by newer APIs, ignored by older ones).
        gitPath: p.deployFolder,
        deployFolder: p.deployFolder,
        metadata: { requestedVia: 'agent-action' },
      }),
    }),
  },
  rollback: {
    type: 'rollback',
    scope: 'actions:rollback',
    tool: 'platform_request_rollback',
    label: 'Roll back',
    ownerRoles: LEADS,
    approverRoles: LEADS,
    approverProjectRole: ProjectAccessRole.DEVOPS,
    parse(raw) {
      return { params: { projectId: uuid(raw, 'projectId')!, deploymentId: uuid(raw, 'deploymentId')! } };
    },
    destructive: () => true,
    summary: (p) => `Roll back deployment ${p.deploymentId} to the previous successful release`,
    request: (p, _v, reason) => ({ method: 'POST', path: '/rollback', body: { deploymentId: p.deploymentId, reason } }),
  },
  'env.set': {
    type: 'env.set',
    scope: 'actions:env',
    tool: 'platform_request_env_set',
    label: 'Set variable',
    ownerRoles: ALL_WRITERS,
    approverRoles: LEADS,
    approverProjectRole: ProjectAccessRole.DEVELOPER,
    parse(raw) {
      const projectId = uuid(raw, 'projectId')!;
      const key = str(raw, 'key', true)!;
      if (!isValidEnvKey(key)) throw new ActionInputError('key must start with a letter or underscore and contain only letters, digits, _ . - (max 200)');
      if (typeof raw.value !== 'string') throw new ActionInputError('value must be a string');
      if (Buffer.byteLength(raw.value, 'utf8') > MAX_VALUE_BYTES) throw new ActionInputError('value is larger than 64 KiB');
      const secret = raw.secret === undefined ? true : raw.secret;
      if (typeof secret !== 'boolean') throw new ActionInputError('secret must be a boolean');
      const environmentId = uuid(raw, 'environmentId', false) ?? null;
      return { params: { projectId, key, secret, environmentId }, value: raw.value, environmentId };
    },
    destructive: (_p, ctx) => isProduction(ctx),
    summary: (p, ctx) => `Set ${p.secret ? 'secret' : 'variable'} ${p.key} in ${envLabel(p, ctx)} (value hidden)`,
    request: (p, value) => ({
      method: 'PUT',
      path: `/projects/${encodeURIComponent(String(p.projectId))}/environment/${encodeURIComponent(String(p.key))}`,
      body: { secret: p.secret, value: value ?? '', environmentId: p.environmentId ?? null },
    }),
  },
  'env.unset': {
    type: 'env.unset',
    scope: 'actions:env',
    tool: 'platform_request_env_unset',
    label: 'Remove variable',
    ownerRoles: ALL_WRITERS,
    approverRoles: LEADS,
    approverProjectRole: ProjectAccessRole.DEVELOPER,
    parse(raw) {
      const projectId = uuid(raw, 'projectId')!;
      const key = str(raw, 'key', true)!;
      if (!isValidEnvKey(key)) throw new ActionInputError('key is not a valid variable name');
      const type = raw.type === undefined ? 'secret' : raw.type;
      if (type !== 'plain' && type !== 'secret') throw new ActionInputError('type must be plain or secret');
      const environmentId = uuid(raw, 'environmentId', false) ?? null;
      return { params: { projectId, key, type, environmentId }, environmentId };
    },
    destructive: () => true,
    summary: (p, ctx) => `Remove ${p.type} ${p.key} from ${envLabel(p, ctx)}`,
    request: (p) => ({
      method: 'DELETE',
      path: `/projects/${encodeURIComponent(String(p.projectId))}/environment/${encodeURIComponent(String(p.key))}`,
      query: compact({ type: p.type, environmentId: p.environmentId ?? undefined }) as Record<string, string>,
    }),
  },
  'deploy_folder.set': {
    type: 'deploy_folder.set',
    scope: 'actions:deploy-folder',
    tool: 'platform_request_deploy_folder',
    label: 'Change deploy folder',
    ownerRoles: LEADS,
    approverRoles: LEADS,
    approverProjectRole: ProjectAccessRole.DEVOPS,
    parse(raw) {
      const projectId = uuid(raw, 'projectId')!;
      const environmentId = uuid(raw, 'environmentId')!;
      return { params: { projectId, environmentId, deployFolder: parseDeployFolder(raw.deployFolder, true) }, environmentId };
    },
    destructive: (_p, ctx) => isProduction(ctx),
    summary: (p, ctx) => `Deploy ${envLabel(p, ctx)} from folder ${p.deployFolder}`,
    request: (p) => ({
      method: 'PUT',
      path: `/projects/${encodeURIComponent(String(p.projectId))}/environments/${encodeURIComponent(String(p.environmentId))}/deploy-folder`,
      body: { deployFolder: p.deployFolder },
    }),
  },
  'autoscaling.set': {
    type: 'autoscaling.set',
    scope: 'actions:autoscaling',
    tool: 'platform_request_autoscaling',
    label: 'Change autoscaling',
    ownerRoles: OPS,
    approverRoles: OPS,
    approverProjectRole: ProjectAccessRole.DEVOPS,
    parse(raw) {
      const projectId = uuid(raw, 'projectId')!;
      const environmentId = uuid(raw, 'environmentId')!;
      let settings;
      try {
        // Previews allow scale-to-zero; the route checks again with the real environment.
        settings = validateAutoscaling(raw.settings, true);
      } catch (err) {
        throw new ActionInputError(err instanceof AutoscalingError ? `settings: ${err.message}` : 'settings are invalid');
      }
      return { params: { projectId, environmentId, settings }, environmentId };
    },
    destructive: () => false,
    summary: (p, ctx) => {
      const s = p.settings as Record<string, unknown>;
      return `${s.enabled ? 'Enable' : 'Disable'} autoscaling in ${envLabel(p, ctx)} (replicas ${s.minReplicas}-${s.maxReplicas})`;
    },
    request: (p) => ({
      method: 'PUT',
      path: `/projects/${encodeURIComponent(String(p.projectId))}/environments/${encodeURIComponent(String(p.environmentId))}/autoscaling`,
      body: p.settings as Record<string, unknown>,
    }),
  },
};

export function isAgentActionType(v: unknown): v is AgentActionType {
  return typeof v === 'string' && (AGENT_ACTION_TYPES as readonly string[]).includes(v);
}

/** Strip anything value-like from a route response before it is stored or returned. */
export function sanitizeActionResult(body: unknown, depth = 0): unknown {
  if (depth > 6 || body === null || typeof body !== 'object') return typeof body === 'string' ? body.slice(0, 2000) : body;
  if (Array.isArray(body)) return body.slice(0, 50).map((v) => sanitizeActionResult(v, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(body as Record<string, unknown>)) {
    if (/^(value|token|password|secret(value)?|plaintext)$/i.test(k)) continue;
    out[k] = sanitizeActionResult(v, depth + 1);
  }
  return out;
}
