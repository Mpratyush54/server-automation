import { ACT_AS_HEADER, ActAsGrant, registerActAs, revokeActAs } from './agent-act-as';
import { ActionHttpRequest, sanitizeActionResult } from './agent-actions';
import { MCP_INTERNAL_HEADER, mcpInternalSecret } from './mcp-internal';
import { loopbackApiBaseUrl } from './mcp-loopback';

export interface ActionExecResult {
  ok: boolean;
  status: number;
  /** Route response with value-like fields removed. */
  body: unknown;
}

const EXEC_TIMEOUT_MS = 60_000;

/**
 * Carry out an approved typed action: replay it against the API's own route through the
 * loopback app, as the person the agent acts for (one-time act-as grant, lib/agent-act-as.ts).
 * The route does its own role, project and validation checks and writes its usual audit entry,
 * which carries the agent attribution from `grant.audit`.
 */
export async function executeAgentAction(
  request: ActionHttpRequest,
  grant: ActAsGrant,
  idempotencyKey: string,
): Promise<ActionExecResult> {
  const base = await loopbackApiBaseUrl();
  const url = new URL(`${base}${request.path}`);
  for (const [k, v] of Object.entries(request.query || {})) url.searchParams.set(k, v);
  const nonce = registerActAs(grant);
  try {
    const res = await fetch(url.toString(), {
      method: request.method,
      headers: {
        Accept: 'application/json',
        ...(request.body ? { 'Content-Type': 'application/json' } : {}),
        [MCP_INTERNAL_HEADER]: mcpInternalSecret(),
        [ACT_AS_HEADER]: nonce,
        'Idempotency-Key': idempotencyKey,
      },
      body: request.body ? JSON.stringify(request.body) : undefined,
      signal: AbortSignal.timeout(EXEC_TIMEOUT_MS),
    });
    const text = await res.text();
    let body: unknown = null;
    if (text) {
      try { body = JSON.parse(text); } catch { body = text.slice(0, 2000); }
    }
    return { ok: res.ok, status: res.status, body: sanitizeActionResult(body) };
  } catch (err) {
    const timedOut = (err as { name?: string } | null)?.name === 'TimeoutError';
    return {
      ok: false,
      status: timedOut ? 504 : 502,
      body: { error: timedOut ? 'The action timed out; check its status before retrying.' : 'The action could not be run.' },
    };
  } finally {
    revokeActAs(nonce);
  }
}
