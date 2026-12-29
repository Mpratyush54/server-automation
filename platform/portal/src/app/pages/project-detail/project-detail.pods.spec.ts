import { TestBed, fakeAsync, tick, discardPeriodicTasks } from '@angular/core/testing';
import { ActivatedRoute, provideRouter } from '@angular/router';
import { HttpErrorResponse } from '@angular/common/http';
import { of, throwError } from 'rxjs';
import { ApiService } from '../../services/api.service';
import { AuthService } from '../../services/auth.service';
import { ProjectDetailComponent } from './project-detail.component';
import { defaultArgoEnvironment, worstArgoStatus } from './argo-status';
import { asContract } from '../../testing/fixture';
import type { ContainerLogsDto } from '../../contracts';
import type { ProjectDetailDto } from '../../contracts';

describe('Project page wiring', () => {
  let api: jasmine.SpyObj<ApiService>;
  let component: ProjectDetailComponent;

  beforeEach(() => {
    api = jasmine.createSpyObj('ApiService', ['getArgoCDStatus', 'getContainerLogs', 'getPodLogs', 'getPods', 'downloadFile']);
    TestBed.configureTestingModule({ providers: [
      provideRouter([]),
      { provide: ActivatedRoute, useValue: {} },
      { provide: ApiService, useValue: api },
      { provide: AuthService, useValue: {} },
    ] });
    component = TestBed.runInInjectionContext(() => new ProjectDetailComponent(
      TestBed.inject(ActivatedRoute), TestBed.inject(ApiService), TestBed.inject(AuthService)
    ));
    component.project = asContract<ProjectDetailDto>({
      id: 'p1', name: 'shop',
      environments: [{ id: 'e-stg', name: 'staging' }, { id: 'e-prod', name: 'production' }],
    });
  });

  it('loads Argo CD status for every environment and shows the worst one', async () => {
    api.getArgoCDStatus.and.callFake((_id: string, env?: string) => env === 'staging'
      ? of({ connected: true, healthStatus: 'Degraded', syncStatus: 'Synced' })
      : of({ connected: true, healthStatus: 'Healthy', syncStatus: 'Synced' }));
    await component.loadArgoStatus();
    expect(api.getArgoCDStatus).toHaveBeenCalledWith('p1', 'staging');
    expect(api.getArgoCDStatus).toHaveBeenCalledWith('p1', 'production');
    expect(component.argoStatus.environment).toBe('staging');
    expect(component.argoStatus.healthStatus).toBe('Degraded');
    expect(Object.keys(component.argoStatuses).sort()).toEqual(['production', 'staging']);
  });

  it('marks an environment offline when its status cannot be read', async () => {
    api.getArgoCDStatus.and.callFake((_id: string, env?: string) => env === 'production'
      ? throwError(() => new Error('down'))
      : of({ connected: true, healthStatus: 'Healthy', syncStatus: 'Synced' }));
    await component.loadArgoStatus();
    expect(component.argoStatuses['production'].connected).toBeFalse();
    expect(component.argoStatus.environment).toBe('production');
  });

  it('prefers production when environments are equally bad', () => {
    const ok = { connected: true, healthStatus: 'Healthy', syncStatus: 'Synced' };
    expect(worstArgoStatus({ staging: ok, production: ok }).environment).toBe('production');
    expect(worstArgoStatus({})).toBeNull();
  });

  it('defaults "New database" and Argo CD to production, else the first environment', () => {
    expect(defaultArgoEnvironment([{ name: 'staging' }, { name: 'production' }])).toBe('production');
    expect(defaultArgoEnvironment([{ name: 'staging' }, { name: 'preview' }])).toBe('staging');
    expect(defaultArgoEnvironment([])).toBe('');
  });

  it('reads pod logs through the project-scoped route, not the cluster-wide one', fakeAsync(() => {
    api.getContainerLogs.and.returnValue(of(asContract<ContainerLogsDto>({ logs: 'hello' })));
    component.openPodLogs({ name: 'web-1', namespace: 'shop-staging', environmentId: 'e-stg' });
    tick();
    expect(api.getContainerLogs).toHaveBeenCalledWith('p1', 'e-stg', 'web-1');
    expect(api.getPodLogs).not.toHaveBeenCalled();
    expect(component.podLogsText).toBe('hello');
    tick(3000);
    expect(api.getContainerLogs).toHaveBeenCalledTimes(2);
    component.closeLogsModal();
    discardPeriodicTasks();
  }));

  it('shows the API error and stops polling when logs fail', fakeAsync(() => {
    api.getContainerLogs.and.returnValue(throwError(() => new HttpErrorResponse({ status: 403, error: { error: 'Forbidden: requires logs access' } })));
    component.openPodLogs({ name: 'web-1', namespace: 'shop-staging', environmentId: 'e-stg' });
    tick();
    expect(component.podLogsText).toContain('Forbidden: requires logs access');
    tick(9000);
    expect(api.getContainerLogs).toHaveBeenCalledTimes(1);
  }));

  it('no longer lists cluster pods from the DevOps-only route', () => {
    expect((component as any).loadK8sPods).toBeUndefined();
    expect(api.getPods).not.toHaveBeenCalled();
  });

  it('downloads a file through the API and saves it with its name', async () => {
    api.downloadFile.and.returnValue(of(new Blob(['x'])));
    const click = spyOn(HTMLAnchorElement.prototype, 'click');
    await component.downloadFile({ id: 'f1', originalName: 'report.pdf', cdnUrl: '/api/storage/file/f1' });
    expect(api.downloadFile).toHaveBeenCalledWith('f1');
    expect(click).toHaveBeenCalled();
    expect(component.downloadingFileId).toBe('');
  });

  it('does not download a file whose upload was not finished', async () => {
    await component.downloadFile({ id: 'f2', originalName: 'half.bin', cdnUrl: null });
    expect(api.downloadFile).not.toHaveBeenCalled();
  });
});
