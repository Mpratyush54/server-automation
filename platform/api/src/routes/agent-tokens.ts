import { Router, Request, Response, NextFunction } from 'express';
import bcrypt from 'bcryptjs';
import * as crypto from 'crypto';
import { getDb } from '../config/database';
import { AgentToken } from '../entities/AgentToken';
import {
  AuthenticatedRequest,
  expressAuthenticate,
  expressRequireRole,
  requireRecentMfa,
  logAudit,
  AGENT_TOKEN_PREFIX,
  AGENT_TOKEN_LOOKUP_LEN,
} from '../middleware/auth';
import { UserRole } from '../entities/User';
import { MCP_SCOPES, allowedScopesForRole, defaultScopesForRole } from '../lib/mcp-scopes';
import { isMfaEnabled } from '../lib/mfa';

const router = Router();

export const DEFAULT_AGENT_SCOPES = [
  'commands:validate',
  'commands:execute',
  'projects:read',
  'logs:read',
  'cluster:read',
  'audit:read',
  'bootstrap:read',
];

function publicTokenView(token: AgentToken) {
  return {
    id: token.id,
    name: token.name,
    tokenPrefix: token.tokenPrefix,
    scopes: token.scopes,
    createdByUserId: token.createdByUserId,
    lastUsedAt: token.lastUsedAt,
    expiresAt: token.expiresAt,
    revokedAt: token.revokedAt,
    isActive: token.isActive,
    createdAt: token.createdAt,
    updatedAt: token.updatedAt,
  };
}

function generateAgentSecret(): { raw: string; prefix: string } {
  const secret = crypto.randomBytes(24).toString('hex');
  const raw = `${AGENT_TOKEN_PREFIX}${secret}`;
  const prefix = raw.slice(0, AGENT_TOKEN_LOOKUP_LEN);
  return { raw, prefix };
}

/** GET /api/agent-tokens/me — identity for the current agent token (or human JWT). */
router.get('/agent-tokens/me', expressAuthenticate, async (req: Request, res: Response) => {
  const authReq = req as AuthenticatedRequest;
  if (authReq.agentToken?.kind === 'mcp_grant') {
    // Connected assistant (remote MCP): who it is, who it acts for, what it may do.
    const agent = authReq.agentToken;
    return res.json({
      type: 'mcp_connection',
      id: agent.id,
      name: agent.name,
      clientId: agent.clientId,
      scopes: agent.scopes,
      actingFor: agent.delegatedUser
        ? { id: agent.delegatedUser.id, name: agent.delegatedUser.name, email: agent.delegatedUser.email, role: agent.delegatedUser.role }
        : null,
    });
  }
  if (authReq.agentToken) {
    try {
      const ds = await getDb();
      const token = await ds.getRepository(AgentToken).findOne({ where: { id: authReq.agentToken.id } });
      if (!token) {
        return res.status(404).json({ error: 'Agent token not found' });
      }
      // Every token acts for the person who created it (audit entries and approved actions name them).
      const owner = authReq.agentToken.owner;
      return res.json({
        type: 'agent_token',
        ...publicTokenView(token),
        // What the token may do now: its scopes, capped by the owner's current role.
        effectiveScopes: authReq.agentToken.scopes,
        actingFor: owner ? { id: owner.id, name: owner.name, email: owner.email, role: owner.role } : null,
        ...(owner ? {} : { warning: 'This token has no owner. Create your own token on the AI agents (MCP) page; tokens without an owner cannot request actions.' }),
      });
    } catch (err: any) {
      return res.status(500).json({ error: err.message || 'Failed to load agent token' });
    }
  }

  if (authReq.user) {
    return res.json({
      type: 'human',
      id: authReq.user.id,
      email: authReq.user.email,
      name: authReq.user.name,
      role: authReq.user.role,
    });
  }

  return res.status(401).json({ error: 'Unauthorized' });
});

/**
 * Personal tokens (#11): every signed-in person can create, list and revoke their own agent
 * tokens. A personal token acts on its creator's behalf (audit entries name them, approved actions
 * run as them), and may only hold scopes the creator's role allows (same ceilings as remote MCP
 * connections, lib/mcp-scopes.ts). People who use two-factor sign-in confirm it first.
 */
const PERSONAL_DEFAULT_DAYS = 90;
const PERSONAL_MAX_DAYS = 365;

function personalScopeOptions(role: string) {
  const allowed = new Set(allowedScopesForRole(role));
  return MCP_SCOPES.filter((s) => allowed.has(s.id)).map((s) => ({
    id: s.id, label: s.label, description: s.description, default: s.default, readOnly: s.readOnly,
  }));
}

function requireHumanSession(req: Request, res: Response, next: NextFunction) {
  const authReq = req as AuthenticatedRequest;
  if (authReq.agentToken || !authReq.user || !authReq.humanJwt) {
    return res.status(403).json({ error: 'Only a person signed in to Cairn can manage their own tokens' });
  }
  return next();
}

/** Step-up only for people who have two-factor sign-in enabled. */
async function stepUpIfEnrolled(req: Request, res: Response, next: NextFunction) {
  const authReq = req as AuthenticatedRequest;
  try {
    if (!(await isMfaEnabled(authReq.user!.id))) return next();
  } catch {
    // Unknown: be strict.
  }
  return requireRecentMfa()(req, res, next);
}

/** GET /api/agent-tokens/mine — your own tokens and the scopes you may grant. */
router.get('/agent-tokens/mine', expressAuthenticate, requireHumanSession, async (req: Request, res: Response) => {
  const authReq = req as AuthenticatedRequest;
  try {
    const ds = await getDb();
    const tokens = await ds.getRepository(AgentToken).find({ where: { createdByUserId: authReq.user!.id }, order: { createdAt: 'DESC' } });
    return res.json({
      owner: { id: authReq.user!.id, name: authReq.user!.name, email: authReq.user!.email, role: authReq.user!.role },
      tokens: tokens.map(publicTokenView),
      scopeOptions: personalScopeOptions(authReq.user!.role),
      defaultExpiryDays: PERSONAL_DEFAULT_DAYS,
    });
  } catch (err: any) {
    return res.status(500).json({ error: err.message || 'Failed to list your tokens' });
  }
});

/** POST /api/agent-tokens/mine — create a personal token (raw secret returned once). */
router.post('/agent-tokens/mine', expressAuthenticate, requireHumanSession, stepUpIfEnrolled, async (req: Request, res: Response) => {
  const authReq = req as AuthenticatedRequest;
  const user = authReq.user!;
  try {
    const { name, scopes, expiresInDays } = req.body || {};
    const label = typeof name === 'string' && name.trim() ? name.trim().slice(0, 200) : '';
    if (!label) return res.status(400).json({ error: 'name is required, for example "laptop-claude-code"' });
    const allowed = new Set(allowedScopesForRole(user.role));
    let scopeList: string[];
    if (scopes === undefined) {
      scopeList = defaultScopesForRole(user.role);
    } else if (Array.isArray(scopes) && scopes.length > 0 && scopes.every((s) => typeof s === 'string')) {
      const refused = scopes.filter((s: string) => !allowed.has(s));
      if (refused.length) {
        return res.status(403).json({ error: `Your role cannot grant: ${refused.join(', ')}`, refused, allowed: [...allowed] });
      }
      scopeList = Array.from(new Set(scopes as string[]));
    } else {
      return res.status(400).json({ error: 'scopes must be a non-empty list of scope ids' });
    }
    const days = expiresInDays === undefined ? PERSONAL_DEFAULT_DAYS : Number(expiresInDays);
    if (!Number.isInteger(days) || days < 1 || days > PERSONAL_MAX_DAYS) {
      return res.status(400).json({ error: `expiresInDays must be between 1 and ${PERSONAL_MAX_DAYS}` });
    }

    const { raw, prefix } = generateAgentSecret();
    const ds = await getDb();
    const repo = ds.getRepository(AgentToken);
    const saved = await repo.save(repo.create({
      name: label,
      tokenPrefix: prefix,
      tokenHash: await bcrypt.hash(raw, 10),
      scopes: scopeList,
      createdByUserId: user.id,
      expiresAt: new Date(Date.now() + days * 86_400_000),
      revokedAt: null,
      isActive: true,
      lastUsedAt: null,
    }));
    await logAudit({
      userId: user.id,
      action: 'agent_token.create',
      targetType: 'agent_token',
      targetId: saved.id,
      metadata: { name: saved.name, scopes: saved.scopes, personal: true },
      ip: req.ip,
    });
    return res.status(201).json({
      ...publicTokenView(saved),
      token: raw,
      actingFor: { id: user.id, name: user.name, email: user.email },
      warning: 'Store this token securely. It will not be shown again. Everything done with it is recorded under your name.',
    });
  } catch (err: any) {
    return res.status(500).json({ error: err.message || 'Failed to create your token' });
  }
});

/** DELETE /api/agent-tokens/mine/:id — revoke one of your own tokens. */
router.delete('/agent-tokens/mine/:id', expressAuthenticate, requireHumanSession, async (req: Request, res: Response) => {
  const authReq = req as AuthenticatedRequest;
  try {
    const ds = await getDb();
    const repo = ds.getRepository(AgentToken);
    const token = await repo.findOne({ where: { id: req.params.id, createdByUserId: authReq.user!.id } });
    if (!token) return res.status(404).json({ error: 'Agent token not found' });
    token.isActive = false;
    token.revokedAt = new Date();
    await repo.save(token);
    await logAudit({ userId: authReq.user!.id, action: 'agent_token.revoke', targetType: 'agent_token', targetId: token.id, metadata: { personal: true }, ip: req.ip });
    return res.json({ ok: true, id: token.id, revokedAt: token.revokedAt });
  } catch (err: any) {
    return res.status(500).json({ error: err.message || 'Failed to revoke your token' });
  }
});

/** GET /api/agent-tokens — list tokens (human admins/devops). */
router.get(
  '/agent-tokens',
  expressAuthenticate,
  expressRequireRole([UserRole.ADMIN, UserRole.DEVOPS]),
  async (_req: Request, res: Response) => {
    try {
      const ds = await getDb();
      const tokens = await ds.getRepository(AgentToken).find({ order: { createdAt: 'DESC' } });
      return res.json(tokens.map(publicTokenView));
    } catch (err: any) {
      return res.status(500).json({ error: err.message || 'Failed to list agent tokens' });
    }
  },
);

/** POST /api/agent-tokens — create token (returns raw secret once). */
router.post(
  '/agent-tokens',
  expressAuthenticate,
  expressRequireRole([UserRole.ADMIN, UserRole.DEVOPS]),
  // Minting a credential needs a recent second factor of the human creating it (#24).
  requireRecentMfa(),
  async (req: Request, res: Response) => {
    try {
      const authReq = req as AuthenticatedRequest;
      const { name, scopes, expiresAt } = req.body || {};
      if (!name || typeof name !== 'string' || !name.trim()) {
        return res.status(400).json({ error: 'name is required' });
      }

      const scopeList = Array.isArray(scopes) && scopes.length > 0
        ? scopes.map(String)
        : [...DEFAULT_AGENT_SCOPES];

      const { raw, prefix } = generateAgentSecret();
      const tokenHash = await bcrypt.hash(raw, 10);

      const ds = await getDb();
      const repo = ds.getRepository(AgentToken);
      const entity = repo.create({
        name: name.trim(),
        tokenPrefix: prefix,
        tokenHash,
        scopes: scopeList,
        createdByUserId: authReq.user?.id || null,
        expiresAt: expiresAt ? new Date(expiresAt) : null,
        revokedAt: null,
        isActive: true,
        lastUsedAt: null,
      });
      const saved = await repo.save(entity);

      await logAudit({
        userId: authReq.user?.id,
        action: 'agent_token.create',
        targetType: 'agent_token',
        targetId: saved.id,
        metadata: { name: saved.name, scopes: saved.scopes },
        ip: req.ip,
      });

      return res.status(201).json({
        ...publicTokenView(saved),
        token: raw,
        warning: 'Store this token securely. It will not be shown again.',
      });
    } catch (err: any) {
      return res.status(500).json({ error: err.message || 'Failed to create agent token' });
    }
  },
);

/** GET /api/agent-tokens/:id */
router.get(
  '/agent-tokens/:id',
  expressAuthenticate,
  expressRequireRole([UserRole.ADMIN, UserRole.DEVOPS]),
  async (req: Request, res: Response) => {
    try {
      const ds = await getDb();
      const token = await ds.getRepository(AgentToken).findOne({ where: { id: req.params.id } });
      if (!token) return res.status(404).json({ error: 'Agent token not found' });
      return res.json(publicTokenView(token));
    } catch (err: any) {
      return res.status(500).json({ error: err.message || 'Failed to get agent token' });
    }
  },
);

/** PATCH /api/agent-tokens/:id — update name/scopes/active */
router.patch(
  '/agent-tokens/:id',
  expressAuthenticate,
  expressRequireRole([UserRole.ADMIN, UserRole.DEVOPS]),
  async (req: Request, res: Response) => {
    try {
      const authReq = req as AuthenticatedRequest;
      const ds = await getDb();
      const repo = ds.getRepository(AgentToken);
      const token = await repo.findOne({ where: { id: req.params.id } });
      if (!token) return res.status(404).json({ error: 'Agent token not found' });

      const { name, scopes, isActive, expiresAt } = req.body || {};
      if (typeof name === 'string' && name.trim()) token.name = name.trim();
      if (Array.isArray(scopes)) token.scopes = scopes.map(String);
      if (typeof isActive === 'boolean') {
        token.isActive = isActive;
        if (!isActive && !token.revokedAt) token.revokedAt = new Date();
        if (isActive) token.revokedAt = null;
      }
      if (expiresAt === null) token.expiresAt = null;
      else if (expiresAt) token.expiresAt = new Date(expiresAt);

      const saved = await repo.save(token);
      await logAudit({
        userId: authReq.user?.id,
        action: 'agent_token.update',
        targetType: 'agent_token',
        targetId: saved.id,
        metadata: { name: saved.name, isActive: saved.isActive },
        ip: req.ip,
      });
      return res.json(publicTokenView(saved));
    } catch (err: any) {
      return res.status(500).json({ error: err.message || 'Failed to update agent token' });
    }
  },
);

/** DELETE /api/agent-tokens/:id — revoke */
router.delete(
  '/agent-tokens/:id',
  expressAuthenticate,
  expressRequireRole([UserRole.ADMIN, UserRole.DEVOPS]),
  async (req: Request, res: Response) => {
    try {
      const authReq = req as AuthenticatedRequest;
      const ds = await getDb();
      const repo = ds.getRepository(AgentToken);
      const token = await repo.findOne({ where: { id: req.params.id } });
      if (!token) return res.status(404).json({ error: 'Agent token not found' });

      token.isActive = false;
      token.revokedAt = new Date();
      await repo.save(token);

      await logAudit({
        userId: authReq.user?.id,
        action: 'agent_token.revoke',
        targetType: 'agent_token',
        targetId: token.id,
        ip: req.ip,
      });

      return res.json({ ok: true, id: token.id, revokedAt: token.revokedAt });
    } catch (err: any) {
      return res.status(500).json({ error: err.message || 'Failed to revoke agent token' });
    }
  },
);

export default router;
