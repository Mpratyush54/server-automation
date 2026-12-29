import { Component, OnInit } from '@angular/core';
import { CommonModule } from '@angular/common';
import { firstValueFrom } from 'rxjs';
import { ApiService } from '../../services/api.service';
import { HttpClient } from '@angular/common/http';
import { auditActionText, auditDetails } from './audit-details';
import { errorText } from '../../shared/feedback/feedback.service';
import type { AuditLogDto } from '../../contracts';

/** Rows per page; the API allows up to 200. */
export const AUDIT_PAGE_SIZE = 100;

@Component({
  selector: 'app-audit-logs',
  standalone: true,
  imports: [CommonModule],
  templateUrl: './audit-logs.component.html',
  styleUrl: './audit-logs.component.css'
})
export class AuditLogsComponent implements OnInit {
  logs: any[] = [];
  users: any[] = [];
  /** Cursor for the next (older) page; null when there is nothing more. */
  nextCursor: string | null = null;
  loading = false;
  loadError = '';

  constructor(private http: HttpClient, private api: ApiService) {}

  async ngOnInit() {
    await this.loadUsers();
    await this.loadAuditLogs();
  }

  async loadUsers() {
    try {
      this.users = await firstValueFrom(this.api.getUsers());
    } catch {
      this.users = [];
    }
  }

  /** First page. */
  async loadAuditLogs() {
    this.logs = [];
    this.nextCursor = null;
    await this.fetchPage(null);
  }

  /** Older entries after the ones shown. */
  async loadMore() {
    if (!this.nextCursor || this.loading) return;
    await this.fetchPage(this.nextCursor);
  }

  private async fetchPage(before: string | null) {
    this.loading = true;
    this.loadError = '';
    try {
      const params: Record<string, string> = { limit: String(AUDIT_PAGE_SIZE) };
      if (before) params['before'] = before;
      const res = await firstValueFrom(this.http.get<AuditLogDto[]>('/api/audit-logs', { params, observe: 'response' }));
      const raw = res.body || [];
      this.logs = [...this.logs, ...raw.map(log => this.toRow(log))];
      this.nextCursor = res.headers.get('X-Next-Cursor') || null;
    } catch (err: any) {
      this.loadError = errorText(err, 'The audit log could not be loaded.');
    } finally {
      this.loading = false;
    }
  }

  private toRow(log: AuditLogDto) {
    const u = this.users.find(usr => usr.id === log.userId);
    return {
      ...log,
      userName: u ? u.name : 'Unknown User',
      userEmail: u ? u.email : log.userId,
      ip: log.ipAddress || null,
      actionText: auditActionText(log.action),
      details: auditDetails(log.metadata, (id) => this.users.find((usr) => usr.id === id)?.name)
    };
  }
}
