import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, ParamMap, Router, convertToParamMap } from '@angular/router';
import { BehaviorSubject, of } from 'rxjs';
import { ProjectDetailComponent } from './project-detail.component';
import { ApiService } from '../../services/api.service';
import { AuthService } from '../../services/auth.service';

/**
 * Angular reuses the project page when only the URL changes (search, the bell,
 * links to another project, section, issue or check). The page must follow it.
 */
describe('Project detail follows route changes', () => {
  let params: BehaviorSubject<ParamMap>;
  let query: BehaviorSubject<ParamMap>;
  let route: any;
  let api: any;

  function create(id: string, q: Record<string, string> = {}) {
    params = new BehaviorSubject(convertToParamMap({ id }));
    query = new BehaviorSubject(convertToParamMap(q));
    route = { snapshot: { paramMap: params.value, queryParamMap: query.value }, paramMap: params, queryParamMap: query };
    api = {
      getProject: jasmine.createSpy('getProject').and.callFake((pid: string) => of({ id: pid, name: 'project ' + pid, environments: [] })),
      getObservabilityStatus: () => of({ enabled: false }),
    };
    TestBed.configureTestingModule({
      imports: [ProjectDetailComponent],
      providers: [
        { provide: ActivatedRoute, useValue: route },
        { provide: Router, useValue: jasmine.createSpyObj('Router', ['navigate']) },
        { provide: ApiService, useValue: api },
        { provide: AuthService, useValue: { getRole: () => 'devops', canManageUsers: () => false, getUser: () => null } },
      ],
    });
    const c = TestBed.createComponent(ProjectDetailComponent).componentInstance;
    // Only the project fetch matters here; the per-panel loaders are stubbed.
    for (const m of ['loadGitInfo', 'loadDeployments', 'loadFiles', 'loadLogs', 'loadMetrics', 'loadDbConnections', 'loadTokens', 'loadArgoStatus', 'loadMembers', 'loadBackups'] as const) {
      spyOn(c as any, m).and.resolveTo();
    }
    spyOn(c, 'loadMonitoringData').and.resolveTo([]);
    return c;
  }

  function navigate(id: string, q: Record<string, string>) {
    // Angular updates the snapshot before the observables emit.
    route.snapshot = { paramMap: convertToParamMap({ id }), queryParamMap: convertToParamMap(q) };
    query.next(route.snapshot.queryParamMap);
    if (params.value.get('id') !== id) params.next(route.snapshot.paramMap);
  }

  afterEach(() => TestBed.resetTestingModule());

  it('loads another project when the :id changes and drops the old one', async () => {
    const c = create('p1');
    await c.ngOnInit();
    expect(c.project.id).toBe('p1');
    c.provisionedCreds = { password: 'old-project-secret' };
    c.deployments = [{ id: 'd1' }];

    navigate('p2', {});
    expect(c.project).toBeNull(); // reset before the new fetch answers
    expect(c.provisionedCreds).toBeNull();
    expect(c.deployments).toEqual([]);
    await new Promise((r) => setTimeout(r));
    expect(api.getProject).toHaveBeenCalledWith('p2');
    expect(c.project.id).toBe('p2');
    expect(c.projectKey).toBe('p2');
    c.ngOnDestroy();
  });

  it('re-applies ?tab= and ?issue= when only the query changes', async () => {
    const c = create('p1');
    await c.ngOnInit();
    expect(c.section).toBe('overview');

    navigate('p1', { tab: 'monitoring', view: 'errors', issue: 'iss-9' });
    expect(c.section).toBe('monitoring');
    expect(c.monitoringView).toBe('errors');
    expect(c.monitoringIssue).toBe('iss-9');
    expect(c.loadMonitoringData).toHaveBeenCalled();
    expect(api.getProject).toHaveBeenCalledTimes(1); // same project: no refetch
    c.ngOnDestroy();
  });

  it('does not load again for a URL the page wrote itself', async () => {
    const c = create('p1', { tab: 'monitoring', view: 'errors' });
    await c.ngOnInit();
    (c.loadMonitoringData as jasmine.Spy).calls.reset();
    navigate('p1', { tab: 'monitoring', view: 'errors', issue: 'iss-1' });
    expect(c.monitoringIssue).toBe('iss-1');
    expect(c.loadMonitoringData).not.toHaveBeenCalled();
    c.ngOnDestroy();
  });

  it('passes ?check= on to the uptime view', async () => {
    const c = create('p1', { tab: 'monitoring', view: 'uptime' });
    await c.ngOnInit();
    navigate('p1', { tab: 'monitoring', view: 'uptime', check: 'chk-2' });
    expect(c.monitoringCheck).toBe('chk-2');
    c.ngOnDestroy();
  });

  it('a link without ?tab= goes back to the overview', async () => {
    const c = create('p1', { tab: 'settings' });
    await c.ngOnInit();
    expect(c.section).toBe('settings');
    navigate('p1', {});
    expect(c.section).toBe('overview');
    c.ngOnDestroy();
  });

  it('stops following the route once destroyed', async () => {
    const c = create('p1');
    await c.ngOnInit();
    c.ngOnDestroy();
    navigate('p2', { tab: 'settings' });
    expect(c.section).toBe('overview');
    expect(api.getProject).toHaveBeenCalledTimes(1);
    expect(params.observed).toBeFalse();
    expect(query.observed).toBeFalse();
  });
});
