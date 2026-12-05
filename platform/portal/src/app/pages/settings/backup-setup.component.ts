import { Component, Input, OnDestroy, OnInit, inject } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { HttpClient } from '@angular/common/http';
import { firstValueFrom } from 'rxjs';
import { StepUpService } from '../../services/step-up.service';
import { DialogService, ToastService, errorText } from '../../shared/feedback/feedback.service';

export interface HostOp {
  name: string;
  kind: string;
  state: 'pending' | 'running' | 'succeeded' | 'failed';
  summary: string;
  requestedBy: string;
  createdAt: string | null;
  finishedAt: string | null;
  reason: string | null;
  log?: string;
  other?: boolean;
}

/** Short status word for a server task. */
export function opStateWord(s: HostOp['state']): string {
  return s === 'succeeded' ? 'Done' : s === 'failed' ? 'Failed' : s === 'running' ? 'Running' : 'Starting';
}

/** Where this server is in backup setup: destination, then key, then schedule. */
export function setupStep(setup: any): 'destination' | 'key' | 'schedule' | 'done' {
  if (!setup?.storage || setup.storage.mode !== 'external') return 'destination';
  if (!setup.settings?.recipient) return 'key';
  if (!setup.settings.scheduleAt) return 'schedule';
  return 'done';
}

/** True when the API says portal host operations are off (the default until enabled on the server). */
export function hostOpsOff(setup: any): boolean {
  return !!setup && setup.hostOperations?.enabled !== true;
}

/**
 * Backups from the portal (#6). Each change runs platformctl on the server (the same command as
 * over SSH) and shows its progress and log here. Admins only; changes ask for a second factor.
 */
@Component({
  selector: 'app-backup-setup',
  standalone: true,
  imports: [CommonModule, FormsModule],
  styleUrl: './settings.component.css',
  template: `
<section class="card card-flush st-section" aria-labelledby="st-bk">
  <div class="card-header">
    <h2 id="st-bk">Backups</h2>
    @if (setup) { <span class="status" [ngClass]="step === 'done' ? 'status-ok' : 'status-warn'">{{ step === 'done' ? 'On' : 'Not set up' }}</span> }
  </div>
  @if (loadError) { <p class="st-body st-msg st-err" role="alert">{{ loadError }}</p> }
  @if (!isAdmin) { <p class="st-body st-note">Only admins can change backups.</p> }
  @if (isAdmin && off) {
    <p class="st-body st-note" data-testid="host-ops-off">Portal actions on the server are off. Run the commands below on the server, or turn portal actions on there with <code>{{ setup.hostOperations?.enableCommand || 'sudo platformctl host-operations enable' }}</code>.</p>
  }

  <div class="st-rows">
    <!-- 1. Destination -->
    <div class="st-row">
      <div class="st-label">
        <label for="bk-bucket">Where backups go</label>
        <p>An S3-compatible bucket outside this server: AWS S3, Cloudflare R2, Backblaze B2 or MinIO.</p>
      </div>
      <div class="st-field">
        @if (setup?.storage?.mode === 'external' && !editDestination) {
          <span><span class="mono">{{ setup.storage.target.bucket }}{{ setup.storage.target.prefix ? '/' + setup.storage.target.prefix : '' }}</span> on {{ setup.storage.target.endpointHost }}</span>
          @if (canAct) { <button type="button" class="btn btn-sm st-fit" (click)="editDestination = true">Change</button> }
          @if (isAdmin && off) { <pre class="st-pre mono">{{ cmd('destination') }}</pre> }
        } @else if (isAdmin && off) {
          <pre class="st-pre mono">{{ cmd('destination') }}</pre>
          <span class="form-hint">platformctl asks for the access key and secret, and tests the bucket before saving.</span>
        } @else if (canAct) {
          <input id="bk-endpoint" [(ngModel)]="dest.endpoint" placeholder="Endpoint URL (empty for AWS S3)" autocomplete="off" aria-label="Endpoint URL">
          <input id="bk-bucket" [(ngModel)]="dest.bucket" placeholder="Bucket" autocomplete="off">
          <div class="st-field-inline">
            <input [(ngModel)]="dest.region" placeholder="Region (R2: auto)" autocomplete="off" aria-label="Region">
            <input [(ngModel)]="dest.prefix" placeholder="Folder (optional)" autocomplete="off" aria-label="Folder">
          </div>
          <input [(ngModel)]="dest.accessKey" placeholder="Access key ID" autocomplete="off" aria-label="Access key ID">
          <input type="password" [(ngModel)]="dest.secretKey" placeholder="Secret access key" autocomplete="new-password" aria-label="Secret access key">
          <span class="form-hint">Cairn writes a test file, reads it back and deletes it before saving. The keys are kept only in an encrypted Kubernetes Secret.</span>
          <div class="st-field-inline">
            <button type="button" class="btn btn-primary btn-sm st-fit" [disabled]="busy || !dest.bucket || !dest.accessKey || !dest.secretKey" (click)="saveDestination()">Save destination</button>
            @if (editDestination) { <button type="button" class="btn btn-ghost btn-sm st-fit" (click)="editDestination = false">Cancel</button> }
          </div>
        } @else {
          <span class="muted">Not set</span>
        }
      </div>
    </div>

    <!-- 2. Encryption key -->
    <div class="st-row">
      <div class="st-label">
        <label>Encryption key</label>
        <p>Archives are encrypted with a key only you keep. Cairn stores the public half.</p>
      </div>
      <div class="st-field">
        @if (identity) {
          <p class="st-msg st-err" role="alert"><strong>Save this key now.</strong> It is shown once and not stored. Without it, nobody can restore the archives.</p>
          <pre class="st-pre mono" data-testid="backup-identity">{{ identity }}</pre>
          <div class="st-field-inline">
            <button type="button" class="btn btn-sm st-fit" (click)="downloadIdentity()">Download key</button>
            <button type="button" class="btn btn-sm btn-ghost st-fit" (click)="copyIdentity()">Copy</button>
            <button type="button" class="btn btn-sm btn-primary st-fit" (click)="forgetIdentity()">I saved it</button>
          </div>
        } @else if (setup?.settings?.recipient) {
          <span class="mono st-wrap">{{ setup.settings.recipient }}</span>
          @if (canAct) { <button type="button" class="btn btn-sm btn-ghost st-fit" [disabled]="busy" (click)="createKey(true)">Replace key</button> }
          @if (isAdmin && off) { <span class="form-hint">To replace it, run:</span><pre class="st-pre mono">{{ cmd('replaceKey') }}</pre> }
        } @else if (isAdmin && off) {
          <pre class="st-pre mono">{{ cmd('key') }}</pre>
          <span class="form-hint">It prints the private key once. Save it off the server.</span>
        } @else if (canAct) {
          <button type="button" class="btn btn-primary btn-sm st-fit" [disabled]="busy || setup?.storage?.mode !== 'external'" (click)="createKey(false)">Create key</button>
          @if (setup?.storage?.mode !== 'external') { <span class="form-hint">Set where backups go first.</span> }
        } @else {
          <span class="muted">Not set</span>
        }
      </div>
    </div>

    <!-- 3. Schedule -->
    <div class="st-row">
      <div class="st-label">
        <label for="bk-time">Nightly backup</label>
        <p>Time in UTC, and how many backups to keep.</p>
      </div>
      <div class="st-field">
        @if (canAct && setup?.settings?.recipient) {
          <div class="st-field-inline">
            <input id="bk-time" type="time" [(ngModel)]="schedule.time" aria-label="Time (UTC)">
            <span class="muted">UTC</span>
          </div>
          <div class="st-field-inline">
            <label class="st-inline-num">Days <input type="number" min="1" max="3650" [(ngModel)]="schedule.daily"></label>
            <label class="st-inline-num">Weeks <input type="number" min="0" max="520" [(ngModel)]="schedule.weekly"></label>
            <label class="st-inline-num">Months <input type="number" min="0" max="520" [(ngModel)]="schedule.monthly"></label>
          </div>
          <div class="st-field-inline">
            <button type="button" class="btn btn-primary btn-sm st-fit" [disabled]="busy || !schedule.time" (click)="saveSchedule(true)">{{ setup.settings.scheduleAt ? 'Save schedule' : 'Turn on nightly backups' }}</button>
            @if (setup.settings.scheduleAt) { <button type="button" class="btn btn-ghost btn-sm st-fit" [disabled]="busy" (click)="saveSchedule(false)">Turn off</button> }
          </div>
        } @else {
          @if (setup?.settings?.scheduleAt) {
            <span>Every night at {{ setup.settings.scheduleAt }} UTC</span>
          } @else {
            <span class="muted">Off</span>
          }
          @if (isAdmin && off) {
            <pre class="st-pre mono">{{ cmd('schedule') }}</pre>
            @if (setup?.settings?.scheduleAt) { <pre class="st-pre mono">{{ cmd('scheduleOff') }}</pre> }
          }
        }
      </div>
    </div>

    <!-- 4. Run now / restore test -->
    @if (isAdmin && off && setup?.settings?.recipient) {
      <div class="st-row">
        <div class="st-label">
          <label>Run now</label>
          <p>Back up now, or test that the newest archive restores. Run these on the server.</p>
        </div>
        <div class="st-field">
          <pre class="st-pre mono">{{ cmd('run') }}</pre>
          <pre class="st-pre mono">{{ cmd('restoreTest') }}</pre>
        </div>
      </div>
    }
    @if (canAct && setup?.settings?.recipient) {
      <div class="st-row">
        <div class="st-label">
          <label for="bk-identity">Run now</label>
          <p>A restore test decrypts the newest archive and restores its databases into a scratch database. Live data is not touched.</p>
        </div>
        <div class="st-field">
          <button type="button" class="btn btn-sm st-fit" [disabled]="busy" (click)="runBackup()">Back up now</button>
          <textarea id="bk-identity" rows="2" class="mono" [(ngModel)]="restoreIdentity" placeholder="Paste the backup key (AGE-SECRET-KEY-...)" autocomplete="off" spellcheck="false"></textarea>
          <span class="form-hint">The key is passed to this one test and deleted when it starts. It is not saved.</span>
          <button type="button" class="btn btn-sm st-fit" [disabled]="busy || !restoreIdentity.trim()" (click)="runRestoreTest()">Run restore test</button>
        </div>
      </div>
    }
  </div>

  <!-- Current task -->
  @if (current) {
    <div class="st-body" aria-live="polite">
      <h3 class="st-subhead">{{ current.summary }}
        <span class="status" [ngClass]="current.state === 'succeeded' ? 'status-ok' : current.state === 'failed' ? 'status-down' : 'status-warn'">{{ stateWord(current.state) }}</span>
      </h3>
      @if (current.reason) { <p class="st-msg st-err">{{ current.reason }}</p> }
      @if (current.state === 'failed') {
        <p class="st-note">Nothing was changed if the check failed. Read the log, fix the cause and try again. To see the same output on the server, run <code>{{ cliHint(current) }}</code>.</p>
      }
      @if (current.log) { <pre class="st-pre st-log">{{ current.log }}</pre> }
    </div>
  }

  <!-- History -->
  @if (history.length) {
    <details class="st-details st-body">
      <summary>History</summary>
      <ul class="st-results">
        @for (h of history; track h.name) {
          <li>
            <span class="status" [ngClass]="h.state === 'succeeded' ? 'status-ok' : h.state === 'failed' ? 'status-down' : 'status-warn'">{{ stateWord(h.state) }}</span>
            <span>{{ h.summary }}</span>
            <span class="st-result-detail">{{ h.createdAt | date:'medium' }}{{ h.requestedBy ? ' · ' + h.requestedBy : '' }}</span>
            <button type="button" class="btn btn-ghost btn-sm" (click)="show(h.name)">Log</button>
          </li>
        }
      </ul>
    </details>
  }
</section>
`,
})
export class BackupSetupComponent implements OnInit, OnDestroy {
  @Input() isAdmin = false;

  setup: any = null;
  loadError = '';
  busy = false;
  editDestination = false;
  dest = { endpoint: '', bucket: '', region: '', prefix: '', accessKey: '', secretKey: '' };
  schedule = { time: '02:15', daily: 7, weekly: 4, monthly: 12 };
  /** The new private key: kept in memory only until "I saved it". */
  identity = '';
  restoreIdentity = '';
  current: HostOp | null = null;
  history: HostOp[] = [];
  readonly stateWord = opStateWord;

  private http = inject(HttpClient);
  private stepUp = inject(StepUpService);
  private toast = inject(ToastService);
  private dialog = inject(DialogService);
  private timer?: ReturnType<typeof setInterval>;

  get step() { return setupStep(this.setup); }
  /** Portal actions on the server are off: show the server commands instead of buttons. */
  get off() { return hostOpsOff(this.setup); }
  /** Admin, and portal host operations are on. */
  get canAct() { return this.isAdmin && !!this.setup && !this.off; }

  /** The server command for an action, from the API (fallback: the plain command). */
  cmd(key: string): string {
    return this.setup?.serverCommands?.[key] || 'sudo platformctl backup --help';
  }

  async ngOnInit() {
    await this.load();
  }

  ngOnDestroy() {
    this.stopPolling();
    this.identity = '';
    this.restoreIdentity = '';
  }

  async load() {
    try {
      this.setup = await firstValueFrom(this.http.get<any>('/api/settings/backups/setup'));
      this.loadError = '';
      this.history = this.setup?.history || [];
      const s = this.setup?.settings;
      if (s) {
        this.schedule = { time: s.scheduleAt || this.schedule.time, daily: s.retention?.daily || 7, weekly: s.retention?.weekly ?? 4, monthly: s.retention?.monthly ?? 12 };
      }
      const active: HostOp | null = this.setup?.active || null;
      if (active && !active.other && (!this.current || this.current.name !== active.name)) this.follow(active.name);
    } catch (err: any) {
      this.loadError = err?.status === 403 ? '' : 'Backup settings are unavailable right now.';
    }
  }

  private async start(reason: string, call: () => Promise<any>): Promise<any | null> {
    this.busy = true;
    try {
      const res = await this.stepUp.run(call, reason);
      if (res?.operation?.name) this.follow(res.operation.name);
      return res;
    } catch (err: any) {
      if (err?.status === 403 && err.error?.code === 'host_operations_disabled') {
        // Turned off on the server since this page loaded: show the commands instead.
        this.toast.error(err.error.error || 'Portal actions on the server are off.');
        await this.load();
        return null;
      }
      this.toast.error(err?.status === 409 ? (err.error?.error || 'Another server task is running. Wait for it to finish.') : `${reason} did not start: ${errorText(err)}`);
      return null;
    } finally {
      this.busy = false;
    }
  }

  async saveDestination() {
    const body = { ...this.dest };
    const res = await this.start('Change backup destination', () => firstValueFrom(this.http.put('/api/settings/backups/destination', body)));
    if (res) {
      this.dest = { endpoint: '', bucket: '', region: '', prefix: '', accessKey: '', secretKey: '' };
      this.editDestination = false;
    }
  }

  async createKey(replace: boolean) {
    if (replace) {
      const ok = await this.dialog.confirm({
        title: 'Replace the backup key?',
        message: 'New archives use the new key. Archives made before stay readable only with the old key, so keep it too.',
        confirmLabel: 'Replace key',
        danger: true,
      });
      if (!ok) return;
    }
    const retention = { daily: this.schedule.daily, weekly: this.schedule.weekly, monthly: this.schedule.monthly };
    const res = await this.start(replace ? 'Replace backup key' : 'Create backup key', () => firstValueFrom(this.http.post<any>('/api/settings/backups/key', { replace, retention })));
    if (res?.identity) this.identity = res.identity;
  }

  downloadIdentity() {
    const text = `# Cairn backup key. Keep it off the server.\n${this.identity}\n`;
    const url = URL.createObjectURL(new Blob([text], { type: 'text/plain' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = 'cairn-backup-key.txt';
    a.click();
    URL.revokeObjectURL(url);
  }

  async copyIdentity() {
    try { await navigator.clipboard.writeText(this.identity); this.toast.ok('Key copied'); } catch { this.toast.error('Copy failed. Select the key and copy it.'); }
  }

  async forgetIdentity() {
    const ok = await this.dialog.confirm({
      title: 'Did you save the key?',
      message: 'It will not be shown again.',
      confirmLabel: 'Yes, I saved it',
    });
    if (ok) this.identity = '';
  }

  async saveSchedule(enabled: boolean) {
    const s = this.schedule;
    const body = enabled ? { enabled, time: s.time, retention: { daily: Number(s.daily), weekly: Number(s.weekly), monthly: Number(s.monthly) } } : { enabled };
    await this.start(enabled ? 'Save backup schedule' : 'Turn off nightly backups', () => firstValueFrom(this.http.put('/api/settings/backups/schedule', body)));
  }

  async runBackup() {
    await this.start('Back up now', () => firstValueFrom(this.http.post('/api/settings/backups/run', {})));
  }

  async runRestoreTest() {
    const identity = this.restoreIdentity;
    const res = await this.start('Run restore test', () => firstValueFrom(this.http.post('/api/settings/backups/restore-test', { identity })));
    if (res) this.restoreIdentity = '';
  }

  async show(name: string) {
    this.follow(name);
  }

  cliHint(op: HostOp): string {
    switch (op.kind) {
      case 'backup': return 'sudo platformctl backup --all --verbose';
      case 'restore-test': return "cat identity.txt | ssh you@server 'sudo -n platformctl backup restore-test'";
      case 'backup-target': return 'sudo platformctl backup target set';
      case 'backup-key': return 'sudo platformctl backup init --recipient age1...';
      default: return 'sudo platformctl backup schedule';
    }
  }

  private follow(name: string) {
    this.stopPolling();
    const tick = async () => {
      try {
        const op = await firstValueFrom(this.http.get<HostOp>(`/api/settings/backups/operations/${encodeURIComponent(name)}`));
        this.current = op;
        if (op.state === 'succeeded' || op.state === 'failed') {
          this.stopPolling();
          await this.load();
        }
      } catch {
        this.stopPolling();
      }
    };
    void tick();
    this.timer = setInterval(tick, 3000);
  }

  private stopPolling() {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }
}
