import { Component, Input, OnChanges } from '@angular/core';
import { CommonModule } from '@angular/common';
import { HttpClient } from '@angular/common/http';
import { firstValueFrom } from 'rxjs';

/**
 * Bug reports and crash reports sent by the browser SDKs (React ErrorBoundary,
 * Angular error handler, bug reporter widget). Shown under the project's errors.
 * Reads `GET /api/bug-reports?projectId=` (project-scoped).
 */
@Component({
  selector: 'app-bug-reports', standalone: true, imports: [CommonModule],
  template: `
<section class="card card-flush br-section" aria-labelledby="br-title" data-testid="bug-reports">
  <div class="card-header">
    <h2 id="br-title">Bug reports</h2>
    <div class="br-pager" *ngIf="total > pageSize">
      <button type="button" class="btn btn-sm" (click)="page(-1)" [disabled]="offset === 0 || busy">Previous</button>
      <button type="button" class="btn btn-sm" (click)="page(1)" [disabled]="offset + pageSize >= total || busy">Next</button>
    </div>
  </div>
  <p *ngIf="error" class="br-error" role="alert">{{error}}</p>
  <div class="table-scroll" *ngIf="!error">
    <table>
      <thead><tr><th>Report</th><th>Type</th><th>Environment</th><th>Sent</th></tr></thead>
      <tbody>
        <tr *ngFor="let r of reports">
          <td>
            <details>
              <summary class="br-desc">{{r.description}}</summary>
              <p class="br-meta" *ngIf="r.browserInfo?.url">Page: {{r.browserInfo.url}}</p>
              <p class="br-meta" *ngIf="r.browserInfo?.userAgent">Browser: {{r.browserInfo.userAgent}}</p>
              <pre *ngFor="let l of r.consoleLogs || []">{{logLine(l)}}</pre>
            </details>
          </td>
          <td>{{r.category || 'Bug'}}</td>
          <td>{{r.environment || '—'}}</td>
          <td class="br-nowrap">{{r.timestamp | date:'medium'}}</td>
        </tr>
        <tr *ngIf="busy" class="empty-row"><td colspan="4">Loading…</td></tr>
        <tr *ngIf="!busy && !reports.length" class="empty-row" data-testid="bug-reports-empty"><td colspan="4">No bug reports yet. Crashes and reports from the browser SDKs show here.</td></tr>
      </tbody>
    </table>
  </div>
</section>`,
  styles: [`
:host { display: block; }
.br-section { margin-bottom: 24px; }
.br-pager { display: flex; gap: 8px; }
.br-error { padding: 12px 20px; margin: 0; color: rgb(var(--down)); font-size: 0.875rem; }
.br-desc { cursor: pointer; font-weight: 500; overflow-wrap: anywhere; }
.br-meta { color: rgb(var(--fg-3)); font-size: 0.8125rem; margin: 6px 0 0; overflow-wrap: anywhere; }
.br-nowrap { white-space: nowrap; }
pre { white-space: pre-wrap; overflow-wrap: anywhere; font-family: var(--font-code); font-size: 0.8125rem;
  background: rgb(var(--raised)); border: 1px solid rgb(var(--line)); border-radius: 6px; padding: 8px 12px; margin: 6px 0 0; }
`],
})
export class BugReportsComponent implements OnChanges {
  @Input() projectId = '';
  readonly pageSize = 20;
  reports: any[] = []; total = 0; offset = 0; busy = false; error = '';
  constructor(private http: HttpClient) {}

  ngOnChanges() { this.offset = 0; void this.load(); }

  async load() {
    if (!this.projectId) { this.reports = []; this.total = 0; return; }
    this.busy = true; this.error = '';
    try {
      const res = await firstValueFrom(this.http.get<{ reports: any[]; total: number }>('/api/bug-reports', {
        params: { projectId: this.projectId, limit: this.pageSize, offset: this.offset },
      }));
      this.reports = res?.reports || []; this.total = res?.total || 0;
    } catch { this.error = 'Could not load bug reports.'; this.reports = []; }
    finally { this.busy = false; }
  }

  page(direction: number) { this.offset = Math.max(0, this.offset + direction * this.pageSize); void this.load(); }

  /** Console entries are strings (older reports) or `{ level, message, stack }`. */
  logLine(entry: any): string {
    if (entry == null) return '';
    if (typeof entry === 'string') return entry;
    const head = [entry.level ? String(entry.level).toUpperCase() : '', entry.message || ''].filter(Boolean).join(' ');
    return entry.stack ? `${head}\n${entry.stack}` : head;
  }
}
