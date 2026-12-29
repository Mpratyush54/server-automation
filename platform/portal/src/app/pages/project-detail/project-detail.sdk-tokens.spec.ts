import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, Router, convertToParamMap } from '@angular/router';
import { ProjectDetailComponent } from './project-detail.component';
import { ApiService } from '../../services/api.service';
import { AuthService } from '../../services/auth.service';
import { fakeAuth } from '../../testing/fake-auth';

/**
 * SDK token form visibility mirrors the API: create and revoke both need role.sdk-tokens.manage
 * (admin, devops, tech_lead) and project devops access (admins and DevOps pass every project).
 */
describe('Project detail SDK tokens (Settings section)', () => {
  function create(role: string) {
    TestBed.configureTestingModule({
      imports: [ProjectDetailComponent],
      providers: [
        { provide: ActivatedRoute, useValue: { snapshot: { queryParamMap: convertToParamMap({ tab: 'sdk-tokens' }), paramMap: convertToParamMap({ id: 'p1' }) } } },
        { provide: Router, useValue: jasmine.createSpyObj('Router', ['navigate']) },
        { provide: ApiService, useValue: {} },
        { provide: AuthService, useValue: fakeAuth(role) },
      ],
    });
    const fixture = TestBed.createComponent(ProjectDetailComponent);
    spyOn(fixture.componentInstance, 'fetchData').and.resolveTo();
    return fixture;
  }

  async function render(role: string, membership: string | null) {
    const fixture = create(role);
    await fixture.componentInstance.ngOnInit();
    fixture.componentInstance.myProjectRole = membership;
    fixture.componentInstance.refreshPermissions();
    fixture.componentInstance.section = 'settings';
    fixture.componentInstance.tokens = [];
    fixture.detectChanges();
    return fixture;
  }

  const cases: [string, string | null, boolean, boolean][] = [
    ['admin', null, true, true],
    ['devops', null, true, true],
    ['tech_lead', 'devops', true, true],
    ['tech_lead', 'developer', false, false],
    ['developer', 'owner', false, false],
  ];
  for (const [role, membership, canCreate, canRevoke] of cases) {
    it(`${role} (project ${membership || 'none'}): generate form ${canCreate ? 'shown' : 'hidden'}, revoke ${canRevoke ? 'allowed' : 'hidden'}`, async () => {
      const fixture = await render(role, membership);
      const c = fixture.componentInstance;
      expect(c.canCreateSdkTokens).toBe(canCreate);
      expect(c.canRevokeSdkTokens).toBe(canRevoke);
      const el = fixture.nativeElement as HTMLElement;
      expect(el.textContent?.includes('Generate SDK token')).toBe(canCreate);
      // Without the form the token table spans the full width.
      expect(el.querySelector('[data-testid="sdk-tokens-layout"]')?.classList.contains('grid-2')).toBe(canCreate);
      c.ngOnDestroy();
      fixture.destroy();
    });
  }
});
