import { Component, Input, OnChanges, SimpleChanges, inject } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { catchError, forkJoin, map, of } from 'rxjs';
import { ApiService } from '../../services/api.service';
import { errorText } from '../../shared/feedback/feedback.service';

/**
 * Settings panel for the Secrets Cairn writes into every environment:
 *  - the project's registry pull credential (cairn-registry, plus optional extra names for
 *    manifests that set their own imagePullSecrets), entered once and written right away;
 *  - the environment-bound SDK token in cairn-sdk, which can be rotated here;
 *  - Secrets users made themselves before Cairn managed these (found from the workloads only):
 *    pull secrets can be adopted as extra names after a dry run, SDK secrets get the manifest
 *    lines to change; removing old Secrets is `platformctl secrets migrate --apply` on the server.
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
      <div class="card-header"><h2 id="set-registry-title">Private image registry (pull secret)</h2></div>
      <div class="panel-body">
        <p class="hint">
          Cairn writes this as the <span class="mono">cairn-registry</span> pull secret into every environment as soon as you save,
          and adds it to each namespace's default service account, so private images pull without extra setup. For GitHub
          Container Registry use a token with <span class="mono">read:packages</span>.
          <a href="https://cairnpaas.dev/docs/guides/environment-secrets" target="_blank" rel="noopener">Learn more</a>
        </p>
        @if (registry?.configured) {
          <p data-testid="registry-configured">
            Saved: <span class="mono">{{ registry.username }}</span> at <span class="mono">{{ registry.registryHost }}</span>
            @if (registry.extraSecretNames?.length) {
              <span class="secondary">· also as</span> <span class="mono">{{ registry.extraSecretNames.join(', ') }}</span>
            }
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
              <label for="registry-username">{{ isGhcr ? 'GitHub username' : 'Username' }}</label>
              <input id="registry-username" [(ngModel)]="form.username" autocomplete="off">
            </div>
            <div class="form-group grow">
              <label for="registry-token">{{ tokenLabel }}</label>
              <input id="registry-token" type="password" [(ngModel)]="form.token" autocomplete="new-password"
                [placeholder]="registry?.configured ? 'Leave empty to keep the saved token' : ''">
            </div>
          </div>
          <div class="inline-form">
            <div class="form-group grow">
              <label for="registry-extra-names">Also create as (optional)</label>
              <input id="registry-extra-names" [(ngModel)]="form.extraNames" placeholder="ghcr-pull" autocomplete="off"
                aria-describedby="registry-extra-names-hint">
              <p id="registry-extra-names-hint" class="hint">
                Only if your manifests set <span class="mono">imagePullSecrets</span> to a name of their own, such as
                <span class="mono">ghcr-pull</span>. Pods that name a pull secret do not use <span class="mono">cairn-registry</span>.
                Separate names with commas, up to 5.
              </p>
            </div>
            <div class="form-group">
              <button type="button" class="btn btn-primary" (click)="saveRegistry()" [disabled]="busy || !canSave">
                {{ busy === 'save' ? 'Saving…' : 'Save' }}
              </button>
            </div>
          </div>
          @if (registry?.configured) {
            <button type="button" class="btn btn-sm btn-danger" (click)="deleteRegistry()" [disabled]="busy">{{ busy === 'delete' ? 'Removing…' : 'Remove credential' }}</button>
          }
        }
        @if (message) { <p class="hint" role="status">{{ message }}</p> }
        @for (w of warnings; track w) { <p class="warn" role="status">{{ w }}</p> }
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

    <section id="secret-migration" class="card card-flush" aria-labelledby="set-migration-title">
      <div class="card-header"><h2 id="set-migration-title">Secrets you made yourself</h2></div>
      <div class="panel-body">
        <p class="hint">
          Before Cairn wrote <span class="mono">cairn-registry</span> and <span class="mono">cairn-sdk</span>, apps needed pull and SDK secrets of their own.
          Cairn looks at your workloads to find the ones it can replace. It never reads their values.
          <a href="https://cairnpaas.dev/docs/guides/migrate-to-managed-secrets" target="_blank" rel="noopener">Learn more</a>
        </p>
        <button type="button" class="btn btn-sm" (click)="checkMigration()" [disabled]="migrationBusy || !environments.length">
          {{ migrationBusy === 'check' ? 'Checking…' : 'Check environments' }}
        </button>
        @if (migrationChecked && !migrationFound) {
          <p class="hint" role="status" data-testid="migration-none">No workload uses a secret that Cairn manages for you now.</p>
        }
        @for (r of migration; track r.environmentId) {
          @if (r.error) {
            <p class="warn" role="status">{{ r.environment }}: {{ r.error }}</p>
          } @else if (r.items?.length || r.unverified?.length) {
            <div class="stack" [attr.data-testid]="'migration-' + r.environment">
              <h3>{{ r.environment }}</h3>
              @for (item of r.items; track item.kind + item.secret) {
                @if (item.kind === 'registry') {
                  <div>
                    <p>
                      <span class="mono">{{ item.secret }}</span> pulls images from <span class="mono">{{ item.hosts.join(', ') }}</span>
                      <span class="secondary">· used by {{ item.workloads.join(', ') }}</span>
                    </p>
                    @if (item.status === 'adopt') {
                      <p class="hint">Cairn can write it for you under the same name, so your manifests stay as they are.</p>
                      @if (canManage) {
                        @if (adoptPlan?.secret === item.secret) {
                          <p class="hint" role="status">{{ adoptPlan?.text }}</p>
                          <div class="inline-form">
                            <button type="button" class="btn btn-sm btn-primary" (click)="confirmAdopt()" [disabled]="migrationBusy">
                              {{ migrationBusy === 'adopt' ? 'Adopting…' : 'Confirm' }}
                            </button>
                            <button type="button" class="btn btn-sm" (click)="adoptPlan = null" [disabled]="migrationBusy">Cancel</button>
                          </div>
                        } @else {
                          <button type="button" class="btn btn-sm" (click)="planAdopt(item.secret)" [disabled]="migrationBusy">Let Cairn manage {{ item.secret }}</button>
                        }
                      }
                    } @else if (item.status === 'listed') {
                      <p class="hint">Cairn already writes this name. If your own copy is still in place, replace it on the server with
                        <span class="mono">platformctl secrets migrate --apply</span>.</p>
                    } @else {
                      <p class="hint">Save the registry credential above first; Cairn then writes this name for you.</p>
                    }
                  </div>
                } @else {
                  <div>
                    <p>
                      <span class="mono">{{ item.secret }}</span> holds <span class="mono">{{ item.keys.join(', ') }}</span>
                      <span class="secondary">· used by {{ item.workloads.join(', ') }}</span>
                    </p>
                    <p class="hint">Use <span class="mono">cairn-sdk</span> instead. Change these lines in your manifests and deploy:</p>
                    <ul class="hint">
                      @for (line of item.manifest; track line) { <li class="mono">{{ line }}</li> }
                    </ul>
                    <p class="hint">Once nothing uses <span class="mono">{{ item.secret }}</span>, remove it and revoke its token on the server with
                      <span class="mono">platformctl secrets migrate --apply</span>.</p>
                  </div>
                }
              }
              @if (r.unverified?.length) {
                <p class="hint">
                  Loaded whole, so Cairn cannot tell whether they hold an SDK token:
                  @for (u of r.unverified; track u.secret; let last = $last) { <span class="mono">{{ u.secret }}</span>{{ last ? '.' : ', ' }} }
                  Check them on the server with <span class="mono">{{ r.command }}</span>.
                </p>
              }
            </div>
          }
        }
        @if (migrationMessage) { <p class="hint" role="status">{{ migrationMessage }}</p> }
        @if (migrationError) { <p class="error" role="alert">{{ migrationError }}</p> }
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
  form = { registryHost: 'ghcr.io', username: '', token: '', extraNames: '' };
  busy: '' | 'save' | 'delete' | `rotate:${string}` = '';
  message = '';
  warnings: string[] = [];
  error = '';
  rotateMessage = '';
  rotateError = '';
  /** Hand-made Secrets per environment (GET .../secret-migration), after "Check environments". */
  migration: any[] = [];
  migrationChecked = false;
  migrationBusy: '' | 'check' | 'adopt' = '';
  /** The adoption waiting for confirmation, with the dry run's description. */
  adoptPlan: { secret: string; text: string } | null = null;
  migrationMessage = '';
  migrationError = '';

  get migrationFound(): boolean {
    return this.migration.some((r) => r.error || r.items?.length || r.unverified?.length);
  }

  /** GitHub Container Registry (the default host). */
  get isGhcr(): boolean {
    const host = (this.form.registryHost || '').trim().toLowerCase();
    return !host || host === 'ghcr.io';
  }

  get tokenLabel(): string {
    return this.isGhcr ? 'GitHub token (read:packages)' : 'Registry token (read access)';
  }

  /** A token is needed for the first save; afterwards an empty token keeps the stored one. */
  get canSave(): boolean {
    return !!this.form.username.trim() && (!!this.form.token.trim() || !!this.registry?.configured);
  }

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
          this.form.extraNames = (r?.extraSecretNames || []).join(', ');
        },
        error: () => { this.registryLoaded = true; },
      });
    } catch {
      this.registryLoaded = true;
    }
  }

  private fail(err: any): void {
    this.busy = '';
    this.error = errorText(err, 'Something went wrong. Try again.');
  }

  saveRegistry(): void {
    this.busy = 'save';
    this.message = '';
    this.warnings = [];
    this.error = '';
    const body = {
      registryHost: this.form.registryHost.trim() || 'ghcr.io',
      username: this.form.username.trim(),
      token: this.form.token.trim(),
      extraSecretNames: this.form.extraNames.trim(),
    };
    this.api.saveRegistryCredential(this.project.id, body).subscribe({
      next: (r: any) => {
        this.busy = '';
        this.registry = r;
        this.form.token = '';
        this.form.extraNames = (r?.extraSecretNames || []).join(', ');
        this.message = registrySaveMessage(r?.environments);
        this.warnings = Array.isArray(r?.warnings) ? r.warnings : [];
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
        this.form.extraNames = '';
        this.warnings = [];
        this.message = 'Removed from the project and its environments.';
      },
      error: (e: any) => this.fail(e),
    });
  }

  /** Ask every environment which hand-made Secrets its workloads use (read-only). */
  checkMigration(): void {
    this.migrationBusy = 'check';
    this.migrationMessage = '';
    this.migrationError = '';
    this.adoptPlan = null;
    const calls = this.environments.map((env) => this.api.getSecretMigration(this.project.id, env.id).pipe(
      map((r: any) => ({ ...r, environmentId: env.id, environment: env.name })),
      catchError((e: any) => of({ environmentId: env.id, environment: env.name, error: e?.error?.error || 'Could not check this environment.' })),
    ));
    forkJoin(calls).subscribe({
      next: (results) => { this.migration = results; this.migrationChecked = true; this.migrationBusy = ''; },
      error: () => { this.migrationBusy = ''; this.migrationError = 'Could not check the environments. Try again.'; },
    });
  }

  /** Dry run first: show what adopting the name changes before anything is written. */
  planAdopt(secret: string): void {
    this.migrationBusy = 'adopt';
    this.migrationMessage = '';
    this.migrationError = '';
    this.api.adoptRegistryAliases(this.project.id, [secret], true).subscribe({
      next: (r: any) => {
        this.migrationBusy = '';
        const names = (r?.extraSecretNames || []).join(', ');
        this.adoptPlan = {
          secret,
          text: `Cairn adds ${secret} to "Also create as" (${names}) and writes it in every environment from the saved credential. Where your own ${secret} still exists, Cairn leaves it until you replace it on the server.`,
        };
      },
      error: (e: any) => { this.migrationBusy = ''; this.migrationError = e?.error?.error || 'Could not prepare the change. Try again.'; },
    });
  }

  confirmAdopt(): void {
    const plan = this.adoptPlan;
    if (!plan) return;
    this.migrationBusy = 'adopt';
    this.api.adoptRegistryAliases(this.project.id, [plan.secret], false).subscribe({
      next: (r: any) => {
        this.migrationBusy = '';
        this.adoptPlan = null;
        this.registry = { ...(this.registry || {}), extraSecretNames: r?.extraSecretNames || [] };
        this.form.extraNames = (r?.extraSecretNames || []).join(', ');
        this.migrationMessage = r?.next || `Cairn now writes ${plan.secret} in every environment.`;
        for (const res of this.migration) {
          for (const item of res.items || []) if (item.kind === 'registry' && item.secret === plan.secret) item.status = 'listed';
        }
      },
      error: (e: any) => { this.migrationBusy = ''; this.migrationError = e?.error?.error || 'Could not adopt the name. Try again.'; },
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
        this.rotateError = errorText(e, 'Could not rotate the token. Try again.');
      },
    });
  }
}

/** "Saved and written to development, staging and production." with the environments that were not. */
export function registrySaveMessage(environments: Record<string, string> | null | undefined): string {
  const entries = Object.entries(environments || {});
  const ok = entries.filter(([, v]) => v === 'created' || v === 'updated' || v === 'unchanged').map(([k]) => k);
  const pending = entries.filter(([, v]) => v === 'not-deployed' || v === 'skipped').map(([k]) => k);
  const failed = entries.filter(([, v]) => v === 'error').map(([k]) => k);
  const list = (names: string[]) => (names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}` : names[0]);
  const parts: string[] = [];
  parts.push(ok.length ? `Saved and written to ${list(ok)}.` : 'Saved.');
  if (pending.length) parts.push(`${list(pending)}: written as soon as the environment's namespace is ready (within 30 minutes, or on its next deploy).`);
  if (failed.length) parts.push(`${list(failed)}: could not be written; check the API logs, then save again.`);
  return parts.join(' ');
}
