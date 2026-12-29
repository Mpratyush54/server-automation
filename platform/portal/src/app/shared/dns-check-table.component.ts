import { Component, Input } from '@angular/core';
import { DatePipe } from '@angular/common';

/** A DNS pre-check report from the API (lib/dns-check.ts). */
export interface DnsCheckRow { host: string; label?: string; expected: string[]; found: string[]; status: 'ok' | 'missing' | 'wrong' | 'unknown' | 'unreachable' }
export interface DnsCheckReport { checked: boolean; skippedReason?: string; ok: boolean; checkedAt: string; expected: { ips: string[]; hostnames: string[] }; rows: DnsCheckRow[] }

const LABELS: Record<DnsCheckRow['status'], string> = {
  ok: 'OK', missing: 'Missing', wrong: 'Points elsewhere', unknown: 'Cannot compare', unreachable: 'Not checked',
};

/** The status class for a DNS row (status colours only for status). */
export function dnsStatusClass(status: string): string {
  if (status === 'ok') return 'status status-ok';
  if (status === 'missing' || status === 'wrong' || status === 'error') return 'status status-down';
  if (status === 'unknown') return 'status status-warn';
  return 'status';
}

export function dnsStatusLabel(status: DnsCheckRow['status']): string {
  return LABELS[status] || status;
}

/**
 * Table of a DNS pre-check: host → expected → found → status. Shown before a domain change is
 * saved, and in the environment's domain panel.
 */
@Component({
  selector: 'app-dns-check-table',
  standalone: true,
  imports: [DatePipe],
  styles: [`
    :host { display: block; }
    .dns-scroll { overflow-x: auto; }
    table { width: 100%; font-size: 0.8125rem; }
    th { text-align: left; font-weight: 500; color: rgb(var(--fg-2)); }
    td, th { padding: 6px 8px; vertical-align: top; }
    td.mono { overflow-wrap: anywhere; }
    .sub { display: block; font-size: 0.75rem; color: rgb(var(--fg-3)); }
    .note { font-size: 0.8125rem; color: rgb(var(--fg-2)); margin: 0; }
  `],
  template: `
    @if (report) {
      @if (!report.checked) {
        <p class="note" role="status">{{ report.skippedReason || 'DNS was not checked.' }}</p>
      } @else {
        <div class="dns-scroll">
          <table>
            <thead><tr><th>Address</th><th>Should point to</th><th>Points to now</th><th>Status</th></tr></thead>
            <tbody>
              @for (row of report.rows; track row.host) {
                <tr>
                  <td class="mono">{{ row.host }}@if (row.label) { <span class="sub">{{ row.label }}</span> }</td>
                  <td class="mono">{{ row.expected.join(', ') || 'Unknown' }}</td>
                  <td class="mono">{{ row.found.join(', ') || 'Nothing' }}</td>
                  <td><span [class]="statusClass(row.status)">{{ statusLabel(row.status) }}</span></td>
                </tr>
              }
            </tbody>
          </table>
        </div>
        <p class="note">Checked {{ report.checkedAt | date:'short' }} through public DNS.</p>
      }
    }
  `,
})
export class DnsCheckTableComponent {
  @Input() report: DnsCheckReport | null = null;
  statusClass = dnsStatusClass;
  statusLabel = dnsStatusLabel;
}
