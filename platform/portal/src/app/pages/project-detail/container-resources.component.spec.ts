import { TestBed } from '@angular/core/testing';
import { of, throwError } from 'rxjs';
import { ContainerResourcesComponent } from './container-resources.component';
import { ApiService } from '../../services/api.service';
import { ToastService } from '../../shared/feedback/feedback.service';

describe('Container resources', () => {
  const defaults = { requests: { cpu: '100m', memory: '128Mi' }, limits: { cpu: '1', memory: '512Mi' } };
  const result = {
    settings: null, defaults, effective: defaults,
    workloads: [
      { name: 'source-env', managedBy: 'cairn', containers: [{ name: 'app', ...defaults }] },
      { name: 'web', managedBy: 'repo', containers: [{ name: 'web', requests: { cpu: '50m', memory: '64Mi' }, limits: { cpu: null, memory: '256Mi' } }] },
    ],
    quota: { name: 'project-quota', hard: { 'limits.memory': '2Gi' }, used: {} }, limitRange: null,
  };
  let api: any;
  let toast: any;
  beforeEach(async () => {
    api = {
      getEnvironmentResources: jasmine.createSpy().and.returnValue(of(result)),
      putEnvironmentResources: jasmine.createSpy().and.returnValue(of({ ...result, settings: defaults, updatedWorkloads: 1 })),
      resetEnvironmentResources: jasmine.createSpy().and.returnValue(of(result)),
    };
    toast = { ok: jasmine.createSpy(), error: jasmine.createSpy() };
    await TestBed.configureTestingModule({ imports: [ContainerResourcesComponent], providers: [{ provide: ApiService, useValue: api }, { provide: ToastService, useValue: toast }] }).compileComponents();
  });
  async function render(edit = true) {
    const f = TestBed.createComponent(ContainerResourcesComponent);
    f.componentRef.setInput('projectId', 'project');
    f.componentRef.setInput('environmentId', 'env');
    f.componentRef.setInput('canEdit', edit);
    f.detectChanges(); await f.whenStable(); f.detectChanges();
    return f;
  }

  it('shows the values in use and marks repository workloads as set in the repo', async () => {
    const f = await render();
    expect(api.getEnvironmentResources).toHaveBeenCalledWith('project', 'env');
    expect(f.componentInstance.values).toEqual(defaults);
    const text = f.nativeElement.textContent;
    expect(text).toContain('Set in your repo');
    expect(text).toContain('web/web');
    expect(text).toContain('not set CPU');
    expect(text).toContain('Built-in values');
  });

  it('saves trimmed values and reports restarted pods', async () => {
    const f = await render();
    f.componentInstance.values.limits.memory = ' 1Gi ';
    await f.componentInstance.save();
    expect(api.putEnvironmentResources).toHaveBeenCalledWith('project', 'env', { requests: { cpu: '100m', memory: '128Mi' }, limits: { cpu: '1', memory: '1Gi' } });
    expect(toast.ok).toHaveBeenCalledWith('Container resources saved. Pods are restarting with the new values.');
    expect(f.componentInstance.custom).toBeTrue();
  });

  it('shows the quota message when the API refuses', async () => {
    api.putEnvironmentResources.and.returnValue(throwError(() => ({ error: { error: 'Memory limit 2Gi × 2 pods needs 4Gi' } })));
    const f = await render();
    await f.componentInstance.save();
    f.detectChanges();
    expect(f.nativeElement.querySelector('[role="alert"]').textContent).toContain('needs 4Gi');
  });

  it('is read-only for viewers', async () => {
    const f = await render(false);
    expect(f.nativeElement.querySelector('fieldset').disabled).toBeTrue();
    expect(f.nativeElement.querySelector('button[type="submit"]')).toBeNull();
    await f.componentInstance.save();
    expect(api.putEnvironmentResources).not.toHaveBeenCalled();
  });

  it('warns when the values will not fit on the server, without blocking save', async () => {
    api.validateEnvironmentResources = jasmine.createSpy().and.returnValue(of({ ok: true, quotaError: null,
      capacity: { fits: false, message: "Won't fit: needs 2 CPU more, 920m CPU free." } }));
    const f = await render();
    f.componentInstance.values.requests.cpu = '1';
    await f.componentInstance.check();
    f.detectChanges();
    expect(api.validateEnvironmentResources).toHaveBeenCalledWith('project', 'env', { requests: { cpu: '1', memory: '128Mi' }, limits: { cpu: '1', memory: '512Mi' } });
    expect(f.nativeElement.textContent).toContain("Won't fit: needs 2 CPU more, 920m CPU free.");
    expect(f.nativeElement.querySelector('button[type="submit"]').disabled).toBeFalse();
  });
});
