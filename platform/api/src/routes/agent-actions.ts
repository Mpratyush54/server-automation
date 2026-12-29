/**
 * Typed agent actions (deploy, rollback, environment variables, deploy folder, autoscaling).
 *
 *   POST /agent/actions                 agent submits; needs the action's scope (actions:*)
 *   GET  /agent/actions                 agent: its own recent requests
 *   GET  /agent/actions/pending         person: requests waiting for a decision
 *   GET  /agent/actions/:id             the requesting agent, the person it acts for, or a reviewer
 *   POST /agent/actions/:id/approve     person (never an agent): approve, then the API carries it out
 *   POST /agent/actions/:id/reject      person (never an agent)
 *
 * Rules: a pending request expires (AGENT_ACTION_TTL_MINUTES, default 60). An agent can never
 * approve (requireHumanJwt). A destructive action must be approved by someone other than the
 * person the agent acts for (AGENT_APPROVAL_ALLOW_OWNER=1 lifts that). Once approved, the action
 * runs through the normal API route as the person the agent acts for (lib/agent-action-exec.ts),
 * so that person's role and project access apply, and every audit entry reads
 * "agent X on behalf of person Y". Variable values are write-only: stored encrypted until the
 * decision, never returned, never logged.
 */
import { Router, Request, Response } from 'express';
import { getDb } from '../config/database';
import { AgentCommandApproval } from '../entities/AgentCommandApproval';
import { Environment } from '../entities/Environment';
import { Project } from '../entities/Project';
import { UserRole } from '../entities/User';
import {
  AuthenticatedRequest,
  agentActingFor,
  agentScopeCappedByRole,
  expressAuthenticate,
  expressRequireRole,
  logAudit,
  requireHumanJwt,
} from '../middleware/auth';
import {
  AGENT_ACTIONS,
  ActionInputError,
  agentActionTtlMs,
  isAgentActionType,
  ownerMayApproveDestructive,
  AgentActionDef,
} from '../lib/agent-actions';
import { executeAgentAction } from '../lib/agent-action-exec';
import { hintForMissingRole, hintForMissingScopes } from '../lib/denial-hints';
import { requireProjectAccess } from '../lib/project-access';
import { encryptValue, decryptValue } from '../lib/secrets-encryption';
import { AuditAgentContext, describeAgentActor, withAgentAttribution } from '../lib/audit-context';

const router = Router();
const REVIEWER_ROLES = [UserRole.ADMIN, UserRole.DEVOPS, UserRole.TECH_LEAD];

export interface ActionMeta {
  source: 'agent-action';
  agentKind: 'agent_token' | 'mcp_grant';
  agentName: string;
  onBehalfOf: { id: string; name: string; email?: string } | null;
  destructive: boolean;
  environmentName?: string | null;
  projectName?: string | null;
  /** env.set only: a value was supplied (it is never shown). */
  valueProvided?: boolean;
}

function meta(a: AgentCommandApproval): ActionMeta {
  return (a.metadata || {}) as unknown as ActionMeta;
}

function isExpired(a: AgentCommandApproval, now = Date.now()): boolean {
  return a.status === 'pending' && !!a.approvalExpiresAt && new Date(a.approvalExpiresAt).getTime() <= now;
}

/** Public view: never includes the encrypted value. */
export function actionView(a: AgentCommandApproval, viewer?: AuthenticatedRequest['user']) {
  const m = meta(a);
  const def = a.actionType && isAgentActionType(a.actionType) ? AGENT_ACTIONS[a.actionType] : null;
  const status = isExpired(a) ? 'expired' : a.status;
  const view: Record<string, unknown> = {
    id: a.id,
    kind: 'action',
    type: a.actionType,
    label: def?.label || a.actionType,
    summary: a.command,
    status,
    params: a.actionParams,
    projectId: a.projectId,
    projectName: m.projectName ?? null,
    environmentName: m.environmentName ?? null,
    reason: a.reason,
    destructive: !!m.destructive,
    requestedBy: {
      kind: m.agentKind,
      agentTokenId: a.requestedByAgentTokenId,
      mcpGrantId: a.requestedByMcpGrantId,
      name: m.agentName,
    },
    onBehalfOf: m.onBehalfOf ?? null,
    actor: m.agentName ? describeAgentActor({ agent: { kind: m.agentKind, id: '', name: m.agentName }, onBehalfOf: m.onBehalfOf ?? null }) : null,
    approvedByUserId: a.approvedByUserId,
    rejectedByUserId: a.rejectedByUserId,
    expiresAt: a.approvalExpiresAt,
    executedAt: a.executedAt,
    result: a.result,
    createdAt: a.createdAt,
    approveIn: 'Portal: AI agents (MCP), Waiting for approval',
  };
  if (viewer && def) {
    const decision = approvalBlocker(a, def, viewer);
    view.canApprove = status === 'pending' && !decision;
    if (decision) view.cannotApproveReason = decision.error;
  }
  return view;
}

/** Why `user` may not approve (role or four-eyes), or null. Project access is checked separately. */
function approvalBlocker(a: AgentCommandApproval, def: AgentActionDef, user: NonNullable<AuthenticatedRequest['user']>) {
  if (user.role !== UserRole.ADMIN && !def.approverRoles.includes(user.role)) {
    return { status: 403, error: 'Your role may not approve this action', code: 'approver_role', hint: hintForMissingRole(def.approverRoles, 'You') };
  }
  if (meta(a).destructive && a.onBehalfOfUserId && a.onBehalfOfUserId === user.id && !ownerMayApproveDestructive()) {
    return {
      status: 403,
      error: 'This is a destructive action requested on your behalf; someone else must approve it',
      code: 'four_eyes_required',
      hint: { id: 'four-eyes', reason: 'Destructive agent actions need a second person.', suggestion: 'Ask another admin, DevOps or tech lead with access to this project to approve it.' },
    };
  }
  return null;
}

function requester(authReq: AuthenticatedRequest) {
  const agent = authReq.agentToken!;
  return agent.kind === 'mcp_grant'
    ? { requestedByAgentTokenId: null, requestedByMcpGrantId: agent.id }
    : { requestedByAgentTokenId: agent.id, requestedByMcpGrantId: null };
}

function belongsToAgent(a: AgentCommandApproval, authReq: AuthenticatedRequest): boolean {
  const agent = authReq.agentToken;
  if (!agent) return false;
  return agent.kind === 'mcp_grant' ? a.requestedByMcpGrantId === agent.id : a.requestedByAgentTokenId === agent.id;
}

async function expire(repo: any, a: AgentCommandApproval) {
  await repo.update({ id: a.id, status: 'pending' }, { status: 'expired', actionValueEnc: null });
  a.status = 'expired';
}

/** POST /agent/actions — an agent asks for a typed action. */
router.post('/agent/actions', expressAuthenticate, async (req: Request, res: Response) => {
  const authReq = req as AuthenticatedRequest;
  const agent = authReq.agentToken;
  if (!agent) {
    return res.status(403).json({
      error: 'Only AI agents submit actions here. People use the portal or the regular API routes.',
    });
  }
  const { type, params, reason } = req.body || {};
  if (!isAgentActionType(type)) {
    return res.status(400).json({ error: `type must be one of: ${Object.keys(AGENT_ACTIONS).join(', ')}` });
  }
  const def = AGENT_ACTIONS[type];
  if (!agent.scopes.includes('*') && !agent.scopes.includes(def.scope)) {
    // The token has the scope, but its owner's current role no longer allows it.
    const capped = agentScopeCappedByRole(agent, [def.scope]);
    if (capped) return res.status(403).json(capped);
    return res.status(403).json({
      error: 'Forbidden: Agent token missing required scopes',
      required: [def.scope],
      missing: [def.scope],
      hint: hintForMissingScopes([def.scope]),
    });
  }
  if (typeof reason !== 'string' || !reason.trim() || reason.length > 1000) {
    return res.status(400).json({ error: 'reason is required (1-1000 characters): tell the approver why' });
  }
  const person = agentActingFor(agent);
  if (!person) {
    return res.status(403).json({
      error: 'This agent token has no owner, so no one can be accountable for its actions',
      hint: {
        id: 'token-without-owner',
        reason: 'Tokens created before ownership was recorded cannot request actions.',
        suggestion: 'Create your own token on the AI agents (MCP) page and use it instead.',
      },
    });
  }
  if (person.role !== UserRole.ADMIN && !def.ownerRoles.includes(person.role)) {
    return res.status(403).json({
      error: `${person.name} may not ${def.label.toLowerCase()}`,
      hint: hintForMissingRole(def.ownerRoles, person.name),
    });
  }

  let parsed;
  try {
    parsed = def.parse(params && typeof params === 'object' && !Array.isArray(params) ? params : {});
  } catch (err) {
    if (err instanceof ActionInputError) return res.status(err.status).json({ error: err.message });
    throw err;
  }

  try {
    const ds = await getDb();
    const projectId = String(parsed.params.projectId);
    const project = await ds.getRepository(Project).findOne({ where: { id: projectId } });
    if (!project || project.isActive === false || project.deletedAt) return res.status(404).json({ error: 'Project not found' });

    let environmentName: string | null = parsed.environmentName ?? null;
    if (parsed.environmentId) {
      const env = await ds.getRepository(Environment).findOne({ where: { id: parsed.environmentId, projectId } });
      if (!env) return res.status(404).json({ error: 'Environment not found in this project' });
      environmentName = String(env.name);
    } else if (environmentName && environmentName.toLowerCase() !== 'preview') {
      // A name only: resolve it now, so an unknown name is refused before anyone approves it and
      // the stored request carries the id the target route needs (POST /deploy requires one).
      const env = await ds.getRepository(Environment).findOne({ where: { projectId, name: environmentName.toLowerCase() as any } });
      if (!env) return res.status(404).json({ error: 'Environment not found in this project' });
      environmentName = String(env.name);
      parsed = { ...parsed, environmentId: env.id, params: { ...parsed.params, environmentId: env.id, environmentName } };
    }

    let actionValueEnc: string | null = null;
    if (parsed.value !== undefined) {
      const masterKey = process.env.SECRETS_ENCRYPTION_KEY || '';
      if (!masterKey) return res.status(500).json({ error: 'SECRETS_ENCRYPTION_KEY not configured' });
      actionValueEnc = encryptValue(parsed.value, masterKey);
    }

    const ctx = { environmentName };
    const destructive = def.destructive(parsed.params, ctx);
    const repo = ds.getRepository(AgentCommandApproval);
    const metadata: ActionMeta = {
      source: 'agent-action',
      agentKind: agent.kind === 'mcp_grant' ? 'mcp_grant' : 'agent_token',
      agentName: agent.name,
      onBehalfOf: { id: person.id, name: person.name, email: person.email },
      destructive,
      environmentName,
      projectName: project.name,
      ...(parsed.value !== undefined ? { valueProvided: true } : {}),
    };
    const saved = await repo.save(repo.create({
      command: def.summary(parsed.params, ctx),
      kind: 'action',
      actionType: def.type,
      actionParams: parsed.params,
      actionValueEnc,
      projectId,
      onBehalfOfUserId: person.id,
      riskLevel: destructive ? 'destructive' : 'mutating',
      status: 'pending',
      reason: reason.trim(),
      matchedPolicy: `action:${def.type}`,
      ...requester(authReq),
      requestedByUserId: null,
      approvedByUserId: null,
      rejectedByUserId: null,
      approvalExpiresAt: new Date(Date.now() + agentActionTtlMs()),
      executedAt: null,
      result: null,
      metadata: metadata as unknown as Record<string, unknown>,
    }));

    await logAudit({
      action: 'agent_action.request',
      targetType: 'agent_action',
      targetId: saved.id,
      metadata: { type: def.type, projectId, summary: saved.command, destructive },
      ip: req.ip,
    });

    return res.status(202).json({
      ...actionView(saved),
      message: 'Waiting for a person to approve it in the portal (AI agents (MCP), Waiting for approval). '
        + 'Check progress with platform_action_status; do not submit it again.',
    });
  } catch (err: any) {
    return res.status(500).json({ error: err.message || 'Failed to create the action request' });
  }
});

/** GET /agent/actions — an agent's own recent requests. */
router.get('/agent/actions', expressAuthenticate, async (req: Request, res: Response) => {
  const authReq = req as AuthenticatedRequest;
  if (!authReq.agentToken) return res.status(403).json({ error: 'People use GET /agent/actions/pending' });
  try {
    const ds = await getDb();
    const where = { kind: 'action' as const, ...(authReq.agentToken.kind === 'mcp_grant'
      ? { requestedByMcpGrantId: authReq.agentToken.id } : { requestedByAgentTokenId: authReq.agentToken.id }) };
    const rows = await ds.getRepository(AgentCommandApproval).find({ where, order: { createdAt: 'DESC' }, take: 50 });
    return res.json(rows.map((r) => actionView(r)));
  } catch (err: any) {
    return res.status(500).json({ error: err.message || 'Failed to list actions' });
  }
});

/** GET /agent/actions/pending — people who review agent requests. */
router.get(
  '/agent/actions/pending',
  expressAuthenticate,
  requireHumanJwt,
  expressRequireRole(REVIEWER_ROLES),
  async (req: Request, res: Response) => {
    const authReq = req as AuthenticatedRequest;
    try {
      const ds = await getDb();
      const repo = ds.getRepository(AgentCommandApproval);
      const rows = await repo.find({ where: { kind: 'action', status: 'pending' }, order: { createdAt: 'DESC' } });
      const live: AgentCommandApproval[] = [];
      for (const r of rows) {
        if (isExpired(r)) await expire(repo, r);
        else live.push(r);
      }
      // Reviewers only see requests for projects they can access.
      const visible: AgentCommandApproval[] = [];
      for (const r of live) {
        if (!r.projectId) continue;
        const access = await requireProjectAccess(authReq, r.projectId);
        if (access.ok) visible.push(r);
      }
      return res.json(visible.map((r) => actionView(r, authReq.user)));
    } catch (err: any) {
      return res.status(500).json({ error: err.message || 'Failed to list pending actions' });
    }
  },
);

/** GET /agent/pending-count — numbers for the portal's navigation badge (reviewers only). */
router.get(
  '/agent/pending-count',
  expressAuthenticate,
  requireHumanJwt,
  expressRequireRole(REVIEWER_ROLES),
  async (req: Request, res: Response) => {
    const authReq = req as AuthenticatedRequest;
    try {
      const ds = await getDb();
      const rows = await ds.getRepository(AgentCommandApproval).find({ where: { status: 'pending' } });
      const now = Date.now();
      let commands = 0;
      let actions = 0;
      for (const r of rows) {
        if (r.kind === 'action') {
          // Typed actions expire (agentActionTtlMs) and leave the list then.
          if (isExpired(r, now)) continue;
          if (r.projectId && (await requireProjectAccess(authReq, r.projectId)).ok) actions += 1;
        } else {
          // A pending command's approvalExpiresAt is not a deadline: it stays in the list and can
          // still be approved (approval sets a new expiry for running it). Count it like the list.
          commands += 1;
        }
      }
      return res.json({ commands, actions, total: commands + actions });
    } catch (err: any) {
      return res.status(500).json({ error: err.message || 'Failed to count pending requests' });
    }
  },
);

/** GET /agent/actions/:id */
router.get('/agent/actions/:id', expressAuthenticate, async (req: Request, res: Response) => {
  const authReq = req as AuthenticatedRequest;
  try {
    const ds = await getDb();
    const repo = ds.getRepository(AgentCommandApproval);
    const a = await repo.findOne({ where: { id: req.params.id, kind: 'action' } });
    if (!a) return res.status(404).json({ error: 'Action not found' });
    if (authReq.agentToken) {
      if (!belongsToAgent(a, authReq)) return res.status(404).json({ error: 'Action not found' });
    } else {
      const user = authReq.user;
      if (!user) return res.status(401).json({ error: 'Unauthorized' });
      const reviewer = user.role === UserRole.ADMIN || REVIEWER_ROLES.includes(user.role);
      if (a.onBehalfOfUserId !== user.id) {
        if (!reviewer || !a.projectId) return res.status(404).json({ error: 'Action not found' });
        const access = await requireProjectAccess(authReq, a.projectId);
        if (access.ok === false) return res.status(404).json({ error: 'Action not found' });
      }
    }
    if (isExpired(a)) await expire(repo, a);
    return res.json(actionView(a, authReq.agentToken ? undefined : authReq.user));
  } catch (err: any) {
    return res.status(500).json({ error: err.message || 'Failed to load the action' });
  }
});

async function loadDecidable(req: Request, res: Response): Promise<{ a: AgentCommandApproval; def: AgentActionDef; repo: any } | null> {
  const authReq = req as AuthenticatedRequest;
  // Defence in depth: an approved action replayed as a person can never decide another one.
  if (authReq.session?.amr?.includes('agent_action')) {
    res.status(403).json({ error: 'Agent actions cannot approve or reject agent actions' });
    return null;
  }
  const ds = await getDb();
  const repo = ds.getRepository(AgentCommandApproval);
  const a = await repo.findOne({ where: { id: req.params.id, kind: 'action' } });
  if (!a || !a.actionType || !isAgentActionType(a.actionType)) {
    res.status(404).json({ error: 'Action not found' });
    return null;
  }
  if (isExpired(a)) {
    await expire(repo, a);
    res.status(410).json({ error: 'This request expired; the agent must submit it again', status: 'expired' });
    return null;
  }
  if (a.status !== 'pending') {
    res.status(409).json({ error: `Cannot decide an action in status ${a.status}`, status: a.status });
    return null;
  }
  if (!a.projectId) {
    res.status(409).json({ error: 'Action has no project' });
    return null;
  }
  const access = await requireProjectAccess(authReq, a.projectId);
  if (access.ok === false) {
    res.status(access.status).json({ error: access.error });
    return null;
  }
  return { a, def: AGENT_ACTIONS[a.actionType], repo };
}

/** POST /agent/actions/:id/approve — a person approves; the API then carries the action out. */
router.post(
  '/agent/actions/:id/approve',
  expressAuthenticate,
  requireHumanJwt,
  expressRequireRole(REVIEWER_ROLES),
  async (req: Request, res: Response) => {
    const authReq = req as AuthenticatedRequest;
    const approver = authReq.user!;
    try {
      const loaded = await loadDecidable(req, res);
      if (!loaded) return;
      const { a, def, repo } = loaded;
      const blocker = approvalBlocker(a, def, approver);
      if (blocker) return res.status(blocker.status).json({ error: blocker.error, code: blocker.code, hint: blocker.hint });
      const projectAccess = await requireProjectAccess(authReq, a.projectId!, def.approverProjectRole);
      if (projectAccess.ok === false) {
        return res.status(403).json({ error: projectAccess.error, hint: hintForMissingRole([def.approverProjectRole], 'You') });
      }
      if (!a.onBehalfOfUserId) return res.status(409).json({ error: 'Action has no owner' });

      // Only one approver moves pending -> approved.
      const claim = await repo.update({ id: a.id, status: 'pending' }, { status: 'approved', approvedByUserId: approver.id });
      if (!claim || claim.affected !== 1) return res.status(409).json({ error: 'Action changed state concurrently' });

      let value: string | undefined;
      if (a.actionValueEnc) {
        try {
          value = decryptValue(a.actionValueEnc, process.env.SECRETS_ENCRYPTION_KEY || '');
        } catch {
          await repo.update({ id: a.id }, { status: 'failed', actionValueEnc: null, executedAt: new Date(), result: { ok: false, error: 'The stored value could not be decrypted' } });
          return res.status(500).json({ error: 'The stored value could not be decrypted; the agent must submit it again' });
        }
      }

      const m = meta(a);
      const audit: AuditAgentContext = {
        agent: { kind: m.agentKind, id: a.requestedByAgentTokenId || a.requestedByMcpGrantId || '', name: m.agentName },
        onBehalfOf: m.onBehalfOf ?? null,
        actionId: a.id,
        approvedBy: { id: approver.id, name: approver.name },
      };
      await logAudit({
        userId: approver.id,
        action: 'agent_action.approve',
        targetType: 'agent_action',
        targetId: a.id,
        metadata: withAgentAttribution({ type: a.actionType, projectId: a.projectId, summary: a.command }, audit),
        ip: req.ip,
      });

      const result = await executeAgentAction(
        def.request(a.actionParams || {}, value, a.reason || ''),
        { userId: a.onBehalfOfUserId, audit },
        `agent-action:${a.id}`,
      );
      value = undefined;
      const finalStatus = result.ok ? 'executed' : 'failed';
      const executedAt = new Date();
      const stored = { ok: result.ok, status: result.status, body: result.body };
      await repo.update({ id: a.id }, { status: finalStatus, executedAt, result: stored, actionValueEnc: null });

      await logAudit({
        userId: a.onBehalfOfUserId,
        action: 'agent_action.execute',
        targetType: 'agent_action',
        targetId: a.id,
        metadata: withAgentAttribution({ type: a.actionType, projectId: a.projectId, summary: a.command, ok: result.ok, status: result.status }, audit),
        ip: req.ip,
      });

      Object.assign(a, { status: finalStatus, executedAt, result: stored, approvedByUserId: approver.id, actionValueEnc: null });
      return res.status(result.ok ? 200 : 502).json(actionView(a, approver));
    } catch (err: any) {
      return res.status(500).json({ error: err.message || 'Failed to approve the action' });
    }
  },
);

/** POST /agent/actions/:id/reject */
router.post(
  '/agent/actions/:id/reject',
  expressAuthenticate,
  requireHumanJwt,
  expressRequireRole(REVIEWER_ROLES),
  async (req: Request, res: Response) => {
    const authReq = req as AuthenticatedRequest;
    try {
      const loaded = await loadDecidable(req, res);
      if (!loaded) return;
      const { a, repo } = loaded;
      const note = typeof req.body?.reason === 'string' ? req.body.reason.slice(0, 1000) : undefined;
      const claim = await repo.update(
        { id: a.id, status: 'pending' },
        { status: 'rejected', rejectedByUserId: authReq.user!.id, actionValueEnc: null, ...(note ? { result: { rejectionReason: note } } : {}) },
      );
      if (!claim || claim.affected !== 1) return res.status(409).json({ error: 'Action changed state concurrently' });
      const m = meta(a);
      await logAudit({
        userId: authReq.user!.id,
        action: 'agent_action.reject',
        targetType: 'agent_action',
        targetId: a.id,
        metadata: withAgentAttribution({ type: a.actionType, projectId: a.projectId, summary: a.command, note },
          { agent: { kind: m.agentKind, id: a.requestedByAgentTokenId || a.requestedByMcpGrantId || '', name: m.agentName }, onBehalfOf: m.onBehalfOf ?? null, actionId: a.id }),
        ip: req.ip,
      });
      Object.assign(a, { status: 'rejected', rejectedByUserId: authReq.user!.id, actionValueEnc: null });
      return res.json(actionView(a, authReq.user));
    } catch (err: any) {
      return res.status(500).json({ error: err.message || 'Failed to reject the action' });
    }
  },
);

export default router;
