import { TestBed } from '@angular/core/testing';
import { of } from 'rxjs';
import { EnvironmentRuntimeComponent } from './environment-runtime.component';
import { ApiService } from '../../services/api.service';

describe('Environment runtime', () => {
  const pod = {
    name: 'web-1', phase: 'Running', ready: false, restarts: 3, createdAt: new Date().toISOString(), startedAt: null, reason: null, message: null,
    initContainers: [],
    containers: [{ name: 'app', state: 'waiting', reason: 'CrashLoopBackOff', restartCount: 3, problem: 'Container app keeps crashing (last exit code 1).', lastTermination: { reason: 'Error', exitCode: 1, finishedAt: null } }],
  };
  let api: any;
  beforeEach(async () => {
    api = {
      getEnvironmentPods: jasmine.createSpy().and.returnValue(of({ deployed: true, pods: [pod] })),
      getEnvironmentEvents: jasmine.createSpy().and.returnValue(of({ deployed: true, events: [{ type: 'Warning', reason: 'BackOff', message: 'Back-off restarting', object: { kind: 'Pod', name: 'web-1' }, count: 4, lastSeen: null }] })),
      getContainerLogs: jasmine.createSpy().and.returnValue(of({ logs: 'boom\n', truncated: false })),
      getEnvironmentVariableStatus: jasmine.createSpy().and.returnValue(of({ deployed: true, workloads: [{ kind: 'Deployment', name: 'web', volumes: [], containers: [{ name: 'app',
        variables: [{ name: 'DB', source: 'configMap', ref: 'cfg', key: 'URL' }],
        refs: [{ kind: 'Secret', name: 'api', via: 'env', optional: false, exists: false, keys: [], missingKeys: [], problem: 'Secret api does not exist' }] }] }] })),
    };
    await TestBed.configureTestingModule({ imports: [EnvironmentRuntimeComponent], providers: [{ provide: ApiService, useValue: api }] }).compileComponents();
  });
  async function open() {
    const f = TestBed.createComponent(EnvironmentRuntimeComponent);
    f.componentRef.setInput('projectId', 'project');
    f.componentRef.setInput('environmentId', 'env');
    f.detectChanges();
    const details: HTMLDetailsElement = f.nativeElement.querySelector('details');
    details.open = true;
    await f.componentInstance.toggle({ target: details } as any);
    f.detectChanges();
    return f;
  }

  it('loads nothing until opened', () => {
    const f = TestBed.createComponent(EnvironmentRuntimeComponent);
    f.detectChanges();
    expect(api.getEnvironmentPods).not.toHaveBeenCalled();
  });

  it('shows pods with container reasons and problems', async () => {
    const f = await open();
    expect(api.getEnvironmentPods).toHaveBeenCalledWith('project', 'env');
    const text = f.nativeElement.textContent;
    expect(text).toContain('web-1');
    expect(text).toContain('waiting, CrashLoopBackOff');
    expect(text).toContain('keeps crashing');
    expect(text).toContain('Previous container');
  });

  it('opens the previous container logs of a crashing container', async () => {
    const f = await open();
    await f.componentInstance.openLogs(pod, pod.containers[0], true);
    f.detectChanges();
    expect(api.getContainerLogs).toHaveBeenCalledWith('project', 'env', 'web-1', { container: 'app', previous: true });
    expect(f.nativeElement.querySelector('pre').textContent).toContain('boom');
  });

  it('filters events to one pod and shows variable status without values', async () => {
    const f = await open();
    await f.componentInstance.openEvents('web-1');
    expect(api.getEnvironmentEvents).toHaveBeenCalledWith('project', 'env', { object: 'web-1', type: undefined });
    await f.componentInstance.show('variables');
    f.detectChanges();
    const text = f.nativeElement.textContent;
    expect(text).toContain('missing');
    expect(text).toContain('ConfigMap cfg, key URL');
  });
});
