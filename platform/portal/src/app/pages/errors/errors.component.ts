import { Component, EventEmitter, Input, OnInit, Output } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { HttpClient } from '@angular/common/http';
import { ActivatedRoute, RouterModule } from '@angular/router';
import { firstValueFrom } from 'rxjs';
import type { ErrorIssueDetailDto, ErrorIssueDto, ProjectListItemDto, ProjectMemberDto } from '../../contracts';

/**
 * Error issues (#41). Standalone at `/errors` (project picker) or embedded in the
 * project page's Monitoring section (`embedded`, fixed `projectId`, no page header).
 * `compact` lists only the latest open issues, for the monitoring overview.
 */
@Component({
  selector: 'app-errors', standalone: true, imports: [CommonModule, FormsModule, RouterModule],
  templateUrl: './errors.component.html',
  styleUrl: './errors.component.css',
})
export class ErrorsComponent implements OnInit {
  /** Project id; falls back to the `:id` route param when routed standalone. */
  @Input() projectId = '';
  /** Inside the project page: no page header and no project picker. */
  @Input() embedded = false;
  /** Short list of open issues only (monitoring overview). */
  @Input() compact = false;
  /** Issue to open on load (otherwise `?issue=`). */
  @Input() issueId = '';
  /** Compact only: an issue (or "All errors") was chosen. */
  @Output() openIssue = new EventEmitter<string | null>();
  project = ''; release = ''; environment = ''; status = ''; offset = 0;
  projects: ProjectListItemDto[] = []; issues: ErrorIssueDto[] = []; members: ProjectMemberDto[] = []; detail: ErrorIssueDetailDto | null = null; assignee = ''; error = ''; busy = false;
  constructor(private http: HttpClient, private route: ActivatedRoute) {}
  async ngOnInit() {
    this.project = this.projectId || this.route.snapshot.paramMap.get('id') || '';
    if (this.compact) this.status = 'open';
    try {
      if (!this.embedded) this.projects = await firstValueFrom(this.http.get<ProjectListItemDto[]>('/api/projects'));
      await this.load();
      const issue = this.compact ? null : this.issueId || this.route.snapshot.queryParamMap?.get('issue'); if (issue && this.project) await this.open(issue);
    } catch { this.error = 'Could not load projects.'; }
  }
  traceUrl(id: string) {
    return '/grafana/explore?left=' + encodeURIComponent(JSON.stringify({ datasource: 'Tempo', queries: [{ refId: 'A', queryType: 'traceId', query: id }], range: { from: 'now-24h', to: 'now' } }));
  }
  base() { return '/api/projects/' + encodeURIComponent(this.project); }
  async load() {
    if (!this.project) { this.issues = []; this.detail = null; return; }
    this.busy = true; this.error = ''; this.detail = null;
    try { this.issues = await firstValueFrom(this.http.get<ErrorIssueDto[]>(this.base() + '/errors', { params: { release: this.release, environment: this.environment, status: this.status, offset: this.offset } })); }
    catch { this.error = 'Could not load errors.'; } finally { this.busy = false; }
  }
  page(direction: number) { this.offset = Math.max(0, this.offset + direction * 50); void this.load(); }
  async open(id: string) {
    try {
      const detail = await firstValueFrom(this.http.get<ErrorIssueDetailDto>(this.base() + '/errors/' + id, { params: { release: this.release } }));
      this.detail = detail;
      this.assignee = detail.issue.assignee_id || '';
      this.members = await firstValueFrom(this.http.get<ProjectMemberDto[]>(this.base() + '/members'));
    } catch { this.error = 'Could not load issue or project members.'; }
  }
  async triage(status?: string) {
    try {
      if (!this.detail) return;
      const id = this.detail.issue.id;
      await firstValueFrom(this.http.patch(this.base() + '/errors/' + id, { status, assigneeId: this.assignee || null }));
      await this.load(); await this.open(id);
    } catch { this.error = 'Could not save triage. Project developer access is required.'; }
  }
}
