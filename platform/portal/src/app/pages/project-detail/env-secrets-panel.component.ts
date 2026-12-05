import { Component, Input, OnChanges, SimpleChanges, inject } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { ApiService } from '../../services/api.service';

/**
 * Settings panel for the Secrets Cairn writes into every environment on deploy:
 *  - the project's registry pull credential (cairn-registry), entered once;
 *  - the environment-bound SDK token in cairn-sdk, which can be rotated here.
 * The stored registry token is never shown again after saving.
 */
@Component({
  selector: 'app-env-secrets-panel',
  standalone: true,
  imports: [CommonModule, FormsModule],
  styleUrls: ['./project-section-shared.css'],
  host: { class: 'stack' },
  template: `
    <section id="registry-credential" class="card card-flush" aria-labelledby="set-registry-title">
      <div class="card-header"><h2 id="set-registry-title">Private image registry</h2></div>
      <div class="panel-body">
        <p class="hint">
          Cairn writes this as the <span class="mono">cairn-registry</span> pull secret into every environment and adds it to the
          namespace's default service account, so private images pull without extra setup. For GitHub Container Registry use a
          token with <span class="mono">read:packages</span>.
          <a href="https://cairnpaas.dev/docs/guides/environment-secrets" target="_blank" rel="noopener">Learn more</a>
        </p>
        @if (registry?.configured) {
          <p data-testid="registry-configured">
            Saved: <span class="mono">{{ registry.username }}</span> at <span class="mono">{{ registry.registryHost }}</span>
            <span class="secondary">· updated {{ registry.updatedAt | date:'short' }}</span>
          </p>
        } @else if (registryLoaded) {
          <p class="secondary">No registry credential saved. Public images still pull.</p>
        }
        @if (canManage) {
          <div class="inline-form">
            <div class="form-group">
              <label for="registry-host">Registry</label>
              <input id="registry-host" [(ngModel)]="form.registryHost" placeholder="ghcr.io" autocomplete="off">
            </div>
            <div class="form-group">
              <label for="registry-username">Username</label>
              <input id="registry-username" [(ngModel)]="form.username" autocomplete="off">
            </div>
            <div class="form-group grow">
              <label for="registry-token">Token</label>
              <input id="registry-token" type="password" [(ngModel)]="form.token" autocomplete="new-password"
                [placeholder]="registry?.configured ? 'Enter a new token to replace the saved one' : ''">
            </div>
            <div class="form-group">
              <button type="button" class="btn btn-primary" (click)="saveRegistry()" [disabled]="busy || !form.username.trim() || !form.token.trim()">
                {{ busy === 'save' ? 'Saving…' : 'Save' }}
              </button>
            </div>
          </div>
          @if (registry?.configured) {
            <button type="button" class="btn btn-sm btn-danger" (click)="deleteRegistry()" [disabled]="busy">{{ busy === 'delete' ? 'Removing…' : 'Remove credential' }}</button>
          }
        }
        @if (message) { <p class="hint" role="status">{{ message }}</p> }
        @if (error) { <p class="error" role="alert">{{ error }}</p> }
      </div>
    </section>

    <section id="sdk-secret" class="card card-flush" aria-labelledby="set-sdk-secret-title">
      <div class="card-header"><h2 id="set-sdk-secret-title">SDK secret per environment</h2></div>
      <div class="panel-body">
        <p class="hint">
          Each deploy writes <span class="mono">cairn-sdk</span> with <span class="mono">PLATFORM_URL</span>, the project and environment names, and a token that only works
          for that environment. Load it with <span class="mono">envFrom: [{{ '{' }} secretRef: {{ '{' }} name: cairn-sdk {{ '}' }} {{ '}' }}]</span>.
          Rotating revokes the old token at once; restart or redeploy the environment afterwards.
        </p>
        @if (canManage) {
          <div class="inline-form">
            @for (env of environments; track env.id) {
              <button type="button" class="btn btn-sm" (click)="rotate(env)" [disabled]="busy">
                {{ busy === 'rotate:' + env.id ? 'Rotating…' : 'Rotate ' + env.name }}
              </button>
            }
          </div>
        }
        @if (rotateMessage) { <p class="hint" role="status">{{ rotateMessage }}</p> }
        @if (rotateError) { <p class="error" role="alert">{{ rotateError }}</p> }
      </div>
    </section>
  `,
})
export class EnvSecretsPanelComponent implements OnChanges {
  private api = inject(ApiService);

  @Input() project: any;
  /** DevOps / Tech Lead (or admin) with access to the project: same gate as SDK token creation. */
  @Input() canManage = false;

  registry: any = null;
  registryLoaded = false;
  form = { registryHost: 'ghcr.io', username: '', token: '' };
  busy: '' | 'save' | 'delete' | `rotate:${string}` = '';
  message = '';
  error = '';
  rotateMessage = '';
  rotateError = '';

  get environments(): any[] {
    return (this.project?.environments || []).filter((e: any) => e?.id && e.isActive !== false);
  }

  ngOnChanges(changes: SimpleChanges): void {
    if (changes['project'] && this.project?.id) this.load();
  }

  private load(): void {
    try {
      this.api.getRegistryCredential(this.project.id).subscribe({
        next: (r: any) => {
          this.registry = r;
          this.registryLoaded = true;
          if (r?.registryHost) this.form.registryHost = r.registryHost;
          if (r?.username) this.form.username = r.username;
        },
        error: () => { this.registryLoaded = true; },
      });
    } catch {
      this.registryLoaded = true;
    }
  }

  private fail(err: any): void {
    this.busy = '';
    this.error = err?.error?.error || 'Something went wrong. Try again.';
  }

  saveRegistry(): void {
    this.busy = 'save';
    this.message = '';
    this.error = '';
    const body = { registryHost: this.form.registryHost.trim() || 'ghcr.io', username: this.form.username.trim(), token: this.form.token.trim() };
    this.api.saveRegistryCredential(this.project.id, body).subscribe({
      next: (r: any) => {
        this.busy = '';
        this.registry = r;
        this.form.token = '';
        const written = Object.values(r?.environments || {}).filter((v) => v === 'created' || v === 'updated' || v === 'unchanged').length;
        this.message = written ? `Saved and written to ${written} environment${written === 1 ? '' : 's'}.` : 'Saved. It is written on the next deploy.';
      },
      error: (e: any) => this.fail(e),
    });
  }

  deleteRegistry(): void {
    this.busy = 'delete';
    this.message = '';
    this.error = '';
    this.api.deleteRegistryCredential(this.project.id).subscribe({
      next: () => {
        this.busy = '';
        this.registry = { configured: false };
        this.form.token = '';
        this.message = 'Removed from the project and its environments.';
      },
      error: (e: any) => this.fail(e),
    });
  }

  rotate(env: any): void {
    this.busy = `rotate:${env.id}`;
    this.rotateMessage = '';
    this.rotateError = '';
    this.api.rotateEnvironmentSdkSecret(this.project.id, env.id).subscribe({
      next: (r: any) => {
        this.busy = '';
        this.rotateMessage = r?.warning || `New SDK token for ${env.name}. Restart or redeploy it to load the token.`;
      },
      error: (e: any) => {
        this.busy = '';
        this.rotateError = e?.error?.error || 'Could not rotate the token. Try again.';
      },
    });
  }
}
