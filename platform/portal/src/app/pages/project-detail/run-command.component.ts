import { Component, Input, OnDestroy, inject } from '@angular/core';
import { DatePipe } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { firstValueFrom } from 'rxjs';
import { ApiService } from '../../services/api.service';
import { StepUpService } from '../../services/step-up.service';
import { ToastService, errorText } from '../../shared/feedback/feedback.service';

/**
 * Split a typed command into arguments without a shell (same rules as the API's
 * splitCommandLine): spaces separate, quotes group, backslash escapes. No $VARS, pipes or globs.
 */
export function splitCommand(line: string): string[] {
  const out: string[] = [];
  let current = '';
  let quote: string | null = null;
  let started = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (ch === quote) quote = null;
      else if (ch === '\\' && quote === '"' && i + 1 < line.length) current += line[++i];
      else current += ch;
    } else if (ch === '"' || ch === "'") { quote = ch; started = true; }
    else if (ch === '\\' && i + 1 < line.length) { current += line[++i]; started = true; }
    else if (/\s/.test(ch)) { if (started) { out.push(current); current = ''; started = false; } }
    else { current += ch; started = true; }
  }
  if (quote) throw new Error('Unclosed quote');
  if (started) out.push(current);
  return out;
}

const ACTIVE = ['pending', 'running'];

/** "Run command": a one-off command in the app's container, run from its current image, with history. */
@Component({
  selector: 'app-run-command',
  standalone: true,
  imports: [FormsModule, DatePipe],
  templateUrl: './run-command.component.html',
  styleUrls: ['./project-section-shared.css', './run-command.component.css'],
})
export class RunCommandComponent implements OnDestroy {
  @Input() projectId = '';
  @Input() environmentId = '';
  private stepUp = inject(StepUpService);
  open = false;
  loading = false;
  running = false;
  error = '';
  workloads: any[] = [];
  runs: any[] = [];
  workload = '';
  container = '';
  commandLine = '';
  shell = false;
  timeoutMinutes = 10;
  current: any = null;
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(private api: ApiService, private toast: ToastService) {}

  ngOnDestroy() { this.stopPolling(); }

  get containers(): any[] { return this.workloads.find(w => w.name === this.workload)?.containers || []; }

  get argv(): string[] | null {
    if (this.shell) return null;
    try { return splitCommand(this.commandLine); } catch { return null; }
  }

  get argvError(): string {
    if (this.shell || !this.commandLine.trim()) return '';
    try { splitCommand(this.commandLine); return ''; } catch { return 'Close the quote.'; }
  }

  async toggle(event: Event) {
    this.open = (event.target as HTMLDetailsElement).open;
    if (this.open) await this.load();
    else this.stopPolling();
  }

  async load() {
    this.loading = true;
    this.error = '';
    try {
      const [targets, history] = await Promise.all([
        firstValueFrom(this.api.getCommandTargets(this.projectId, this.environmentId)),
        firstValueFrom(this.api.getCommandRuns(this.projectId, this.environmentId)),
      ]);
      this.workloads = targets.workloads || [];
      this.runs = history.runs || [];
      if (!this.workloads.some(w => w.name === this.workload)) this.selectWorkload(this.workloads[0]?.name || '');
    } catch (e: any) {
      this.error = errorText(e, 'Commands are unavailable. Try again.');
    } finally { this.loading = false; }
  }

  selectWorkload(name: string) {
    this.workload = name;
    this.container = this.containers[0]?.name || '';
  }

  async run() {
    if (this.running || !this.workload || !this.container || !this.commandLine.trim()) return;
    const argv = this.argv;
    if (!this.shell && !argv?.length) { this.error = this.argvError || 'Enter a command.'; return; }
    const body: any = { workload: this.workload, container: this.container, timeoutSeconds: Math.round(Number(this.timeoutMinutes) * 60) };
    if (this.shell) { body.shell = true; body.script = this.commandLine; } else body.argv = argv;
    this.running = true;
    this.error = '';
    try {
      this.current = await this.stepUp.run(() => firstValueFrom(this.api.runCommand(this.projectId, this.environmentId, body)), 'Run a command in the app');
      this.runs = [this.current, ...this.runs.filter(r => r.id !== this.current.id)];
      if (this.current.status === 'error') this.error = this.current.reason || 'The command could not be started.';
      else this.poll();
    } catch (e: any) {
      // The run was saved but could not start (502): show it in the history with its reason.
      const failed = e?.error && typeof e.error === 'object' && e.error.id ? e.error : null;
      if (failed) {
        this.current = failed;
        this.runs = [failed, ...this.runs.filter(r => r.id !== failed.id)];
      }
      this.error = errorText(e, 'The command was not started. Try again.');
    } finally { this.running = false; }
  }

  async show(run: any) {
    this.stopPolling();
    try {
      this.current = await firstValueFrom(this.api.getCommandRun(this.projectId, this.environmentId, run.id));
      if (ACTIVE.includes(this.current.status)) this.poll();
    } catch (e: any) { this.error = errorText(e, 'This run is unavailable.'); }
  }

  async cancel() {
    if (!this.current || !ACTIVE.includes(this.current.status)) return;
    try {
      this.current = await this.stepUp.run(() => firstValueFrom(this.api.cancelCommandRun(this.projectId, this.environmentId, this.current.id)), 'Stop the command');
      this.stopPolling();
      this.toast.ok('Command stopped');
      this.updateHistory();
    } catch (e: any) { this.error = errorText(e, 'The command was not stopped.'); }
  }

  isActive(run: any) { return ACTIVE.includes(run?.status); }

  statusClass(status: string): string {
    if (status === 'succeeded') return 'status status-ok';
    if (ACTIVE.includes(status)) return 'status status-info';
    if (status === 'cancelled') return 'status';
    return 'status status-down';
  }

  statusText(run: any): string {
    const labels: Record<string, string> = { pending: 'Starting', running: 'Running', succeeded: 'Succeeded', failed: 'Failed', timed_out: 'Timed out', cancelled: 'Stopped', error: 'Not started' };
    const label = labels[run.status] || run.status;
    return run.exitCode != null && run.status !== 'succeeded' ? `${label}, exit code ${run.exitCode}` : label;
  }

  display(run: any): string {
    if (run.shell) return run.argv?.[2] ?? '';
    return (run.argv || []).map((a: string) => (/[\s"'\\]/.test(a) || a === '' ? JSON.stringify(a) : a)).join(' ');
  }

  private poll() {
    this.stopPolling();
    this.timer = setTimeout(async () => {
      if (!this.current) return;
      try {
        this.current = await firstValueFrom(this.api.getCommandRun(this.projectId, this.environmentId, this.current.id));
      } catch { /* keep the last state and retry */ }
      this.updateHistory();
      if (this.open && this.isActive(this.current)) this.poll();
    }, 2000);
  }

  private updateHistory() {
    if (!this.current) return;
    const summary = { ...this.current };
    delete summary.logs;
    delete summary.image;
    delete summary.truncated;
    this.runs = this.runs.map(r => (r.id === summary.id ? summary : r));
  }

  private stopPolling() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }
}
