import { AsyncLocalStorage } from 'async_hooks';

/**
 * Who is behind a request made by an AI agent, so every audit entry written while handling it
 * reads "agent X on behalf of person Y" (logAudit in middleware/auth.ts merges this in).
 *
 * Set by expressAuthenticate for agent tokens (plat_agent_*) and connected assistants (remote
 * MCP), and by the loopback app when the API carries out an approved agent action
 * (lib/agent-action-exec.ts). Nothing here is read from the client.
 */
export interface AuditAgentContext {
  agent: {
    kind: 'agent_token' | 'mcp_grant';
    id: string;
    name: string;
  };
  /** The person the agent acts for: the token's owner, or the person who approved the connection. */
  onBehalfOf: { id: string; name: string; email?: string } | null;
  /** Set while the API carries out an approved typed action. */
  actionId?: string;
  approvedBy?: { id: string; name: string } | null;
}

const storage = new AsyncLocalStorage<AuditAgentContext>();

export function runWithAuditAgent<T>(ctx: AuditAgentContext, fn: () => T): T {
  return storage.run(ctx, fn);
}

export function currentAuditAgent(): AuditAgentContext | undefined {
  return storage.getStore();
}

/** "agent "X" on behalf of Y" for audit summaries and logs. */
export function describeAgentActor(ctx: Pick<AuditAgentContext, 'agent' | 'onBehalfOf'>): string {
  const who = ctx.onBehalfOf ? (ctx.onBehalfOf.name || ctx.onBehalfOf.email || ctx.onBehalfOf.id) : 'no owner';
  return `agent "${ctx.agent.name}" on behalf of ${who}`;
}

/**
 * Audit metadata with the agent attribution added. Explicit keys in `metadata` win, so a route
 * that already records an agent keeps its own values.
 */
export function withAgentAttribution(metadata: unknown, ctx: AuditAgentContext | undefined): unknown {
  if (!ctx) return metadata;
  if (metadata !== undefined && metadata !== null && (typeof metadata !== 'object' || Array.isArray(metadata))) return metadata;
  const base = (metadata as Record<string, unknown> | null | undefined) || {};
  return {
    agent: { kind: ctx.agent.kind, id: ctx.agent.id, name: ctx.agent.name },
    onBehalfOf: ctx.onBehalfOf,
    actor: describeAgentActor(ctx),
    ...(ctx.actionId ? { agentActionId: ctx.actionId } : {}),
    ...(ctx.approvedBy ? { approvedBy: ctx.approvedBy } : {}),
    ...base,
  };
}
