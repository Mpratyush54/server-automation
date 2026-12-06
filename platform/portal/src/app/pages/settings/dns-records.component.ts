import { Component, OnInit, inject } from '@angular/core';
import { DatePipe } from '@angular/common';
import { firstValueFrom } from 'rxjs';
import { ApiService } from '../../services/api.service';
import { ToastService, errorText } from '../../shared/feedback/feedback.service';
import { dnsStatusClass } from '../../shared/dns-check-table.component';

export interface ChecklistRecord {
  id: string; label?: string; name: string; type: string; value: string; note?: string;
  status: 'ok' | 'missing' | 'wrong' | 'unknown' | 'manual' | 'unreachable' | 'error';
  found: string[]; expected: string[]; checkNote?: string;
}
export interface ChecklistSection { id: string; label: string; records: ChecklistRecord[]; error?: string }
export interface Checklist { checkedAt: string; dnsChecked: boolean; note?: string; targets: { ips: string[]; hostnames: string[] }; sections: ChecklistSection[] }

const LABELS: Record<ChecklistRecord['status'], string> = {
  ok: 'OK', missing: 'Missing', wrong: 'Wrong value', unknown: 'Not checked', manual: 'Check by hand', unreachable: 'Not checked', error: 'Failed',
};

export function recordStatusLabel(r: Pick<ChecklistRecord, 'status' | 'type'>): string {
  if (r.type === 'CHECK') return r.status === 'ok' ? 'Reachable' : r.status === 'error' ? 'Unreachable' : LABELS[r.status];
  return LABELS[r.status] || r.status;
}

/** Counts for the summary line. */
export function checklistSummary(list: Checklist | null): { ok: number; todo: number; manual: number } {
  const rows = (list?.sections || []).flatMap((s) => s.records);
  return {
    ok: rows.filter((r) => r.status === 'ok').length,
    todo: rows.filter((r) => ['missing', 'wrong', 'error'].includes(r.status)).length,
    manual: rows.filter((r) => r.status === 'manual').length,
  };
}

/**
 * Settings > DNS records ("Records to add"): every DNS record this install needs, checked live
 * through public DNS. Records are shown to copy into the DNS panel; nothing is changed at the
 * DNS provider.
 */
@Component({
  selector: 'app-dns-records',
  standalone: true,
  imports: [DatePipe],
  styleUrl: './settings.component.css',
  styles: [`
    .dr-scroll { overflow-x: auto; }
    .dr-table { width: 100%; font-size: 0.8125rem; }
    .dr-table th { text-align: left; font-weight: 500; color: rgb(var(--fg-2)); }
    .dr-table td, .dr-table th { padding: 8px; vertical-align: top; }
    .dr-table td.mono { overflow-wrap: anywhere; }
    .dr-sub { display: block; font-size: 0.75rem; color: rgb(var(--fg-3)); overflow-wrap: anywhere; }
    .dr-copy { margin-left: 6px; }
    .dr-group { margin: 0 0 8px; font-size: 0.875rem; font-weight: 600; color: rgb(var(--fg)); }
  `],
  template: `
    <section class="card card-flush st-section" aria-labelledby="dr-title">
      <div class="card-header">
        <h2 id="dr-title">Records to add</h2>
        <button type="button" class="btn btn-sm" (click)="recheck()" [disabled]="loading">{{ loading ? 'Checking…' : 'Check again' }}</button>
      </div>
      <div class="st-body">
        <p class="st-intro">Every DNS record Cairn needs. Add them at your DNS provider; each row turns green once public DNS returns the right value.</p>
        @if (error) { <p class="st-msg st-err" role="alert">{{ error }}</p> }
        @if (list) {
          <p class="st-note">
            Last checked {{ list.checkedAt | date:'medium' }}.
            @if (summary.todo) { {{ summary.todo }} to fix. } @else { Nothing to fix. }
            @if (summary.manual) { {{ summary.manual }} to check by hand. }
          </p>
          @if (list.note) { <p class="st-note st-warn-text" role="status">{{ list.note }}</p> }
          @if (targetText) { <p class="st-note">App and portal addresses point to <span class="mono">{{ targetText }}</span>.</p> }
        }
      </div>
      @for (section of list?.sections || []; track section.id) {
        <div class="st-body">
          <h3 class="dr-group">{{ section.label }}</h3>
          @if (section.error) { <p class="st-msg st-err">{{ section.error }}</p> }
          @if (section.records.length) {
            <div class="dr-scroll">
              <table class="dr-table">
                <thead><tr><th>Name</th><th>Type</th><th>Value</th><th>Status</th></tr></thead>
                <tbody>
                  @for (r of section.records; track r.id) {
                    <tr>
                      <td class="mono">
                        {{ r.name }}
                        @if (r.type !== 'CHECK') { <button type="button" class="btn btn-ghost btn-sm dr-copy" (click)="copy(r.name)" [attr.aria-label]="'Copy name ' + r.name">Copy</button> }
                        @if (r.label) { <span class="dr-sub">{{ r.label }}</span> }
                      </td>
                      <td>{{ r.type === 'CHECK' ? 'Check' : r.type }}</td>
                      <td class="mono">
                        {{ r.value }}
                        @if (r.type !== 'CHECK') { <button type="button" class="btn btn-ghost btn-sm dr-copy" (click)="copy(r.value)" [attr.aria-label]="'Copy value for ' + r.name">Copy</button> }
                        @if (r.note) { <span class="dr-sub">{{ r.note }}</span> }
                      </td>
                      <td>
                        <span [class]="statusClass(r.status === 'manual' ? 'unreachable' : r.status)">{{ statusLabel(r) }}</span>
                        @if (r.status === 'wrong' && r.found.length) { <span class="dr-sub">Now: {{ r.found.join(', ') }}</span> }
                        @if (r.checkNote) { <span class="dr-sub">{{ r.checkNote }}</span> }
                      </td>
                    </tr>
                  }
                </tbody>
              </table>
            </div>
          }
        </div>
      }
      <div class="st-body">
        <a class="st-learn" href="https://cairnpaas.dev/docs/guides/domains-and-dns" target="_blank" rel="noopener">Learn more</a>
      </div>
    </section>
  `,
})
export class DnsRecordsComponent implements OnInit {
  private api = inject(ApiService);
  private toast = inject(ToastService);

  list: Checklist | null = null;
  loading = false;
  error = '';
  statusClass = dnsStatusClass;
  statusLabel = recordStatusLabel;

  get summary() { return checklistSummary(this.list); }

  get targetText(): string {
    const t = this.list?.targets;
    return t ? [...(t.ips || []), ...(t.hostnames || [])].join(', ') : '';
  }

  async ngOnInit() {
    await this.load(false);
  }

  recheck() { return this.load(true); }

  async load(recheck: boolean) {
    this.loading = true;
    this.error = '';
    try {
      this.list = await firstValueFrom(recheck ? this.api.recheckDnsRecords() : this.api.getDnsRecords());
    } catch (e: any) {
      this.error = errorText(e, 'The records could not be checked. Try again.');
    } finally {
      this.loading = false;
    }
  }

  async copy(text: string) {
    try {
      await navigator.clipboard.writeText(text);
      this.toast.ok('Copied');
    } catch {
      this.toast.error('Could not copy. Select the text instead.');
    }
  }
}
