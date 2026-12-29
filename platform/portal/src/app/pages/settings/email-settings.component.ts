import { Component, OnInit, inject } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { firstValueFrom } from 'rxjs';
import { ApiService } from '../../services/api.service';
import { StepUpService } from '../../services/step-up.service';
import { ToastService, DialogService, errorText } from '../../shared/feedback/feedback.service';
import { describeApiError } from '../../shared/error-messages';
import type { EmailSettingsDto } from '../../contracts';

export interface EmailPreset {
  id: string;
  label: string;
  host: string;
  port: number;
  tlsMode: 'starttls' | 'tls' | 'none';
  usernameHint?: string;
  region?: boolean;
}

export interface EmailForm {
  preset: string;
  region: string;
  host: string;
  port: number | null;
  tlsMode: 'starttls' | 'tls' | 'none';
  username: string;
  password: string;
  fromEmail: string;
  fromName: string;
  replyTo: string;
}

export const AWS_REGIONS = [
  'us-east-1', 'us-east-2', 'us-west-1', 'us-west-2', 'ca-central-1', 'eu-west-1', 'eu-west-2', 'eu-west-3',
  'eu-central-1', 'eu-north-1', 'eu-south-1', 'ap-south-1', 'ap-northeast-1', 'ap-northeast-2', 'ap-northeast-3',
  'ap-southeast-1', 'ap-southeast-2', 'sa-east-1', 'me-south-1', 'af-south-1',
];

/** Region of an SES SMTP host (email-smtp.<region>.amazonaws.com), or null. */
export function sesRegion(host: string | null | undefined): string | null {
  const m = /^email-smtp\.([a-z0-9-]+)\.amazonaws\.com$/i.exec(String(host || ''));
  return m ? m[1].toLowerCase() : null;
}

/** Form values for saved settings: picks the matching preset. */
export function formFromConfig(cfg: any, presets: EmailPreset[]): EmailForm {
  const region = sesRegion(cfg?.host);
  const preset = region ? 'ses' : presets.find((p) => p.host === cfg?.host)?.id || 'custom';
  return {
    preset,
    region: region || 'us-east-1',
    host: cfg?.host || '',
    port: cfg?.port || 587,
    tlsMode: cfg?.tlsMode || 'starttls',
    username: cfg?.username || '',
    password: '',
    fromEmail: cfg?.fromEmail || '',
    fromName: cfg?.fromName || '',
    replyTo: cfg?.replyTo || '',
  };
}

/** Request body for PUT /settings/email. A blank password keeps the stored one. */
export function payloadFromForm(f: EmailForm): Record<string, unknown> {
  return {
    host: f.preset === 'ses' ? `email-smtp.${f.region}.amazonaws.com` : f.host.trim(),
    port: f.port,
    tlsMode: f.tlsMode,
    username: f.username.trim() || null,
    ...(f.password ? { password: f.password } : {}),
    fromEmail: f.fromEmail.trim(),
    fromName: f.fromName.trim() || null,
    replyTo: f.replyTo.trim() || null,
  };
}

@Component({
  selector: 'app-email-settings',
  standalone: true,
  imports: [CommonModule, FormsModule],
  styleUrl: './settings.component.css',
  template: `
<section class="card card-flush st-section" aria-labelledby="em-title" data-testid="email-settings">
  <div class="card-header">
    <h2 id="em-title">Email</h2>
    @if (view) {
      @if (!view.configured) { <span class="status status-down">Off</span> }
      @else if (view.status && !view.status.ok) { <span class="status status-down">Last send failed</span> }
      @else { <span class="status status-ok">On</span> }
    }
  </div>

  @if (loadError) {
    <p class="st-body st-msg st-err" role="alert">{{ loadError }}</p>
  } @else if (!view) {
    <p class="st-body hint">Loading…</p>
  } @else {
    <p class="st-body st-intro">Cairn sends invites, failed deploys and alerts by email.</p>

    @if (!view.editable) {
      <p class="st-body st-callout" data-testid="email-env">
        Set by environment variables ({{ view.envVars.join(', ') }}). Change them on the server, or set SMTP_CONFIG_MODE=seed to edit here.
      </p>
    }

    @if (view.status) {
      <p class="st-body" data-testid="email-status">
        Last send {{ view.status.lastSendAt | date:'medium' }}:
        @if (view.status.ok) { <span class="status status-ok">Sent</span> }
        @else { <span class="status status-down">Failed</span> <span class="secondary">{{ view.status.error }}</span> }
      </p>
    }

    <div class="st-rows">
      <div class="st-row">
        <div class="st-label">
          <label for="em-preset">Service</label>
          <p>Fills in the server for you.</p>
        </div>
        <div class="st-field st-field-inline">
          <select id="em-preset" [(ngModel)]="form.preset" (ngModelChange)="applyPreset($event)" [disabled]="!view.editable">
            <option value="custom">Other SMTP server</option>
            @for (p of view.presets; track p.id) { <option [value]="p.id">{{ p.label }}</option> }
          </select>
          @if (form.preset === 'ses') {
            <select id="em-region" [(ngModel)]="form.region" aria-label="AWS region" [disabled]="!view.editable">
              @for (r of regions; track r) { <option [value]="r">{{ r }}</option> }
            </select>
          }
        </div>
      </div>

      <div class="st-row">
        <div class="st-label">
          <label for="em-host">Server</label>
          <p>Host and port.</p>
        </div>
        <div class="st-field st-field-inline">
          <input id="em-host" [ngModel]="hostShown" (ngModelChange)="form.host = $event" [readonly]="form.preset === 'ses' || !view.editable" placeholder="smtp.example.com">
          <input id="em-port" class="st-port" type="number" [(ngModel)]="form.port" aria-label="Port" placeholder="587" [readonly]="!view.editable">
        </div>
      </div>

      <div class="st-row">
        <div class="st-label">
          <label for="em-tls">Encryption</label>
          <p>STARTTLS on 587 works for most services.</p>
        </div>
        <div class="st-field">
          <select id="em-tls" [(ngModel)]="form.tlsMode" [disabled]="!view.editable">
            <option value="starttls">STARTTLS (port 587)</option>
            <option value="tls">TLS (port 465)</option>
            <option value="none">None (local relay only)</option>
          </select>
        </div>
      </div>

      <div class="st-row">
        <div class="st-label">
          <label for="em-user">Sign-in</label>
          <p>Stored encrypted. Leave the password blank to keep it, unless you change the server, port or username.</p>
        </div>
        <div class="st-field">
          <input id="em-user" [(ngModel)]="form.username" [placeholder]="usernameHint" autocomplete="off" aria-label="Username" [readonly]="!view.editable">
          <input id="em-pass" type="password" [(ngModel)]="form.password" (ngModelChange)="passwordError = ''" autocomplete="new-password" aria-label="Password"
                 [placeholder]="view.config?.hasPassword ? 'Saved. Type to replace' : 'Password'" [readonly]="!view.editable"
                 [attr.aria-invalid]="passwordError ? 'true' : null" [attr.aria-describedby]="passwordError ? 'em-pass-err' : null">
          @if (passwordError) {
            <p id="em-pass-err" class="st-msg st-err" role="alert" data-testid="email-pass-error">{{ passwordError }}</p>
          }
        </div>
      </div>

      <div class="st-row">
        <div class="st-label">
          <label for="em-from">Sender</label>
          <p>What people see in the From line.</p>
        </div>
        <div class="st-field">
          <input id="em-from" type="email" [(ngModel)]="form.fromEmail" placeholder="noreply@yourdomain.com" [readonly]="!view.editable">
          <input id="em-fromname" [(ngModel)]="form.fromName" placeholder="Name, e.g. Cairn" aria-label="Sender name" [readonly]="!view.editable">
          <input id="em-replyto" type="email" [(ngModel)]="form.replyTo" placeholder="Reply-to (optional)" aria-label="Reply-to address" [readonly]="!view.editable">
        </div>
      </div>
    </div>

    <div class="st-footer">
      <a class="st-learn" href="https://cairnpaas.dev/docs/operations/email" target="_blank" rel="noopener">Learn more</a>
      @if (view.configured) {
        <button type="button" class="btn" (click)="sendTest()" [disabled]="testing" data-testid="email-test">{{ testing ? 'Sending…' : 'Send test email' }}</button>
      }
      @if (view.editable && view.source === 'database') {
        <button type="button" class="btn btn-ghost st-danger-text" (click)="remove()">Turn off</button>
      }
      @if (view.editable) {
        <button type="button" class="btn btn-primary" (click)="save()" [disabled]="saving" data-testid="email-save">{{ saving ? 'Saving…' : 'Save' }}</button>
      }
    </div>
  }
</section>

@if (view?.dnsRecords?.length) {
  <section class="card card-flush st-section" aria-labelledby="em-dns">
    <div class="card-header"><h2 id="em-dns">Records to add</h2></div>
    <p class="st-body st-intro">Add these at your DNS provider so mail isn't marked as spam.</p>
    <div class="table-scroll">
      <table data-testid="email-dns">
        <thead><tr><th>Type</th><th>Name</th><th>Value</th><th>Why</th></tr></thead>
        <tbody>
          @for (r of view?.dnsRecords || []; track $index) {
            <tr>
              <td>{{ r.type }}</td>
              <td class="mono">{{ r.name }}</td>
              <td class="mono">{{ r.value }}</td>
              <td>
                {{ r.purpose }} @if (r.optional) { <span class="secondary"> Optional.</span> }
                @if (r.note) { <div class="secondary">{{ r.note }}</div> }
              </td>
            </tr>
          }
        </tbody>
      </table>
    </div>
  </section>
}
`,
})
export class EmailSettingsComponent implements OnInit {
  private api = inject(ApiService);
  private stepUp = inject(StepUpService);
  private toast = inject(ToastService);
  private dialog = inject(DialogService);

  readonly regions = AWS_REGIONS;
  view: EmailSettingsDto | null = null;
  loadError = '';
  saving = false;
  testing = false;
  /** Shown under the password field when the API asks for it again (smtp_password_required). */
  passwordError = '';
  form: EmailForm = formFromConfig(null, []);

  async ngOnInit() {
    await this.load();
  }

  async load() {
    try {
      this.view = await firstValueFrom(this.api.getEmailSettings());
      this.form = formFromConfig(this.view.config, this.view.presets || []);
      this.loadError = '';
    } catch (err) {
      this.loadError = errorText(err, 'Could not load the email settings.');
    }
  }

  get hostShown(): string {
    return this.form.preset === 'ses' ? `email-smtp.${this.form.region}.amazonaws.com` : this.form.host;
  }

  get usernameHint(): string {
    const p = (this.view?.presets || []).find((x: EmailPreset) => x.id === this.form.preset);
    return p?.usernameHint || 'Username';
  }

  applyPreset(id: string) {
    const p = (this.view?.presets || []).find((x: EmailPreset) => x.id === id);
    if (!p) return;
    this.form.host = p.region ? `email-smtp.${this.form.region}.amazonaws.com` : p.host;
    this.form.port = p.port;
    this.form.tlsMode = p.tlsMode;
  }

  async save() {
    this.saving = true;
    this.passwordError = '';
    try {
      await this.stepUp.run(() => firstValueFrom(this.api.saveEmailSettings(payloadFromForm(this.form))), 'Change email settings');
      this.toast.ok('Email settings saved');
      await this.load();
    } catch (err) {
      const d = describeApiError(err);
      if (d.code === 'smtp_password_required') {
        this.passwordError = d.text;
        document.getElementById('em-pass')?.focus();
        return;
      }
      this.toast.error('Not saved: ' + errorText(err));
    } finally {
      this.saving = false;
    }
  }

  async sendTest() {
    this.testing = true;
    try {
      const r: any = await firstValueFrom(this.api.sendTestEmail());
      if (r.ok) this.toast.ok(`Test email sent to ${r.to}`);
      else this.toast.error('Test failed: ' + (r.error || 'unknown error'));
      await this.load();
    } catch (err) {
      this.toast.error('Test failed: ' + errorText(err));
    } finally {
      this.testing = false;
    }
  }

  async remove() {
    const ok = await this.dialog.confirm({
      title: 'Turn off email?',
      message: 'Cairn stops sending invites, deploy and alert emails. You can set it up again later.',
      confirmLabel: 'Turn off email',
      danger: true,
    });
    if (!ok) return;
    try {
      await this.stepUp.run(() => firstValueFrom(this.api.removeEmailSettings()), 'Turn off email');
      this.toast.ok('Email turned off');
      await this.load();
    } catch (err) {
      this.toast.error('Not changed: ' + errorText(err));
    }
  }
}
