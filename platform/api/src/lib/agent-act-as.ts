import * as crypto from 'crypto';
import type { NextFunction, Request, Response } from 'express';
import type { AuditAgentContext } from './audit-context';
import { isInternalMcpRequest } from './mcp-internal';

/**
 * One-time "act as" grants for carrying out an approved agent action (lib/agent-action-exec.ts).
 *
 * After a person approves a typed action, the API runs it through its own routes (deploy,
 * rollback, environment variables, autoscaling) so every existing check and audit entry applies,
 * with the authority of the person the agent acts for. No session token is minted: the executor
 * registers a random nonce here (in this process only, valid once, for a few seconds) and sends
 * it to the loopback app, which already refuses anything without its per-process internal header
 * (lib/mcp-internal.ts). expressAuthenticate then treats the request as that person.
 */
export const ACT_AS_HEADER = 'x-cairn-act-as';
const ACT_AS_TTL_MS = 30_000;

export interface ActAsGrant {
  userId: string;
  audit: AuditAgentContext;
}

const grants = new Map<string, { grant: ActAsGrant; expiresAt: number }>();
const ACT_AS_FLAG: unique symbol = Symbol('cairn.actAs');

function sweep(now: number) {
  for (const [k, v] of grants) if (v.expiresAt <= now) grants.delete(k);
}

export function registerActAs(grant: ActAsGrant): string {
  const now = Date.now();
  sweep(now);
  const nonce = crypto.randomBytes(32).toString('hex');
  grants.set(nonce, { grant, expiresAt: now + ACT_AS_TTL_MS });
  return nonce;
}

export function revokeActAs(nonce: string): void {
  grants.delete(nonce);
}

/** Take (and forget) a grant. */
export function consumeActAs(nonce: unknown): ActAsGrant | null {
  if (typeof nonce !== 'string' || nonce.length !== 64) return null;
  const entry = grants.get(nonce);
  grants.delete(nonce);
  if (!entry || entry.expiresAt <= Date.now()) return null;
  return entry.grant;
}

/** Loopback app only, after markInternalMcpRequest: resolve the act-as header once. */
export function markActAsRequest(req: Request, _res: Response, next: NextFunction) {
  if (isInternalMcpRequest(req) && typeof req.headers[ACT_AS_HEADER] === 'string') {
    const grant = consumeActAs(req.headers[ACT_AS_HEADER]);
    if (grant) (req as any)[ACT_AS_FLAG] = grant;
  }
  if (ACT_AS_HEADER in req.headers) delete req.headers[ACT_AS_HEADER];
  next();
}

export function actAsGrantFor(req: Request): ActAsGrant | null {
  if (!isInternalMcpRequest(req)) return null;
  return ((req as any)[ACT_AS_FLAG] as ActAsGrant | undefined) || null;
}
