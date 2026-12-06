import { Component, Input, inject } from '@angular/core';
import { DatePipe } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { firstValueFrom } from 'rxjs';
import { ApiService } from '../../services/api.service';
import { errorText } from '../../shared/feedback/feedback.service';
import { DnsCheckReport, DnsCheckTableComponent, dnsStatusLabel } from '../../shared/dns-check-table.component';

export interface CertificateRow {
  host: string;
  state: 'ready' | 'pending' | 'failed' | 'none';
  reason?: string;
  message?: string;
  challenge?: { type?: string; state?: string; reason?: string };
  notAfter?: string;
  dns?: { status: string; expected: string[]; found: string[] } | null;
}

/** Plain-language text for a certificate row. */
export function certificateText(row: CertificateRow): string {
  if (row.state === 'ready') return 'Valid';
  if (row.state === 'none') return row.message || 'No certificate yet.';
  const dns = row.dns;
  if (dns && dns.status === 'wrong') return `DNS points to ${dns.found.join(', ')}, not to this server (${dns.expected.join(', ') || 'unknown'}). The certificate cannot be issued until it does.`;
  if (dns && dns.status === 'missing') return 'This address has no DNS record yet. The certificate cannot be issued until it points to this server.';
  return row.challenge?.reason || row.message || 'Waiting for the certificate authority.';
}

export function certificateClass(state: CertificateRow['state']): string {
  return state === 'ready' ? 'status status-ok' : state === 'failed' ? 'status status-down' : state === 'pending' ? 'status status-warn' : 'status';
}

const STATE_LABELS: Record<CertificateRow['state'], string> = { ready: 'Ready', pending: 'Pending', failed: 'Failed', none: 'None' };

/**
 * One environment's address: a custom domain (e.g. app.example.com for production), checked
 * against DNS before it is saved, and the TLS certificate status of each host.
 */
@Component({
  selector: 'app-environment-domain',
  standalone: true,
  imports: [FormsModule, DatePipe, DnsCheckTableComponent],
  styleUrls: ['./project-section-shared.css'],
  styles: [`
    .ed-certs { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 8px; }
    .ed-cert { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
    .ed-cert-head { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 12px; }
    .ed-cert-head .mono { overflow-wrap: anywhere; }
    .ed-section { display: flex; flex-direction: column; gap: 12px; }
    .ed-section + .ed-section { margin-top: 16px; }
  `],
  template: `
<details class="advanced" (toggle)="toggle($event)">
  <summary>Domain and certificate</summary>
  @if (open) {
    <div class="ed-section">
      <div class="inline-form">
        <div class="form-group grow">
          <label [attr.for]="'custom-domain-' + env.id">Custom domain</label>
          <input [id]="'custom-domain-' + env.id" [(ngModel)]="value" placeholder="app.example.com" autocomplete="off"
            [disabled]="!canEdit || busy" (ngModelChange)="pending = null; error = ''; message = ''">
          <span class="form-hint">Leave empty to use {{ defaultHost || 'the address under the project domain' }}.</span>
        </div>
        @if (canEdit) {
          <div class="form-group">
            <button type="button" class="btn" (click)="save(false)" [disabled]="busy || unchanged">{{ busy ? 'Checking…' : 'Save' }}</button>
          </div>
        }
      </div>
      @if (error) { <p class="error" role="alert">{{ error }}</p> }
      @if (message) { <p class="hint" role="status">{{ message }}</p> }
      @if (pending) {
        <div class="notice notice-warn" role="alert">
          {{ pendingText }}
        </div>
        <app-dns-check-table [report]="pending" />
        <div class="actions">
          <button type="button" class="btn btn-sm" (click)="save(false)" [disabled]="busy">Check again</button>
          <button type="button" class="btn btn-sm btn-ghost" (click)="save(true)" [disabled]="busy">Save anyway</button>
        </div>
      }
    </div>

    <div class="ed-section">
      <div class="actions">
        <strong class="text-sm">Certificates</strong>
        <button type="button" class="btn btn-ghost btn-sm" (click)="loadCertificates()" [disabled]="certLoading">{{ certLoading ? 'Loading…' : 'Refresh' }}</button>
      </div>
      @if (certError) { <p class="error" role="alert">{{ certError }}</p> }
      @if (certNote) { <p class="hint">{{ certNote }}</p> }
      <ul class="ed-certs">
        @for (c of certificates; track c.host) {
          <li class="ed-cert">
            <div class="ed-cert-head">
              <span class="mono">{{ c.host }}</span>
              <span [class]="certClass(c.state)">{{ stateLabel(c.state) }}</span>
              @if (c.state === 'ready' && c.notAfter) { <span class="muted text-sm">Renews before {{ c.notAfter | date:'mediumDate' }}</span> }
            </div>
            @if (c.state !== 'ready') { <span class="cell-sub">{{ certText(c) }}</span> }
          </li>
        }
      </ul>
    </div>
  }
</details>
  `,
})
export class EnvironmentDomainComponent {
  private api = inject(ApiService);

  @Input() projectId = '';
  /** The environment row; its domain and customDomain are updated in place after a save. */
  @Input() env: any;
  @Input() projectDomain: string | null = null;
  @Input() canEdit = false;

  open = false;
  value = '';
  busy = false;
  error = '';
  message = '';
  pending: DnsCheckReport | null = null;
  pendingText = '';
  certificates: CertificateRow[] = [];
  certLoading = false;
  certError = '';
  certNote = '';

  certText = certificateText;
  certClass = certificateClass;
  dnsLabel = dnsStatusLabel;

  get defaultHost(): string {
    const base = this.projectDomain || '';
    return this.env?.namespace && base ? `${this.env.namespace}.${base}` : '';
  }

  get unchanged(): boolean {
    return (this.value || '').trim().toLowerCase() === (this.env?.customDomain || '');
  }

  stateLabel(state: CertificateRow['state']): string { return STATE_LABELS[state] || state; }

  async toggle(event: Event) {
    this.open = (event.target as HTMLDetailsElement).open;
    if (this.open) {
      this.value = this.env?.customDomain || '';
      await this.loadCertificates();
    }
  }

  async save(confirmDns: boolean) {
    this.busy = true;
    this.error = '';
    this.message = '';
    try {
      const r = await firstValueFrom(this.api.setEnvironmentDomain(this.projectId, this.env.id, (this.value || '').trim() || null, confirmDns));
      this.pending = null;
      this.env.customDomain = r?.customDomain ?? null;
      this.env.domain = r?.domain || this.env.domain;
      this.value = this.env.customDomain || '';
      this.message = r?.ingress === 'updated'
        ? `Saved. The app now answers at ${this.env.domain}. A certificate is requested for it.`
        : r?.ingress === 'unchanged' ? 'No change.'
        : r?.ingress === 'error' ? `Saved. ${this.env.domain} is used on the next deploy (the route could not be updated now).`
        : `Saved. ${this.env.domain} is used on the next deploy.`;
      await this.loadCertificates();
    } catch (e: any) {
      const body = e?.error || {};
      if (body.code === 'dns_not_ready' && body.dns) {
        this.pending = body.dns;
        this.pendingText = errorText(e, 'DNS does not point to this server yet.');
      } else {
        this.error = errorText(e, 'The domain was not saved. Try again.');
      }
    } finally {
      this.busy = false;
    }
  }

  async loadCertificates() {
    this.certLoading = true;
    this.certError = '';
    try {
      const r = await firstValueFrom(this.api.getEnvironmentCertificates(this.projectId, this.env.id));
      this.certificates = r?.certificates || [];
      this.certNote = r?.dnsNote || (r?.readError ? 'Certificate status is not available on this server.' : '');
    } catch (e: any) {
      this.certError = errorText(e, 'Certificate status is unavailable. Try again.');
    } finally {
      this.certLoading = false;
    }
  }
}
