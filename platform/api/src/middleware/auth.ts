import { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import { getDb } from '../config/database';
import { User, UserRole } from '../entities/User';
import { Role } from '../entities/Role';
import { AuditLog } from '../entities/AuditLog';
import { AgentToken } from '../entities/AgentToken';
import { SdkCredential, SdkTokenKind, normalizeSdkTokenKind } from '../entities/SdkCredential';
import { Project } from '../entities/Project';
import { Environment } from '../entities/Environment';
import { Permission, ROLE_PRESETS, RoleGate, rolesForGate } from '../config/permissions';
import { getJwtSecret } from '../config/security-env';
import { PermissionInvalidationBus, permissionPubSubEnabled } from '../lib/perm-invalidation';
import { ACCESS_TOKEN_PREFIX, verifyAccessToken } from '../lib/mcp-oauth';
import { isInternalMcpRequest } from '../lib/mcp-internal';
import { actAsGrantFor, ActAsGrant } from '../lib/agent-act-as';
import { AuditAgentContext, currentAuditAgent, runWithAuditAgent, withAgentAttribution } from '../lib/audit-context';
import { hintForMissingRole, hintForMissingScopes } from '../lib/denial-hints';
import { agentTokenScopesFor, rolesForScope } from '../lib/mcp-scopes';

/** Only stored, revocable SDK credentials are accepted (see POST /projects/:id/tokens). */
export const SDK_TOKEN_PREFIXES = ['sdk_live_', 'sdk_test_'];
const PERMISSION_CACHE_TTL_MS = 60_000;
export const AGENT_TOKEN_PREFIX = 'plat_agent_';
/** Characters of the raw token used for DB lookup (includes plat_agent_). */
export const AGENT_TOKEN_LOOKUP_LEN = 20;

/**
 * Credentials could not be checked because a dependency (usually the database) failed.
 * That says nothing about the credential, so it is answered 503, never 401: clients treat a
 * 401 as "signed out" and would drop a valid session during a brief outage.
 */
export const AUTH_UNAVAILABLE = {
  error: 'auth_unavailable',
  message: 'Sign-in could not be checked right now. Retry in a few seconds.',
} as const;

export function sendAuthUnavailable(res: Response, err?: unknown) {
  if (err) console.warn('[auth] credential check failed:', err instanceof Error ? err.message : String(err));
  res.set('Retry-After', '5');
  return res.status(503).json(AUTH_UNAVAILABLE);
}

/**
 * A non-human caller: a stored agent token (`plat_agent_*`), or an AI assistant connected through
 * the remote MCP endpoint (`kind: 'mcp_grant'`). A connected assistant acts for the person who
 * approved it (`delegatedUser`): its scopes are capped by that person's role and it only sees
 * projects that person can see. It never gets `req.user`, so human-only checks stay closed.
 */
export interface AgentPrincipal {
  /** agent_tokens.id, or mcp_grants.id for a connected assistant. */
  id: string;
  name: string;
  /**
   * Scopes in effect for this request. For an agent token with an owner: the lower of the token's
   * scopes and the owner's current role (lib/mcp-scopes.ts agentTokenScopesFor).
   */
  scopes: string[];
  /** Agent tokens only: the scopes stored on the token, before the owner's role cap. */
  grantedScopes?: string[];
  tokenPrefix: string;
  kind?: 'agent_token' | 'mcp_grant';
  /** Connected assistants only: public OAuth client_id. */
  clientId?: string;
  /** Connected assistants only: the approving person (current role). */
  delegatedUser?: { id: string; role: UserRole; roleId: string | null; name: string; email: string };
  /**
   * Agent tokens only: the person who created the token. The token acts on their behalf: audit
   * entries name them, and approved actions run with their authority (lib/agent-action-exec.ts).
   * Null for tokens created before ownership was recorded.
   */
  owner?: { id: string; role: UserRole; name: string; email: string } | null;
}

/** The person an agent principal acts for: the connection's approver, or the token's owner. */
export function agentActingFor(agent: AgentPrincipal | undefined | null): { id: string; role: UserRole; name: string; email: string } | null {
  if (!agent) return null;
  if (agent.delegatedUser) return agent.delegatedUser;
  return agent.owner || null;
}

function auditContextFor(agent: AgentPrincipal): AuditAgentContext {
  const person = agentActingFor(agent);
  return {
    agent: { kind: agent.kind === 'mcp_grant' ? 'mcp_grant' : 'agent_token', id: agent.id, name: agent.name },
    onBehalfOf: person ? { id: person.id, name: person.name, email: person.email } : null,
  };
}

export interface AuthenticatedRequest extends Request {
  user?: {
    id: string;
    role: UserRole;
    roleId: string | null;
    name: string;
    email: string;
  };
  /** True when authenticated via a stored SDK credential (sdkTokenAuth). */
  sdkToken?: boolean;
  /** Project UUID the SDK credential is bound to (set only by sdkTokenAuth). */
  projectId?: string;
  /** Project name the SDK credential is bound to (set only by sdkTokenAuth). */
  sdkProjectName?: string;
  /** Kind of the SDK credential (set only by sdkTokenAuth): `server` or `browser`. */
  sdkTokenKind?: SdkTokenKind;
  /**
   * Environment an environment-bound SDK credential (the platform-managed `cairn-sdk` token) is
   * limited to (set only by sdkTokenAuth). Undefined for project-wide tokens.
   */
  sdkEnvironment?: { id: string; name: string };
  /** Set by allowBrowserSdkToken: this route accepts browser SDK tokens. */
  browserSdkTokenAllowed?: boolean;
  agentToken?: AgentPrincipal;
  /** True when authenticated via human JWT (not agent token / SDK). */
  humanJwt?: boolean;
  /** Session JWT authentication context (#24): methods, auth time, enrolment-only restriction. */
  session?: {
    amr: string[];
    /** Seconds since epoch; null for sessions issued before MFA support. */
    authTime: number | null;
    mfaEnroll: boolean;
  };
}

/** Default max age of the second factor for step-up protected actions (MFA_STEP_UP_MAX_AGE_SEC). */
export function stepUpMaxAgeSec(): number {
  const n = Number(process.env.MFA_STEP_UP_MAX_AGE_SEC);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 15 * 60;
}

/** Endpoints an enrolment-only session (`mfa_enroll`) may call. */
export function allowedDuringEnrollment(method: string, path: string): boolean {
  const p = path.split('?')[0].replace(/\/+$/, '');
  if (/\/auth\/mfa\/(status|enroll|verify)$/.test(p)) return true;
  return method === 'GET' && /\/users\/me$/.test(p);
}

// Short-lived per-process permission cache: userId → { permissions, expiresAt }. Not shared
// state: invalidations reach every replica over Redis pub/sub (lib/perm-invalidation.ts).
const permCache = new Map<string, { permissions: Set<string>; expiresAt: number }>();

function dropLocalPermissions(userId?: string) {
  if (userId) permCache.delete(userId);
  else permCache.clear();
}

export const permissionInvalidationBus = new PermissionInvalidationBus(dropLocalPermissions);

/**
 * Whether the local cache may be used. With Redis (multi-replica) only while the invalidation
 * subscription is live; otherwise fail open to the database so a missed invalidation can never
 * keep a revoked permission alive.
 */
function permissionCacheUsable(): boolean {
  if (!permissionPubSubEnabled()) return true;
  void permissionInvalidationBus.start();
  return permissionInvalidationBus.isReady();
}

export async function getUserPermissions(user: { id: string; role: UserRole; roleId: string | null }): Promise<Set<string>> {
  const useCache = permissionCacheUsable();
  const cached = useCache ? permCache.get(user.id) : undefined;
  if (cached && cached.expiresAt > Date.now()) {
    return cached.permissions;
  }

  const perms = new Set<string>();

  // Start with role preset permissions
  const preset = ROLE_PRESETS[user.role];
  if (preset) {
    for (const p of preset) perms.add(p);
  }

  // If user has a custom role, merge its permissions
  // A lookup failure propagates: caching the preset-only set would silently strip a custom
  // role's permissions for the whole cache TTL after a brief database outage.
  if (user.roleId) {
    const ds = await getDb();
    const role = await ds.getRepository(Role).findOne({ where: { id: user.roleId } });
    if (role && role.permissions) {
      for (const p of role.permissions) perms.add(p);
    }
  }

  if (useCache) permCache.set(user.id, { permissions: perms, expiresAt: Date.now() + PERMISSION_CACHE_TTL_MS });
  return perms;
}

/** Invalidate locally and on every other replica (best-effort pub/sub; TTL bounds staleness). */
export function clearPermissionCache(userId?: string) {
  dropLocalPermissions(userId);
  if (permissionPubSubEnabled()) void permissionInvalidationBus.publish(userId);
}

/**
 * Validate a raw `plat_agent_*` token (prefix lookup + bcrypt) and record its use.
 * Shared by the API's bearer auth and the remote MCP endpoint's bearer fallback.
 */
export async function verifyAgentToken(
  rawToken: string,
): Promise<{ ok: true; agent: AgentPrincipal } | { ok: false; error: string; unavailable?: boolean }> {
  const prefix = rawToken.slice(0, AGENT_TOKEN_LOOKUP_LEN);
  if (prefix.length < AGENT_TOKEN_LOOKUP_LEN) {
    return { ok: false, error: 'Unauthorized: Invalid agent token' };
  }
  try {
    const ds = await getDb();
    const repo = ds.getRepository(AgentToken);
    const record = await repo.findOne({ where: { tokenPrefix: prefix } });
    if (!record || !record.isActive || record.revokedAt) {
      return { ok: false, error: 'Unauthorized: Invalid or revoked agent token' };
    }
    if (record.expiresAt && record.expiresAt.getTime() < Date.now()) {
      return { ok: false, error: 'Unauthorized: Agent token expired' };
    }
    const valid = await bcrypt.compare(rawToken, record.tokenHash);
    if (!valid) {
      return { ok: false, error: 'Unauthorized: Invalid agent token' };
    }
    // The token belongs to the person who created it and never does more than that person's
    // current role allows: a removed or deactivated owner disables their tokens, and a role
    // change narrows them on the next request.
    let owner: AgentPrincipal['owner'] = null;
    const grantedScopes = Array.isArray(record.scopes) ? record.scopes : [];
    let scopes = grantedScopes;
    if (record.createdByUserId) {
      const user = await ds.getRepository(User).findOne({ where: { id: record.createdByUserId } });
      if (!user) {
        return { ok: false, error: 'Unauthorized: The owner of this agent token no longer exists' };
      }
      if (user.isActive === false) {
        return { ok: false, error: 'Unauthorized: The owner of this agent token is deactivated' };
      }
      owner = { id: user.id, role: user.role, name: user.name, email: user.email };
      scopes = agentTokenScopesFor(grantedScopes, user.role);
    }
    record.lastUsedAt = new Date();
    await repo.save(record).catch(() => {});
    return {
      ok: true,
      agent: {
        id: record.id,
        name: record.name,
        scopes,
        grantedScopes,
        tokenPrefix: record.tokenPrefix,
        kind: 'agent_token',
        owner,
      },
    };
  } catch (err) {
    console.warn('[auth] agent token check failed:', err instanceof Error ? err.message : String(err));
    return { ok: false, error: 'Could not validate agent token', unavailable: true };
  }
}

async function authenticateAgentToken(rawToken: string, req: AuthenticatedRequest, res: Response, next: NextFunction) {
  const result = await verifyAgentToken(rawToken);
  if (result.ok === false) {
    if (result.unavailable) return sendAuthUnavailable(res);
    return res.status(401).json({ error: result.error });
  }
  req.agentToken = result.agent;
  return runWithAuditAgent(auditContextFor(result.agent), () => next());
}

/**
 * Remote MCP access tokens (`cairn_at_*`) are audience-bound to /mcp. The API accepts them only
 * on the loopback calls routes/mcp.ts makes while running a tool for that assistant.
 */
async function authenticateMcpAccessToken(rawToken: string, req: AuthenticatedRequest, res: Response, next: NextFunction) {
  if (!isInternalMcpRequest(req)) {
    return res.status(401).json({ error: 'Unauthorized: This token is only valid on the MCP endpoint' });
  }
  try {
    const principal = await verifyAccessToken(rawToken);
    if (!principal) {
      return res.status(401).json({ error: 'Unauthorized: Invalid, expired or revoked connection' });
    }
    req.agentToken = {
      id: principal.grantId,
      name: principal.clientName,
      scopes: principal.scopes,
      tokenPrefix: 'mcp',
      kind: 'mcp_grant',
      clientId: principal.clientId,
      delegatedUser: principal.user,
    };
  } catch (err) {
    return sendAuthUnavailable(res, err);
  }
  return runWithAuditAgent(auditContextFor(req.agentToken!), () => next());
}

/**
 * The API carrying out an approved agent action (loopback only, see lib/agent-act-as.ts): the
 * request runs as the person the agent acts for, with that person's current role.
 */
async function authenticateActAs(grant: ActAsGrant, req: AuthenticatedRequest, res: Response, next: NextFunction) {
  try {
    const ds = await getDb();
    const user = await ds.getRepository(User).findOne({ where: { id: grant.userId } });
    if (!user) return res.status(401).json({ error: 'Unauthorized: User not found' });
    if (user.isActive === false) return res.status(403).json({ error: 'Account is inactive. Contact an administrator.' });
    req.user = { id: user.id, role: user.role, roleId: user.roleId, name: user.name, email: user.email };
    req.humanJwt = true;
    // No second factor: routes that need a fresh step-up refuse approved agent actions.
    req.session = { amr: ['agent_action'], authTime: null, mfaEnroll: false };
  } catch (err) {
    return sendAuthUnavailable(res, err);
  }
  return runWithAuditAgent(grant.audit, () => next());
}

export async function expressAuthenticate(req: Request, res: Response, next: NextFunction) {
  const actAs = actAsGrantFor(req);
  if (actAs) return authenticateActAs(actAs, req as AuthenticatedRequest, res, next);
  const auth = req.headers.authorization;
  if (!auth?.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Unauthorized: Missing token' });
  }
  const token = auth.substring(7);

  if (token.startsWith(AGENT_TOKEN_PREFIX)) {
    return authenticateAgentToken(token, req as AuthenticatedRequest, res, next);
  }
  if (token.startsWith(ACCESS_TOKEN_PREFIX)) {
    return authenticateMcpAccessToken(token, req as AuthenticatedRequest, res, next);
  }

  // SDK credentials are NOT accepted on human endpoints — they are only valid on
  // routes that explicitly use sdkTokenAuth / sdkOrUserAuthenticate.
  let decoded: any;
  try {
    decoded = jwt.verify(token, getJwtSecret());
  } catch {
    return res.status(401).json({ error: 'Unauthorized: Invalid or expired token' });
  }
  try {
    // Only session tokens: MFA challenge tokens (typ/aud) and anything without a user id are refused.
    if (!decoded || typeof decoded !== 'object' || typeof decoded.id !== 'string' || !decoded.id || decoded.typ || decoded.aud) {
      return res.status(401).json({ error: 'Unauthorized: Invalid or expired token' });
    }
    if (decoded.mfa_enroll === true && !allowedDuringEnrollment(req.method, req.originalUrl || req.url)) {
      return res.status(403).json({
        error: 'mfa_enrollment_required',
        message: 'Your role requires multi-factor authentication. Enrol an authenticator app to continue.',
      });
    }
    const ds = await getDb();
    const repo = ds.getRepository(User);
    const user = await repo.findOne({ where: { id: decoded.id } });
    if (!user) {
      return res.status(401).json({ error: 'Unauthorized: User not found' });
    }
    if (user.isActive === false) {
      return res.status(403).json({ error: 'Account is inactive. Contact an administrator.' });
    }

    (req as AuthenticatedRequest).user = {
      id: user.id,
      role: user.role,
      roleId: user.roleId,
      name: user.name,
      email: user.email,
    };
    (req as AuthenticatedRequest).humanJwt = true;
    (req as AuthenticatedRequest).session = {
      amr: Array.isArray(decoded.amr) ? decoded.amr.filter((m: unknown) => typeof m === 'string') : [],
      authTime: typeof decoded.auth_time === 'number' ? decoded.auth_time : null,
      mfaEnroll: decoded.mfa_enroll === true,
    };
  } catch (err) {
    return sendAuthUnavailable(res, err);
  }
  next();
}

/**
 * Description attached to every access-gate middleware, read by tests/unit/role-parity.test.ts to
 * list each route's gate. It has no effect on the request.
 */
export interface GateInfo {
  kind: 'role' | 'permission' | 'agentScopeOrRole' | 'humanRoleIfHuman';
  /** Named gate or permission(s) from config/permissions.ts, when the route uses one. */
  name?: string;
  scopes?: string[];
}

export const GATE_INFO = Symbol.for('cairn.gateInfo');

export function tagGate<T extends Function>(fn: T, info: GateInfo): T {
  (fn as any)[GATE_INFO] = info;
  return fn;
}

export function gateInfoOf(fn: unknown): GateInfo | undefined {
  return typeof fn === 'function' ? (fn as any)[GATE_INFO] : undefined;
}

export function expressRequireRole(roles: UserRole[]) {
  return tagGate((req: Request, res: Response, next: NextFunction) => {
    const authReq = req as AuthenticatedRequest;
    if (authReq.agentToken) {
      return res.status(403).json({ error: 'Forbidden: Agent tokens cannot use role-gated human endpoints' });
    }
    const user = authReq.user;
    if (!user) {
      return res.status(401).json({ error: 'Unauthorized: Not authenticated' });
    }
    if (user.role === UserRole.ADMIN || roles.includes(user.role)) {
      return next();
    }
    return res.status(403).json({ error: 'Forbidden: Insufficient permissions' });
  }, { kind: 'role' });
}

/** Built-in roles for a named gate in config/permissions.ts, typed for the role middleware. */
export function gateRoles(gate: RoleGate): UserRole[] {
  return rolesForGate(gate) as UserRole[];
}

/**
 * A named role gate from config/permissions.ts (ROLE_GATES): same behaviour as expressRequireRole
 * with that gate's roles. Prefer this over a literal role list so the portal can check the same name.
 */
export function requireRoleGate(gate: RoleGate) {
  return tagGate(expressRequireRole(gateRoles(gate)), { kind: 'role', name: gate });
}

/**
 * Allow either a human JWT with one of the roles, or an agent token with ANY of the listed scopes.
 * Used for MCP-facing read endpoints (pods, audit logs, etc.).
 */
export function requireAgentScopeOrRole(scopes: string[], rolesOrGate: UserRole[] | RoleGate) {
  const gate = typeof rolesOrGate === 'string' ? rolesOrGate : undefined;
  const roles = typeof rolesOrGate === 'string' ? gateRoles(rolesOrGate) : rolesOrGate;
  return tagGate((req: Request, res: Response, next: NextFunction) => {
    const authReq = req as AuthenticatedRequest;
    if (authReq.agentToken) {
      const agent = authReq.agentToken;
      const ok = agent.scopes.includes('*') || scopes.some((s) => agent.scopes.includes(s));
      if (!ok) {
        const capped = agentScopeCappedByRole(agent, scopes);
        if (capped) return res.status(403).json({ ...capped, requiredAnyOf: scopes });
        return res.status(403).json({
          error: 'Forbidden: Agent token missing required scopes',
          requiredAnyOf: scopes,
        });
      }
      // An agent never exceeds the role of the person it acts for: the approver of a connected
      // assistant, or the owner of an agent token.
      const person = agentActingFor(agent);
      if (person && person.role !== UserRole.ADMIN && !roles.includes(person.role)) {
        return res.status(403).json({
          error: agent.delegatedUser
            ? 'Forbidden: The person this assistant acts for lacks the required role'
            : 'Forbidden: The owner of this agent token lacks the required role',
          hint: hintForMissingRole(roles, person.name),
        });
      }
      return next();
    }
    return expressRequireRole(roles)(req, res, next);
  }, { kind: 'agentScopeOrRole', name: gate, scopes: [...scopes] });
}

export function requirePermission(...permissions: Permission[]) {
  return tagGate(async (req: Request, res: Response, next: NextFunction) => {
    const authReq = req as AuthenticatedRequest;

    // SDK credentials never satisfy RBAC permissions.
    if (authReq.sdkToken) {
      return res.status(403).json({
        error: 'Forbidden: SDK tokens cannot use permission-gated human endpoints',
        required: permissions,
      });
    }

    // Agent tokens use scope checks instead of RBAC permissions
    if (authReq.agentToken) {
      return res.status(403).json({
        error: 'Forbidden: Agent tokens cannot use permission-gated human endpoints',
        required: permissions,
      });
    }

    const user = authReq.user;
    if (!user) {
      return res.status(401).json({ error: 'Unauthorized: Not authenticated' });
    }

    let userPerms: Set<string>;
    try {
      userPerms = await getUserPermissions(user);
    } catch (err) {
      return sendAuthUnavailable(res, err);
    }
    if (!permissions.every((p) => userPerms.has(p))) {
      return res.status(403).json({
        error: 'Forbidden: Insufficient permissions',
        required: permissions,
      });
    }
    next();
  }, { kind: 'permission', name: permissions.join(',') });
}

/**
 * The refusal for scopes the agent token holds but its owner's current role no longer allows, or
 * null when the token simply lacks them.
 */
export function agentScopeCappedByRole(agent: AgentPrincipal, missing: string[]): { error: string; required: string[]; missing: string[]; hint: ReturnType<typeof hintForMissingRole> } | null {
  const granted = agent.grantedScopes;
  const owner = agent.owner;
  if (!granted || !owner) return null;
  const capped = missing.filter((s) => granted.includes(s) || granted.includes('*'));
  if (!capped.length) return null;
  return {
    error: `Forbidden: ${owner.name}'s role no longer allows what this token was given`,
    required: missing,
    missing,
    hint: hintForMissingRole(rolesForScope(capped[0]), owner.name),
  };
}

/** Require an agent token that includes all listed scopes. Human JWTs bypass scope checks. */
export function requireAgentScope(...scopes: string[]) {
  return (req: Request, res: Response, next: NextFunction) => {
    const authReq = req as AuthenticatedRequest;

    if (authReq.humanJwt && authReq.user) {
      return next();
    }

    const agent = authReq.agentToken;
    if (!agent) {
      return res.status(401).json({ error: 'Unauthorized: Agent token or human JWT required' });
    }

    const missing = scopes.filter((s) => !agent.scopes.includes(s) && !agent.scopes.includes('*'));
    if (missing.length > 0) {
      const capped = agentScopeCappedByRole(agent, missing);
      if (capped) return res.status(403).json(capped);
      return res.status(403).json({
        error: 'Forbidden: Agent token missing required scopes',
        required: scopes,
        missing,
        hint: hintForMissingScopes(missing),
      });
    }
    return next();
  };
}

/**
 * True when the request carries a human session whose second factor was confirmed within
 * `maxAgeSec` (default: stepUpMaxAgeSec()). Same rule as requireRecentMfa, for handlers that
 * degrade gracefully instead of failing. Agent/SDK tokens never count as a recent step-up.
 */
export function hasRecentMfa(req: Request, maxAgeSec?: number): boolean {
  const authReq = req as AuthenticatedRequest;
  if (!authReq.user || !authReq.humanJwt || authReq.agentToken || authReq.sdkToken) return false;
  const max = maxAgeSec ?? stepUpMaxAgeSec();
  const s = authReq.session;
  const now = Math.floor(Date.now() / 1000);
  return !!s && s.amr.includes('mfa') && typeof s.authTime === 'number'
    && s.authTime <= now + 60 && now - s.authTime <= max;
}

/**
 * Step-up (#24): a human session must carry a second factor (`amr` contains `mfa`) verified
 * within `maxAgeSec`, otherwise 401 `{ error: 'step_up_required' }` (POST /api/auth/mfa/step-up,
 * then retry). Agent tokens (plat_agent_*) and SDK credentials are non-interactive: they stay
 * governed by scopes and human approval and pass through unchanged.
 */
export function requireRecentMfa(maxAgeSec?: number) {
  return (req: Request, res: Response, next: NextFunction) => {
    const authReq = req as AuthenticatedRequest;
    if (authReq.agentToken || authReq.sdkToken) return next();
    if (!authReq.user || !authReq.humanJwt) {
      return res.status(401).json({ error: 'Unauthorized: Not authenticated' });
    }
    const max = maxAgeSec ?? stepUpMaxAgeSec();
    if (hasRecentMfa(authReq, max)) return next();
    return res.status(401).json({
      error: 'step_up_required',
      maxAgeSec: max,
      message: 'Confirm with your authenticator app (POST /api/auth/mfa/step-up), then retry.',
    });
  };
}

/** Require a human JWT — agent tokens are explicitly rejected. */
export function requireHumanJwt(req: Request, res: Response, next: NextFunction) {
  const authReq = req as AuthenticatedRequest;
  if (authReq.agentToken) {
    return res.status(403).json({
      error: 'Forbidden: This action requires a human JWT from password login. Agent tokens cannot approve or list pending commands.',
    });
  }
  if (!authReq.user || !authReq.humanJwt) {
    return res.status(401).json({ error: 'Unauthorized: Human JWT required' });
  }
  return next();
}

export async function logAudit(params: { userId?: string; action: string; targetType?: string; targetId?: string; metadata?: any; ip?: string }) {
  try {
    const ds = await getDb();
    const repo = ds.getRepository(AuditLog);
    // Requests by an AI agent: name the agent and the person it acts for (lib/audit-context.ts).
    const agentCtx = currentAuditAgent();
    await repo.save(repo.create({
      userId: params.userId || agentCtx?.onBehalfOf?.id,
      action: params.action,
      targetType: params.targetType,
      targetId: params.targetId,
      metadata: withAgentAttribution(params.metadata, agentCtx) as Record<string, unknown> | undefined,
      ipAddress: params.ip,
    }));
  } catch {}
}

/**
 * Opt a route in to browser SDK tokens. Place it before sdkTokenAuth / sdkOrUserAuthenticate:
 *
 *   router.post('/sdk/bug-report', allowBrowserSdkToken, sdkTokenAuth, handler)
 *
 * Without it every SDK route is server-only: a `browser` token is answered with 403. Only add
 * it to write-only ingest endpoints that return no project config, secrets or credentials and
 * do not change deployments or service state, because a browser token ships in public JS.
 */
export function allowBrowserSdkToken(req: Request, _res: Response, next: NextFunction) {
  (req as AuthenticatedRequest).browserSdkTokenAllowed = true;
  next();
}

export async function sdkTokenAuth(req: Request, res: Response, next: NextFunction) {
  const auth = req.headers.authorization;
  if (!auth?.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Unauthorized: Missing SDK token' });
  }

  const token = auth.substring(7).trim();

  // Only stored credentials ("sdk_live_…" / "sdk_test_…", issued via POST /projects/:id/tokens)
  // are accepted. The legacy "sdk-{projectId}:{secret}" format was never verified and is rejected.
  if (!SDK_TOKEN_PREFIXES.some((p) => token.startsWith(p)) || token.length < 20 || token.length > 255) {
    return res.status(401).json({ error: 'Unauthorized: Invalid SDK token format' });
  }

  let projectId: string;
  let projectName: string;
  let kind: SdkTokenKind;
  let sdkEnvironment: { id: string; name: string } | undefined;
  try {
    const ds = await getDb();
    const credential = await ds.getRepository(SdkCredential).findOne({ where: { token, status: 'active' } });
    if (!credential || credential.token !== token || credential.status !== 'active' || !credential.projectId) {
      return res.status(401).json({ error: 'Unauthorized: Invalid or revoked SDK token' });
    }
    const project = await ds.getRepository(Project).findOne({ where: { id: credential.projectId } });
    // A deleted project (or one being deleted) accepts no SDK calls, even before its tokens are revoked.
    if (!project || project.id !== credential.projectId || project.isActive === false || project.deletedAt) {
      return res.status(401).json({ error: 'Unauthorized: SDK token project no longer exists' });
    }
    projectId = project.id;
    projectName = project.name;
    kind = normalizeSdkTokenKind(credential.kind);
    if (credential.environmentId) {
      // Environment-bound token: valid only while its environment exists in this project.
      const env = await ds.getRepository(Environment).findOne({ where: { id: credential.environmentId, projectId: project.id } });
      if (!env || env.isActive === false) {
        return res.status(401).json({ error: 'Unauthorized: SDK token environment no longer exists' });
      }
      sdkEnvironment = { id: env.id, name: String(env.name) };
    }
  } catch (err) {
    return sendAuthUnavailable(res, err);
  }

  if (kind === 'browser' && !(req as AuthenticatedRequest).browserSdkTokenAllowed) {
    return res.status(403).json({
      error: 'Forbidden: browser SDK tokens cannot call this endpoint. Use a server SDK token from your backend.',
    });
  }

  (req as AuthenticatedRequest).sdkToken = true;
  (req as AuthenticatedRequest).sdkTokenKind = kind;
  (req as AuthenticatedRequest).projectId = projectId;
  (req as AuthenticatedRequest).sdkProjectName = projectName;
  if (sdkEnvironment) (req as AuthenticatedRequest).sdkEnvironment = sdkEnvironment;
  next();
}

/**
 * For environment-bound SDK credentials: does a client-supplied environment reference (id or
 * name) refer to the token's environment? Project-wide tokens match any reference; an empty
 * reference means "the token's environment".
 */
export function sdkEnvironmentMatches(req: AuthenticatedRequest, ref: unknown): boolean {
  const env = req.sdkEnvironment;
  if (!env) return true;
  if (ref === undefined || ref === null || ref === '') return true;
  if (typeof ref !== 'string') return false;
  return ref === env.id || ref === env.name;
}

/** True when the bearer token looks like a stored SDK credential. */
export function isSdkBearer(req: Request): boolean {
  const auth = req.headers.authorization;
  if (!auth?.startsWith('Bearer ')) return false;
  const token = auth.substring(7).trim();
  return SDK_TOKEN_PREFIXES.some((p) => token.startsWith(p));
}

/**
 * Accept either a stored SDK credential (bound to one project) or a normal
 * human JWT / agent token. Route handlers must still authorize the target project
 * (see sdkProjectMatches / requireProjectAccess).
 */
export function sdkOrUserAuthenticate(req: Request, res: Response, next: NextFunction) {
  if (isSdkBearer(req)) return sdkTokenAuth(req, res, next);
  return expressAuthenticate(req, res, next);
}

/**
 * For SDK-authenticated requests: does a client-supplied project reference (UUID or name)
 * refer to the token's own project? Empty references are treated as "the token's project".
 */
export function sdkProjectMatches(req: AuthenticatedRequest, ref: unknown): boolean {
  if (!req.sdkToken || !req.projectId) return false;
  if (ref === undefined || ref === null || ref === '') return true;
  if (typeof ref !== 'string') return false;
  return ref === req.projectId || (!!req.sdkProjectName && ref === req.sdkProjectName);
}
