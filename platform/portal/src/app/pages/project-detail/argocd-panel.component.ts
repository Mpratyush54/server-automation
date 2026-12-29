import { Component, EventEmitter, Input, Output, inject } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { firstValueFrom } from 'rxjs';
import { errorText } from '../../shared/feedback/feedback.service';
import { defaultArgoEnvironment } from './argo-status';

@Component({
  selector: 'app-argocd-panel', standalone: true,
  template: `
    <section class="card card-flush" aria-label="ArgoCD application">
      <div class="card-header">
        <h2>Deployed version</h2>
        <div class="argo-actions">
          <select class="argo-env" aria-label="ArgoCD environment" (change)="selectEnvironment($any($event.target).value)" [disabled]="!!busy">
            @for (env of project?.environments || []; track env.id) { <option [value]="env.name" [selected]="env.name === selectedEnvironment">{{ env.name }}</option> }
          </select>
          <button class="btn btn-sm" (click)="act('refresh')" [disabled]="!!busy || !view?.connected">{{ busy === 'refresh' ? 'Checking…' : 'Check again' }}</button>
          <button class="btn btn-sm" (click)="act('sync')" [disabled]="!!busy || !view?.connected || view?.operationState?.phase === 'Running' || view?.operationState?.phase === 'Terminating'">{{ busy === 'sync' ? 'Applying…' : 'Apply from Git' }}</button>
        </div>
      </div>
      <div class="argo-body">
        <p class="argo-note">The server keeps each environment matched to Git and fixes drift on its own. <a href="https://cairnpaas.dev/docs/guides/gitops-branches" target="_blank" rel="noopener">Learn more</a></p>
        <dl class="facts">
          <dt>Git</dt><dd><span class="status" [class.status-ok]="view?.syncStatus === 'Synced'" [class.status-warn]="view?.syncStatus === 'OutOfSync'">{{ syncLabel(view?.syncStatus) }}</span></dd>
          <dt>Health</dt><dd><span class="status" [class.status-ok]="view?.healthStatus === 'Healthy'" [class.status-warn]="view?.healthStatus === 'Progressing'" [class.status-down]="view?.healthStatus === 'Degraded' || view?.healthStatus === 'Missing'">{{ healthLabel(view?.healthStatus) }}</span></dd>
          <dt>Branch</dt><dd class="mono">{{ view?.branch || project?.gitRevision || project?.defaultBranch || 'HEAD' }}</dd>
          <dt>Commit</dt><dd class="mono">{{ view?.sync?.revision || view?.revision || 'Unknown' }}</dd>
          @if (view?.resources) {
            <dt>Parts running</dt><dd>{{ view.resources.synced }} of {{ view.resources.total }} match Git@if (view.resources.degraded) {, {{ view.resources.degraded }} unhealthy}</dd>
          }
        </dl>
        @if (view?.conditions?.length || view?.operationState?.message) {
          <div role="alert" class="argo-alert">
            @for (condition of view?.conditions || []; track $index) {
              <p><strong>{{ condition.type }}:</strong> <span class="verbatim">{{ condition.message }}</span></p>
            }
            @if (view?.operationState?.message) {
              <p><strong>{{ view.operationState.phase }}:</strong> <span class="verbatim">{{ view.operationState.message }}</span></p>
            }
          </div>
        }
        @if (view?.error) { <p role="alert" class="argo-alert">{{ view.error }}</p> }
        @if (!view && selectedEnvironment) { <p role="status" class="argo-note">Loading status…</p> }
        @if (error) { <p role="alert" class="argo-alert">{{ error }}</p> }
        @if (notice) { <p role="status" class="argo-note">{{ notice }}</p> }
      </div>
    </section>
  `,
  styles: [`
    :host { display: block; }
    .argo-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 0.5rem; }
    .argo-env { width: auto; min-width: 9rem; height: 2rem; padding-top: 0; padding-bottom: 0; }
    .argo-body { padding: 1rem 1.25rem; display: flex; flex-direction: column; gap: 0.75rem; }
    .argo-alert { margin: 0; border: 1px solid rgb(var(--down) / 0.4); background: rgb(var(--down) / 0.08); padding: 0.75rem 1rem; border-radius: 6px; color: rgb(var(--fg)); font-size: 0.8125rem; }
    .argo-alert p { margin: 0; }
    .argo-alert p + p { margin-top: 0.5rem; }
    .argo-note { margin: 0; font-size: 0.8125rem; color: rgb(var(--fg-2)); }
    .verbatim { white-space: pre-wrap; overflow-wrap: anywhere; }
  `],
})
export class ArgocdPanelComponent {
  @Input() project: any;
  /** Argo CD status per environment name (the page loads every environment). */
  @Input() statuses: Record<string, any> = {};
  @Output() reload = new EventEmitter<void>();
  private http = inject(HttpClient);
  /** Chosen in the select; empty until then, which means production or the first environment. */
  environment = '';
  get selectedEnvironment(): string { return this.environment || defaultArgoEnvironment(this.project?.environments); }
  get view(): any { return this.statuses?.[this.selectedEnvironment] ?? null; }
  selectEnvironment(environment: string) {
    this.environment = environment;
    this.error = this.notice = '';
  }
  busy: 'refresh' | 'sync' | null = null;
  /** Plain words for Argo CD's sync status. */
  syncLabel(s?: string): string {
    return s === 'Synced' ? 'In sync' : s === 'OutOfSync' ? 'Out of sync' : s || 'Unknown';
  }
  /** Plain words for Argo CD's health status. */
  healthLabel(s?: string): string {
    const map: Record<string, string> = { Healthy: 'Healthy', Progressing: 'Starting', Degraded: 'Unhealthy', Missing: 'Not running', Suspended: 'Paused' };
    return (s && map[s]) || s || 'Unknown';
  }
  error = '';
  notice = '';
  async act(action: 'refresh' | 'sync') {
    if (this.busy || !this.project?.id) return;
    this.busy = action;
    this.error = this.notice = '';
    try {
      await firstValueFrom(this.http.post(`/api/projects/${encodeURIComponent(this.project.id)}/argocd/${action}`, { env: this.selectedEnvironment }));
      this.notice = action === 'sync' ? 'Applying the latest commit. Progress shows here.' : 'Checking Git again.';
      this.reload.emit();
    } catch (err: any) {
      this.error = errorText(err, 'That did not work. Try again, or check the server status in Infrastructure.');
    } finally { this.busy = null; }
  }
}
