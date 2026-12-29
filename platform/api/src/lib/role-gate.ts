import { UserRole } from '../entities/User';
import { RoleGate, rolesForGate } from '../config/permissions';
import { expressRequireRole, requireAgentScopeOrRole } from '../middleware/auth';
import { tagGate } from './gate-info';

/** Built-in roles for a named gate in config/permissions.ts (ROLE_GATES), admin first. */
export function gateRoles(gate: RoleGate): UserRole[] {
  return rolesForGate(gate) as UserRole[];
}

/**
 * A named role gate: same behaviour as expressRequireRole with that gate's roles. Use this rather
 * than a literal role list so the portal can check the same name (AuthService.hasPermission).
 */
export function requireRoleGate(gate: RoleGate) {
  return tagGate(expressRequireRole(gateRoles(gate)), { kind: 'role', name: gate });
}

/** requireAgentScopeOrRole with a named gate for the human side. */
export function requireAgentScopeOrGate(scopes: string[], gate: RoleGate) {
  return tagGate(requireAgentScopeOrRole(scopes, gateRoles(gate)), { kind: 'agentScopeOrRole', name: gate, scopes: [...scopes] });
}
