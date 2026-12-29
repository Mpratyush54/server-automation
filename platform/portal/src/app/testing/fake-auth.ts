import { AuthService } from '../services/auth.service';
import { roleHasPermission } from '../role-gates';

/**
 * An AuthService stand-in for specs: a signed-in person with a built-in role. Permission checks
 * (hasPermission, can) behave like the real service before /users/me has loaded, so a spec sees
 * the same gates the page does.
 */
export function fakeAuth(role: string, overrides: Record<string, unknown> = {}): any {
  const user = { id: 'me', email: 'me@example.com', role };
  const auth: any = {
    getRole: () => role,
    getUser: () => user,
    isAdmin: () => role === 'admin',
    isDevOps: () => role === 'devops',
    canManageUsers: () => role === 'admin' || role === 'devops',
    isTechLeadOrDevOps: () => role === 'admin' || role === 'devops' || role === 'tech_lead',
    hasPermission: (name: string) => roleHasPermission(role, name),
    ...overrides,
  };
  auth.can = (gate: any, membershipRole?: string | null) => AuthService.prototype.can.call(auth, gate, membershipRole);
  return auth;
}
