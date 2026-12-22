import { Component, Input, OnChanges, SimpleChanges, inject } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { ApiService } from '../../services/api.service';
import { deployFolderError } from './deploy-checks';
import { errorText } from '../../shared/feedback/feedback.service';

/**
 * Settings panel: the deploy folder of each environment, the path in the repository its Argo CD
 * Application reads manifests from (for example k8s-preview for development, k8s for production).
 * Saving points an existing Application at the folder; deploys and syncs never reset it.
 */
@Component({
  selector: 'app-deploy-folders-panel',
  standalone: true,
  imports: [CommonModule, FormsModule],
  styleUrls: ['./project-section-shared.css'],
  template: `
    <section id="deploy-folders" class="card card-flush" aria-labelledby="set-deploy-folders-title">
      <div class="card-header"><h2 id="set-deploy-folders-title">Deploy folder per environment</h2></div>
      <div class="panel-body">
        <p class="hint">
          The folder in your repository that holds each environment's Kubernetes files. Leave it empty to keep the folder
          the environment uses now. A folder entered in the deploy form is saved here too.
        </p>
        @for (env of environments; track env.id) {
          <div class="inline-form">
            <div class="form-group grow">
              <label [attr.for]="'deploy-folder-' + env.id">{{ env.name }}</label>
              <input [id]="'deploy-folder-' + env.id" [(ngModel)]="folders[env.id]" placeholder="k8s" autocomplete="off"
                [disabled]="!canManage || busy === env.id">
              @if (errors[env.id]) { <span class="error" role="alert">{{ errors[env.id] }}</span> }
              @if (messages[env.id]) { <span class="hint" role="status">{{ messages[env.id] }}</span> }
            </div>
            @if (canManage) {
              <div class="form-group">
                <button type="button" class="btn" (click)="save(env)" [disabled]="busy === env.id || (folders[env.id] || '') === (env.deployFolder || '')">
                  {{ busy === env.id ? 'Saving…' : 'Save' }}
                </button>
              </div>
            }
          </div>
        }
      </div>
    </section>
  `,
})
export class DeployFoldersPanelComponent implements OnChanges {
  private api = inject(ApiService);

  @Input() project: any;
  /** DevOps access to the project (same gate as the other environment settings). */
  @Input() canManage = false;

  folders: Record<string, string> = {};
  errors: Record<string, string> = {};
  messages: Record<string, string> = {};
  busy = '';

  get environments(): any[] {
    return (this.project?.environments || []).filter((e: any) => e?.id && e.isActive !== false && e.name !== 'preview');
  }

  ngOnChanges(changes: SimpleChanges): void {
    if (changes['project']) {
      this.folders = {};
      for (const env of this.environments) this.folders[env.id] = env.deployFolder || '';
    }
  }

  save(env: any): void {
    const value = (this.folders[env.id] || '').trim();
    this.errors[env.id] = '';
    this.messages[env.id] = '';
    const problem = deployFolderError(value);
    if (problem) { this.errors[env.id] = problem; return; }
    this.busy = env.id;
    this.api.setEnvironmentDeployFolder(this.project.id, env.id, value || null).subscribe({
      next: (r: any) => {
        this.busy = '';
        env.deployFolder = r?.deployFolder ?? null;
        this.folders[env.id] = env.deployFolder || '';
        this.messages[env.id] = !env.deployFolder ? 'Cleared. The environment keeps its current folder.'
          : r?.applied === 'updated' ? 'Saved. Argo CD now reads this folder.'
          : r?.applied === 'error' ? 'Saved. It is used on the next deploy (Argo CD could not be updated now).'
          : 'Saved. It is used on the next deploy.';
      },
      error: (e: any) => {
        this.busy = '';
        this.errors[env.id] = errorText(e, 'Could not save the deploy folder. Try again.');
      },
    });
  }
}
