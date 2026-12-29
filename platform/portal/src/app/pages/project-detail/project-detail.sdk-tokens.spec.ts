import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, Router, convertToParamMap } from '@angular/router';
import { of } from 'rxjs';
import { ProjectDetailComponent } from './project-detail.component';
import { ApiService } from '../../services/api.service';
import { AuthService } from '../../services/auth.service';

/**
 * SDK token visibility mirrors the API: list needs project devops/owner or global admin/devops;
 * create and revoke also need the global role admin, devops or tech_lead.
 */
describe('Project detail SDK tokens (Settings section)', () => {
  function create(role: string) {
    TestBed.configureTestingModule({
      imports: [ProjectDetailComponent],
      providers: [
        { provide: ActivatedRoute, useValue: { snapshot: { queryParamMap: convertToParamMap({ tab: 'sdk-tokens' }), paramMap: convertToParamMap({ id: 'p1' }) } } },
        { provide: Router, useValue: jasmine.createSpyObj('Router', ['navigate']) },
        { provide: ApiService, useValue: {} },
        { provide: AuthService, useValue: { getRole: () => role, canManageUsers: () => false, getUser: () => ({ id: 'me' }) } },
      ],
    });
    const fixture = TestBed.createComponent(ProjectDetailComponent);
    spyOn(fixture.componentInstance, 'fetchData').and.resolveTo();
    return fixture;
  }

  async function render(role: string, projectRole: string | null) {
    const fixture = create(role);
    await fixture.componentInstance.ngOnInit();
    fixture.componentInstance.myProjectRole = projectRole;
    fixture.componentInstance.section = 'settings';
    fixture.componentInstance.tokens = [];
    fixture.detectChanges();
    return fixture;
  }

  // [global role, project role, can list, can create, can revoke]
  const cases: [string, string | null, boolean, boolean, boolean][] = [
    ['admin', null, true, true, true],
    ['devops', null, true, true, true],
    ['tech_lead', 'devops', true, true, true],
    ['tech_lead', 'owner', true, true, true],
    ['tech_lead', 'developer', false, false, false],
    ['tech_lead', null, false, false, false],
    ['developer', 'owner', true, false, false],
    ['developer', 'developer', false, false, false],
  ];
  for (const [role, projectRole, canList, canCreate, canRevoke] of cases) {
    it(`${role} (project ${projectRole ?? 'none'}): list ${canList}, create ${canCreate}, revoke ${canRevoke}`, async () => {
      const fixture = await render(role, projectRole);
      const c = fixture.componentInstance;
      expect(c.canListSdkTokens).toBe(canList);
      expect(c.canCreateSdkTokens).toBe(canCreate);
      expect(c.canRevokeSdkTokens).toBe(canRevoke);
      const el = fixture.nativeElement as HTMLElement;
      expect(el.textContent?.includes('Generate SDK token')).toBe(canCreate);
      expect(!!el.querySelector('[data-testid="sdk-tokens-no-access"]')).toBe(!canList);
      if (canList) {
        // Without the form the token table spans the full width.
        expect(el.querySelector('[data-testid="sdk-tokens-layout"]')?.classList.contains('grid-2')).toBe(canCreate);
      }
      c.ngOnDestroy();
      fixture.destroy();
    });
  }

  // [global role, project role, can manage members]
  const access: [string, string | null, boolean][] = [
    ['admin', null, true],
    ['devops', null, true],
    ['tech_lead', 'owner', true],
    ['tech_lead', 'devops', false],
    ['developer', 'devops', false],
    ['developer', 'owner', true],
  ];
  for (const [role, projectRole, canManage] of access) {
    it(`${role} (project ${projectRole ?? 'none'}): member controls ${canManage ? 'shown' : 'hidden'}`, async () => {
      const fixture = create(role);
      const c = fixture.componentInstance;
      await c.ngOnInit();
      c.project = { id: 'p1', environments: [] };
      (c as any).api = { getProjectMembers: () => of([{ id: 'm1', userId: 'me', role: projectRole }]) };
      await c.loadMembers();
      expect(c.canManageAccess).toBe(canManage);
      c.ngOnDestroy();
      fixture.destroy();
    });
  }
});
