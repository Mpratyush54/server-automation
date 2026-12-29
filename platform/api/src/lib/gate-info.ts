/**
 * Description attached to every access-gate middleware (role lists, named role gates, RBAC
 * permissions), read by tests/unit/role-parity.test.ts to list each route's gate. It has no
 * effect on the request. Kept apart from middleware/auth so route tests that mock that module
 * still get working tags.
 */
export interface GateInfo {
  kind: 'role' | 'permission' | 'agentScopeOrRole' | 'humanRoleIfHuman';
  /** Named gate or permission(s) from config/permissions.ts, when the route uses one. */
  name?: string;
  scopes?: string[];
}

export const GATE_INFO = Symbol.for('cairn.gateInfo');

export function tagGate<T>(fn: T, info: GateInfo): T {
  if (typeof fn === 'function') (fn as any)[GATE_INFO] = info;
  return fn;
}

export function gateInfoOf(fn: unknown): GateInfo | undefined {
  return typeof fn === 'function' ? (fn as any)[GATE_INFO] : undefined;
}
