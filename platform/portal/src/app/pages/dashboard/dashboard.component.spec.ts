import { TestBed } from '@angular/core/testing';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { provideHttpClient } from '@angular/common/http';
import { provideRouter } from '@angular/router';
import { DashboardComponent } from './dashboard.component';
import { ApiService } from '../../services/api.service';
import { AuthService } from '../../services/auth.service';
import { AlertingApiService } from '../alerting/alerting-api.service';
import { of, throwError } from 'rxjs';
import { asContract } from '../../testing/fixture';
import type { AlertIncidentDto, BackupOverview, BootstrapStatusDto, ProjectListItemDto } from '../../contracts';

describe('DashboardComponent', () => {
  let api: jasmine.SpyObj<ApiService>;
  let alerting: jasmine.SpyObj<AlertingApiService>;
  let role = { devops: true, admin: false, users: false };

  const recent = (min: number) => new Date(Date.now() - min * 60000).toISOString();

  beforeEach(async () => {
    role = { devops: true, admin: false, users: false };
    api = jasmine.createSpyObj('ApiService', ['getProjects', 'getBootstrapStatus', 'getPlatformVersion', 'getNodes', 'getBackupStatus', 'getMe', 'getUsers', 'getMyAgentTokens', 'getClusterCapacity', 'getArgoCDStatus']);
    alerting = jasmine.createSpyObj('AlertingApiService', ['allIncidents']);
    await TestBed.configureTestingModule({
      imports: [DashboardComponent],
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        provideRouter([]),
        { provide: ApiService, useValue: api },
        { provide: AlertingApiService, useValue: alerting },
        {
          provide: AuthService,
          useValue: {
            getUser: () => ({ name: 'Asha Rao' }),
            isDevOps: () => role.devops,
            isAdmin: () => role.admin,
            canManageUsers: () => role.users,
          },
        },
      ],
    }).compileComponents();
    api.getProjects.and.returnValue(of(asContract<ProjectListItemDto[]>([])));
    api.getBootstrapStatus.and.returnValue(of(asContract<BootstrapStatusDto>({ services: {} })));
    api.getPlatformVersion.and.returnValue(of({}));
    api.getNodes.and.returnValue(of({ k8sConnected: true, nodes: [{ name: 'node-1', status: 'Ready' }] }));
    api.getBackupStatus.and.returnValue(of(asContract<BackupOverview>({ items: [{ operation: 'backup', status: { success: true, finishedAt: recent(60) } }] })));
    api.getMe.and.returnValue(of({}));
    api.getUsers.and.returnValue(of([]));
    api.getMyAgentTokens.and.returnValue(of({ tokens: [] }));
    api.getClusterCapacity.and.returnValue(of({ detail: false, level: 'ok', percent: { cpu: 20, memory: 30, cpuLimits: 50, memoryLimits: 40 }, nodes: 1, pendingCount: 0 }));
    api.getArgoCDStatus.and.returnValue(of({ connected: true, healthStatus: 'Degraded', syncStatus: 'Synced' }));
    alerting.allIncidents.and.returnValue(of(asContract<AlertIncidentDto[]>([])));
    try { localStorage.removeItem('platform.dashboard.agentCardHidden'); } catch { /* storage unavailable */ }
  });

  it('suggests connecting an AI agent until you have a token, and can be hidden', async () => {
    const fixture = TestBed.createComponent(DashboardComponent);
    await fixture.componentInstance.ngOnInit();
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;
    expect(el.querySelector('[data-testid="dashboard-agent-card"]')).not.toBeNull();
    (el.querySelector('[data-testid="dashboard-agent-hide"]') as HTMLButtonElement).click();
    fixture.detectChanges();
    expect(el.querySelector('[data-testid="dashboard-agent-card"]')).toBeNull();
    fixture.componentInstance.ngOnDestroy();
    try { localStorage.removeItem('platform.dashboard.agentCardHidden'); } catch { /* storage unavailable */ }
  });

  it('does not show the agent card once you have a token', async () => {
    api.getMyAgentTokens.and.returnValue(of({ tokens: [{ id: 't1', isActive: true }] }));
    const fixture = TestBed.createComponent(DashboardComponent);
    await fixture.componentInstance.ngOnInit();
    fixture.detectChanges();
    expect((fixture.nativeElement as HTMLElement).querySelector('[data-testid="dashboard-agent-card"]')).toBeNull();
    fixture.componentInstance.ngOnDestroy();
  });

  async function render() {
    const fixture = TestBed.createComponent(DashboardComponent);
    // ngOnInit starts a refresh interval; run init directly, render, then destroy.
    await fixture.componentInstance.ngOnInit();
    spyOn(fixture.componentInstance, 'ngOnInit').and.stub();
    fixture.detectChanges();
    return fixture;
  }

  it('greets the user and says when everything is running', async () => {
    api.getProjects.and.returnValue(of(asContract<ProjectListItemDto[]>([{ id: 'p1', name: 'shop', environments: [{ id: 'e1', name: 'production' }],
      deployments: [{ id: 'd1', status: 'deployed', environmentId: 'e1', createdAt: recent(5), version: 'v1' }] }])));
    const f = await render();
    const text = f.nativeElement.textContent;
    expect(text).toContain('Asha');
    expect(text).toContain('Everything is running');
    expect(text).toContain('1 of 1 server ready');
    f.destroy();
  });

  it('lists what needs attention, most serious first', async () => {
    api.getProjects.and.returnValue(of(asContract<ProjectListItemDto[]>([{ id: 'p1', name: 'billing', environments: [{ id: 'e1', name: 'production' }],
      deployments: [{ id: 'd1', status: 'failed', environmentId: 'e1', createdAt: recent(5) }] }])));
    alerting.allIncidents.and.returnValue(of(asContract<AlertIncidentDto[]>([{ id: 'i1', projectId: 'p1', status: 'firing', severity: 'warning', title: 'Slow checkout', firstSeenAt: recent(3) }])));
    const f = await render();
    const items = Array.from(f.nativeElement.querySelectorAll('.db-attention li')).map((li: any) => li.textContent);
    expect(items.length).toBe(2);
    expect(items[0]).toContain('billing: the last production deployment failed');
    expect(items[1]).toContain('Slow checkout');
    f.destroy();
  });

  it('drops a stale failed-deploy warning when the environment is healthy now', async () => {
    api.getProjects.and.returnValue(of(asContract<ProjectListItemDto[]>([{ id: 'p1', name: 'billing', environments: [{ id: 'e1', name: 'development' }],
      deployments: [{ id: 'd1', status: 'failed', environmentId: 'e1', createdAt: recent(50) }] }])));
    api.getArgoCDStatus.and.returnValue(of({ connected: true, healthStatus: 'Healthy', syncStatus: 'Synced' }));
    const f = await render();
    expect(api.getArgoCDStatus).toHaveBeenCalledWith('p1', 'development');
    expect(f.nativeElement.querySelectorAll('.db-attention li').length).toBe(0);
    expect(f.nativeElement.textContent).not.toContain('the last development deployment failed');
    expect(f.componentInstance.apps[0].status).toBe('The last deploy failed, but the app is healthy now');
    f.destroy();
  });

  it('shows the platform name when the install has one', async () => {
    api.getBootstrapStatus.and.returnValue(of(asContract<BootstrapStatusDto>({ platformName: 'install.example.test', services: {} })));
    const f = await render();
    expect(f.nativeElement.textContent).toContain('install.example.test');
    f.destroy();
  });

  it('does not show servers when the cluster is unreachable, and says so', async () => {
    api.getNodes.and.returnValue(of({ k8sConnected: false, nodes: [{ name: 'fake', status: 'Ready' }] }));
    const f = await render();
    expect(f.componentInstance.nodes.length).toBe(0);
    expect(f.nativeElement.textContent).toContain('cannot reach the cluster');
    f.destroy();
  });

  it('skips server and backup data for roles that cannot read them', async () => {
    role = { devops: false, admin: false, users: false };
    const f = await render();
    expect(api.getNodes).not.toHaveBeenCalled();
    expect(api.getBackupStatus).not.toHaveBeenCalled();
    expect(f.nativeElement.querySelector('#db-platform')).toBeNull();
    f.destroy();
  });

  it('shows the capacity bar, and warns when pods wait for room', async () => {
    let f = await render();
    expect(f.nativeElement.querySelector('[data-testid="dashboard-capacity"]')).not.toBeNull();
    expect(f.nativeElement.textContent).toContain('20% reserved');
    expect(f.nativeElement.textContent).toContain('Everything is running');
    f.destroy();
    api.getClusterCapacity.and.returnValue(of({ detail: false, level: 'full', percent: { cpu: 77, memory: 40, cpuLimits: 408, memoryLimits: 60 }, nodes: 1, pendingCount: 2 }));
    f = await render();
    const items = Array.from(f.nativeElement.querySelectorAll('.db-attention li')).map((li: any) => li.textContent);
    expect(items.some((t: string) => t.includes('2 pods are waiting for room on the server'))).toBeTrue();
    expect(f.nativeElement.textContent).toContain('limits add up to 408%');
    f.destroy();
  });

  it('keeps working when sources fail', async () => {
    api.getProjects.and.returnValue(throwError(() => new Error('down')));
    alerting.allIncidents.and.returnValue(throwError(() => new Error('down')));
    api.getNodes.and.returnValue(throwError(() => new Error('down')));
    const f = await render();
    expect(f.componentInstance.loaded).toBeTrue();
    expect(f.nativeElement.textContent).toContain('No apps yet');
    f.destroy();
  });

  it('shows the setup checklist on a new install and can hide it', async () => {
    try { localStorage.removeItem('platform.dashboard.setupHidden'); } catch {}
    const f = await render();
    expect(f.nativeElement.textContent).toContain('Get set up');
    f.componentInstance.hideChecklist();
    f.detectChanges();
    expect(f.nativeElement.textContent).not.toContain('Get set up');
    try { localStorage.removeItem('platform.dashboard.setupHidden'); } catch {}
    f.destroy();
  });
});
