import { TestBed } from '@angular/core/testing';
import { of, throwError } from 'rxjs';
import { HttpErrorResponse } from '@angular/common/http';
import { RunCommandComponent, splitCommand } from './run-command.component';
import { ApiService } from '../../services/api.service';
import { StepUpService } from '../../services/step-up.service';
import { ToastService } from '../../shared/feedback/feedback.service';

describe('splitCommand', () => {
  it('splits on spaces and keeps quoted text together', () => {
    expect(splitCommand('npm run seed')).toEqual(['npm', 'run', 'seed']);
    expect(splitCommand(`echo "a b" 'c d' e\\ f`)).toEqual(['echo', 'a b', 'c d', 'e f']);
    expect(splitCommand('echo ""')).toEqual(['echo', '']);
  });
  it('keeps shell characters as plain text', () => {
    expect(splitCommand('echo $HOME; rm -rf / | cat')).toEqual(['echo', '$HOME;', 'rm', '-rf', '/', '|', 'cat']);
  });
  it('rejects an unclosed quote', () => {
    expect(() => splitCommand('echo "oops')).toThrow();
  });
});

describe('Run command', () => {
  const targets = { workloads: [{ name: 'web', containers: [{ name: 'app' }, { name: 'sidecar' }] }] };
  const run = { id: 'run-1', workload: 'web', container: 'app', argv: ['npm', 'run', 'seed'], shell: false, status: 'running' };
  let api: any;
  let stepUp: any;
  beforeEach(async () => {
    api = {
      getCommandTargets: jasmine.createSpy().and.returnValue(of(targets)),
      getCommandRuns: jasmine.createSpy().and.returnValue(of({ runs: [] })),
      getCommandRun: jasmine.createSpy().and.returnValue(of({ ...run, status: 'succeeded', exitCode: 0, logs: 'done' })),
      runCommand: jasmine.createSpy().and.returnValue(of(run)),
      cancelCommandRun: jasmine.createSpy().and.returnValue(of({ ...run, status: 'cancelled' })),
    };
    stepUp = { run: jasmine.createSpy().and.callFake((fn: () => Promise<any>) => fn()) };
    await TestBed.configureTestingModule({
      imports: [RunCommandComponent],
      providers: [{ provide: ApiService, useValue: api }, { provide: StepUpService, useValue: stepUp }, { provide: ToastService, useValue: { ok: jasmine.createSpy(), error: jasmine.createSpy() } }],
    }).compileComponents();
  });
  async function render() {
    const f = TestBed.createComponent(RunCommandComponent);
    f.componentRef.setInput('projectId', 'project');
    f.componentRef.setInput('environmentId', 'env');
    f.componentInstance.open = true;
    await f.componentInstance.load();
    f.detectChanges();
    return f;
  }
  it('loads targets and selects the first workload and container', async () => {
    const f = await render();
    expect(api.getCommandTargets).toHaveBeenCalledWith('project', 'env');
    expect(f.componentInstance.workload).toBe('web');
    expect(f.componentInstance.container).toBe('app');
  });
  it('sends argv, not a string, with step-up', async () => {
    const f = await render();
    f.componentInstance.commandLine = 'npm run "seed all"';
    f.componentInstance.timeoutMinutes = 5;
    await f.componentInstance.run();
    expect(stepUp.run).toHaveBeenCalled();
    expect(api.runCommand).toHaveBeenCalledWith('project', 'env', { workload: 'web', container: 'app', timeoutSeconds: 300, argv: ['npm', 'run', 'seed all'] });
    f.componentInstance.ngOnDestroy();
  });
  it('sends a script only when run in shell is chosen', async () => {
    const f = await render();
    f.componentInstance.commandLine = 'echo $HOME && ls';
    f.componentInstance.shell = true;
    await f.componentInstance.run();
    expect(api.runCommand).toHaveBeenCalledWith('project', 'env', { workload: 'web', container: 'app', timeoutSeconds: 600, shell: true, script: 'echo $HOME && ls' });
    f.componentInstance.ngOnDestroy();
  });
  it('shows why a run could not start and adds it to the history', async () => {
    const failed = { ...run, id: 'run-2', status: 'error', reason: 'The app has no running pod to copy.' };
    api.runCommand.and.returnValue(throwError(() => new HttpErrorResponse({ status: 502, error: { ...failed, error: failed.reason } })));
    const f = await render();
    f.componentInstance.commandLine = 'npm run seed';
    await f.componentInstance.run();
    expect(f.componentInstance.error).toBe('The app has no running pod to copy.');
    expect(f.componentInstance.runs[0].id).toBe('run-2');
    expect(f.componentInstance.current.status).toBe('error');
  });
  it('does not run with an unclosed quote', async () => {
    const f = await render();
    f.componentInstance.commandLine = 'echo "oops';
    await f.componentInstance.run();
    expect(api.runCommand).not.toHaveBeenCalled();
    expect(f.componentInstance.error).toBe('Close the quote.');
  });
});
