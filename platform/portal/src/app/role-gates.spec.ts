import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { provideRouter } from '@angular/router';
import { API_PERMISSION_ROLES, API_ROUTE_ACCESS } from './api-access.generated';
import { UI_GATES, UiGateName, projectRoleAllows, roleHasPermission } from './role-gates';
import { AuthService } from './services/auth.service';

/**
 * Every gated action in the portal asks for the permission its API route requires.
 * api-access.generated.ts is written by the API's role-parity test from the live routes, so a
 * route that changes its gate fails here until the portal follows.
 */
describe('UI role gates match the API', () => {
  const gates = Object.entries(UI_GATES) as [UiGateName, (typeof UI_GATES)[UiGateName]][];

  for (const [name, gate] of gates) {
    it(`${name}: ${gate.route} needs ${gate.permission ?? 'no platform permission'}`, () => {
      const api = API_ROUTE_ACCESS[gate.route];
      if (gate.permission === null) {
        // The route only checks project membership (requireProjectAccess in the handler).
        expect(api).withContext(`${gate.route} has a gate in the API: ${api?.permission}`).toBeUndefined();
      } else {
        expect(api).withContext(`${gate.route} is not a gated API route`).toBeDefined();
        expect(gate.permission).toBe(api.permission);
        expect(API_PERMISSION_ROLES[gate.permission]).withContext(gate.permission).toEqual(api.roles);
      }
    });
  }

  it('knows the built-in roles of every permission it checks', () => {
    for (const [, gate] of gates) {
      if (gate.permission) expect(API_PERMISSION_ROLES[gate.permission]).withContext(gate.permission).toBeDefined();
    }
  });

  it('admins hold every role gate', () => {
    for (const [perm, roles] of Object.entries(API_PERMISSION_ROLES)) {
      if (perm.startsWith('role.')) expect(roles).withContext(perm).toContain('admin');
    }
  });
});

describe('project role check mirrors requireProjectAccess', () => {
  it('platform admins and DevOps pass every project', () => {
    expect(projectRoleAllows('admin', null, 'owner')).toBeTrue();
    expect(projectRoleAllows('devops', null, 'owner')).toBeTrue();
  });

  it('others need a membership at least the required role', () => {
    expect(projectRoleAllows('tech_lead', null, 'viewer')).toBeFalse();
    expect(projectRoleAllows('tech_lead', 'devops', 'devops')).toBeTrue();
    expect(projectRoleAllows('tech_lead', 'developer', 'devops')).toBeFalse();
    expect(projectRoleAllows('developer', 'owner', 'devops')).toBeTrue();
    expect(projectRoleAllows('viewer', 'viewer', 'developer')).toBeFalse();
    expect(projectRoleAllows('developer', 'nonsense', 'viewer')).toBeFalse();
  });
});

describe('AuthService.hasPermission and can', () => {
  let auth: AuthService;

  beforeEach(() => {
    localStorage.removeItem('plat_user_profile');
    TestBed.configureTestingModule({ providers: [provideHttpClient(), provideHttpClientTesting(), provideRouter([])] });
    auth = TestBed.inject(AuthService);
  });

  afterEach(() => localStorage.removeItem('plat_user_profile'));

  it('falls back to the built-in role before /users/me has loaded', () => {
    auth.setUser({ id: 'u1', role: 'tech_lead' });
    expect(auth.hasPermission('role.deployments.rollback')).toBeTrue();
    expect(auth.hasPermission('role.deployments.restart')).toBeFalse();
    expect(auth.hasPermission('users.list')).toBe(roleHasPermission('tech_lead', 'users.list'));
  });

  it('uses the permission list from /users/me (custom roles included)', () => {
    auth.setUser({ id: 'u1', role: 'viewer', permissions: ['role.deployments.restart', 'users.create'] });
    expect(auth.hasPermission('role.deployments.restart')).toBeTrue();
    expect(auth.hasPermission('users.create')).toBeTrue();
    expect(auth.hasPermission('projects.list')).toBeFalse();
  });

  it('combines the permission with the project role', () => {
    auth.setUser({ id: 'u1', role: 'tech_lead' });
    expect(auth.can('rollbackDeployment', 'devops')).toBeTrue();
    expect(auth.can('rollbackDeployment', 'developer')).toBeFalse();
    expect(auth.can('rollbackDeployment', null)).toBeFalse();
    expect(auth.can('restartDeployment', 'owner')).toBeFalse();
    expect(auth.can('manageMembers', 'devops')).toBeFalse();
    expect(auth.can('manageMembers', 'owner')).toBeTrue();
  });

  it('admins pass every gate', () => {
    auth.setUser({ id: 'u1', role: 'admin' });
    for (const name of Object.keys(UI_GATES) as UiGateName[]) {
      expect(auth.can(name, null)).withContext(name).toBeTrue();
    }
  });

  it('viewers pass no gate', () => {
    auth.setUser({ id: 'u1', role: 'viewer' });
    for (const name of Object.keys(UI_GATES) as UiGateName[]) {
      expect(auth.can(name, 'viewer')).withContext(name).toBeFalse();
    }
  });
});
