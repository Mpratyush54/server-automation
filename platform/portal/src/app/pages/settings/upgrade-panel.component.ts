import { Component, OnDestroy, OnInit, inject } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { HttpClient } from '@angular/common/http';
import { firstValueFrom } from 'rxjs';
import { StepUpService } from '../../services/step-up.service';
import { ToastService, errorText } from '../../shared/feedback/feedback.service';
import { HostOp, opStateWord } from './backup-setup.component';

/** Advice after a failed upgrade: platformctl rolls back on failed health checks, like the CLI. */
export function upgradeFailureAdvice(log: string | undefined, to: string): string[] {
  const text = log || '';
  const out: string[] = [];
  if (/preflight refused upgrade/i.test(text)) {
    out.push('Nothing was changed: the checks before the upgrade failed. Fix what the log names, then try again.');
  } else if (/irreversible migration failed/i.test(text)) {
    out.push('A database change that cannot be undone failed. Restoring the database needs your backup key, so run this on the server:');
    out.push(`cat identity.txt | ssh you@server 'sudo -n platformctl upgrade --to ${to} --yes --restore-failed-migration'`);
  } else {
    out.push('If the new version failed its health checks, Cairn rolled back to the previous version on its own. Read the log for the cause.');
  }
  out.push(`To retry or see the same output on the server, run: sudo platformctl upgrade --to ${to}`);
  return out;
}

/**
 * Upgrade from the portal (#7). Runs `platformctl upgrade` on the server, with the same backup,
 * checks and rollback as the command line, and follows its log. Admins only.
 */
@Component({
  selector: 'app-upgrade-panel',
  standalone: true,
  imports: [CommonModule, FormsModule],
  styleUrl: './settings.component.css',
  template: `
<section class="card card-flush st-section" aria-labelledby="st-up">
  <div class="card-header">
    <h2 id="st-up">Upgrade</h2>
    @if (info?.updateAvailable) { <span class="status status-warn">New version available</span> }
  </div>
  @if (loadError) { <p class="st-body st-msg st-err" role="alert">{{ loadError }}</p> }
  @if (info) {
    <div class="st-rows">
      <div class="st-row">
        <div class="st-label"><label>This server</label><p>The Cairn release it runs.</p></div>
        <div class="st-field"><span class="mono">{{ info.current || 'unknown' }}</span></div>
      </div>
      <div class="st-row">
        <div class="st-label"><label>Latest release</label><p>The release marked Latest on GitHub.</p></div>
        <div class="st-field">
          @if (info.latest) {
            <span><span class="mono">{{ info.latest.tag }}</span> · <a [href]="info.latest.url" target="_blank" rel="noopener">What changed</a></span>
          } @else {
            <span class="muted">Not known. Runs with no outbound internet access: upgrade on the server with <code>{{ info.serverCommand }}</code>.</span>
          }
        </div>
      </div>
      @if (info.canUpgrade && !running) {
        <div class="st-row">
          <div class="st-label">
            <label for="up-confirm">Confirm</label>
            <p>Cairn backs up first, checks that everything is healthy and rolls back on its own if the new version fails its checks. The portal may be unavailable for a few minutes.</p>
          </div>
          <div class="st-field">
            <input id="up-confirm" class="mono" [(ngModel)]="confirm" [placeholder]="'Type ' + info.confirmation" autocomplete="off" spellcheck="false">
            <span class="form-hint">Type <code>{{ info.confirmation }}</code> to upgrade.</span>
            <button type="button" class="btn btn-primary btn-sm st-fit" [disabled]="busy || confirm.trim() !== info.confirmation" (click)="start()">Upgrade to {{ info.latest.tag }}</button>
          </div>
        </div>
      } @else if (info.updateAvailable && !running && info.hostOperations?.enabled === false) {
        <div class="st-row">
          <div class="st-label">
            <label>Upgrade on the server</label>
            <p>Portal actions on the server are off. Run this on the server; it backs up first and rolls back on its own if the new version fails its checks.</p>
          </div>
          <div class="st-field">
            <pre class="st-pre mono" data-testid="upgrade-server-command">{{ info.serverCommand }}</pre>
            <span class="form-hint">To upgrade from the portal instead, run <code>{{ info.hostOperations.enableCommand }}</code> on the server once.</span>
          </div>
        </div>
      } @else if (!info.updateAvailable && info.latest) {
        <p class="st-body st-note">This server runs the latest release.</p>
      }
    </div>
  }

  @if (current) {
    <div class="st-body" aria-live="polite">
      <h3 class="st-subhead">{{ current.summary }}
        <span class="status" [ngClass]="current.state === 'succeeded' ? 'status-ok' : current.state === 'failed' ? 'status-down' : 'status-warn'">{{ stateWord(current.state) }}</span>
      </h3>
      @if (current.state === 'running' || current.state === 'pending') {
        <p class="st-note">You can leave this page; the upgrade keeps running on the server. If the portal stops answering for a minute, the new version is starting.</p>
      }
      @if (current.reason) { <p class="st-msg st-err">{{ current.reason }}</p> }
      @if (current.state === 'failed') {
        @for (line of advice(); track line) { <p class="st-note">{{ line }}</p> }
      }
      @if (current.state === 'succeeded') {
        <p class="st-note">Upgrade finished. Reload the page to use the new version. On a server with more than one node, run <code>sudo platformctl update</code> on each of the other servers.</p>
      }
      @if (current.log) { <pre class="st-pre st-log">{{ current.log }}</pre> }
    </div>
  }

  @if (info?.history?.length) {
    <details class="st-details st-body">
      <summary>History</summary>
      <ul class="st-results">
        @for (h of info.history; track $index) {
          <li>
            <span class="status" [ngClass]="h.status === 'succeeded' ? 'status-ok' : h.status === 'started' ? 'status-warn' : 'status-down'">{{ historyWord(h.status) }}</span>
            <span class="mono">{{ h.from }} → {{ h.to }}</span>
            <span class="st-result-detail">{{ h.started | date:'medium' }}</span>
          </li>
        }
      </ul>
    </details>
  }
</section>
`,
})
export class UpgradePanelComponent implements OnInit, OnDestroy {
  info: any = null;
  loadError = '';
  confirm = '';
  busy = false;
  current: HostOp | null = null;
  readonly stateWord = opStateWord;

  private http = inject(HttpClient);
  private stepUp = inject(StepUpService);
  private toast = inject(ToastService);
  private timer?: ReturnType<typeof setInterval>;
  private failures = 0;

  get running(): boolean { return !!this.current && (this.current.state === 'pending' || this.current.state === 'running'); }

  async ngOnInit() { await this.load(); }
  ngOnDestroy() { this.stop(); }

  async load() {
    try {
      this.info = await firstValueFrom(this.http.get<any>('/api/platform/upgrade'));
      this.loadError = '';
      const name = this.info?.active?.kind === 'upgrade' ? this.info.active.name : this.info?.runs?.[0]?.name;
      if (name && (!this.current || this.current.name !== name)) this.follow(name);
    } catch {
      this.loadError = 'Upgrade information is unavailable right now.';
    }
  }

  advice(): string[] {
    const to = this.info?.latest?.tag || (this.current?.summary.split(' to ')[1] ?? '');
    return upgradeFailureAdvice(this.current?.log, to);
  }

  historyWord(s: string): string {
    return s === 'succeeded' ? 'Done' : s === 'rolled-back' ? 'Rolled back' : s === 'started' ? 'Started' : 'Failed';
  }

  async start() {
    const to = this.info.latest.tag;
    const confirm = this.confirm.trim();
    this.busy = true;
    try {
      const res: any = await this.stepUp.run(() => firstValueFrom(this.http.post('/api/platform/upgrade', { to, confirm })), `Upgrade to ${to}`);
      this.confirm = '';
      if (res?.operation?.name) this.follow(res.operation.name);
    } catch (err: any) {
      if (err?.status === 403 && err.error?.code === 'host_operations_disabled') {
        // Turned off on the server since this page loaded: show the server command instead.
        this.toast.error(err.error.error || 'Portal actions on the server are off.');
        await this.load();
        return;
      }
      const cmd = err?.error?.serverCommand ? ` On the server: ${err.error.serverCommand}` : '';
      this.toast.error(`Upgrade did not start: ${errorText(err)}.${cmd}`);
    } finally {
      this.busy = false;
    }
  }

  private follow(name: string) {
    this.stop();
    this.failures = 0;
    const tick = async () => {
      try {
        const op = await firstValueFrom(this.http.get<HostOp>(`/api/platform/upgrade/operations/${encodeURIComponent(name)}`));
        this.failures = 0;
        this.current = op;
        if (op.state === 'succeeded' || op.state === 'failed') {
          this.stop();
          await this.load();
        }
      } catch {
        // The API restarts during an upgrade: keep asking for a while.
        if (++this.failures > 100) this.stop();
      }
    };
    void tick();
    this.timer = setInterval(tick, 4000);
  }

  private stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }
}
