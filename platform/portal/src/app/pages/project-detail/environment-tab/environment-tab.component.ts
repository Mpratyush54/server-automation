import { Component, Input, OnChanges, SimpleChanges, inject } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { firstValueFrom } from 'rxjs';
import { ApiService } from '../../../services/api.service';
import { StepUpService } from '../../../services/step-up.service';
import { ToastService, DialogService, errorText } from '../../../shared/feedback/feedback.service';

/** One merged row from GET /projects/:id/environment (#29). */
export interface EnvVarRow {
  key: string;
  type: 'plain' | 'secret';
  value: string | null;
  masked: boolean;
  environmentId: string | null;
  scope: 'global' | 'environment';
  version: number | null;
  updatedBy: string | null;
  updatedAt: string | null;
  secretId: string | null;
  conflict: boolean;
  legacyMasked?: boolean;
  /** UI only: value returned by the reveal endpoint. */
  revealed?: string | null;
}

export interface EnvCapabilities {
  canReadValues: boolean;
  canReveal: boolean;
  canWritePlain: boolean;
  canWriteSecret: boolean;
  canDeletePlain: boolean;
  canDeleteSecret: boolean;
  canImport: boolean;
  canExport: boolean;
  canViewHistory: boolean;
  canRollback: boolean;
}

export interface BulkLine { key: string; value: string; secret: boolean; valid: boolean }

const NO_CAPS: EnvCapabilities = {
  canReadValues: false, canReveal: false, canWritePlain: false, canWriteSecret: false, canDeletePlain: false,
  canDeleteSecret: false, canImport: false, canExport: false, canViewHistory: false, canRollback: false,
};
const KEY_RE = /^[A-Za-z_][A-Za-z0-9_.-]{0,199}$/;
const SECRETISH = /(SECRET|PASSWORD|PASSWD|TOKEN|PRIVATE|CREDENTIAL|API_?KEY|_KEY$|DSN|DATABASE_URL)/i;

/** Parse `.env` text: skips blanks/comments, strips `export ` and matching quotes; secret-looking keys default to secret. */
export function parseDotEnv(text: string): BulkLine[] {
  const out: BulkLine[] = [];
  for (const raw of (text || '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).replace(/^export\s+/, '').trim();
    let value = line.slice(eq + 1).trim();
    if (value.length >= 2 && ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))) {
      value = value.slice(1, -1);
    }
    out.push({ key, value, secret: SECRETISH.test(key), valid: KEY_RE.test(key) });
  }
  return out;
}

/** One finding from env-status `overrides` (lib/variable-overrides.ts on the API). */
export interface OverrideFinding {
  workload: { kind: string; name: string };
  container: string;
  via: 'env' | 'envFrom';
  from: 'value' | 'secret' | 'configMap' | 'field' | 'resource';
  ref?: string;
  refKey?: string;
  certain: boolean;
  valueInUse?: string;
  same: boolean | null;
}

export interface EnvOverride {
  key: string;
  cairnType: 'plain' | 'secret';
  overridden: boolean;
  findings: OverrideFinding[];
  summary: string;
  fix: string;
}

/** How a row shows an override: a badge, one line on what the container uses, and the fix. */
export interface OverrideView {
  state: 'overridden' | 'same';
  badge: string;
  title: string;
  summary: string;
  inUse: string | null;
  fix: string | null;
}

/**
 * Row state for one Cairn variable. `possible`-only findings (a Secret Cairn can't read) get no
 * badge: they are listed once above the table instead (see uncheckedSources).
 */
export function overrideView(o: EnvOverride | undefined): OverrideView | null {
  if (!o) return null;
  const certain = o.findings.filter((f) => f.certain);
  if (!certain.length) return null;
  if (!o.overridden) {
    return { state: 'same', badge: 'Also in container', title: 'The container sets this name too, with the same value', summary: o.summary, inUse: null, fix: null };
  }
  const f = certain.find((x) => x.same !== true) || certain[0];
  let inUse: string | null = null;
  if (f.valueInUse !== undefined) inUse = `The container uses: ${f.valueInUse === '' ? '(empty)' : f.valueInUse}`;
  else if (f.same === false) inUse = "The container's value is different from Cairn's.";
  else if (o.cairnType === 'secret' || f.from === 'secret') inUse = "Cairn can't compare the container's value with this one.";
  return { state: 'overridden', badge: 'Overridden', title: 'The container sets this name itself', summary: o.summary, inUse, fix: o.fix };
}

/** Secrets and ConfigMaps loaded with envFrom that Cairn could not read, once per workload. */
export function uncheckedSources(overrides: EnvOverride[]): string[] {
  const out = new Set<string>();
  for (const o of overrides) {
    for (const f of o.findings) {
      if (!f.certain && f.ref) out.add(`${f.from === 'secret' ? 'Secret' : 'ConfigMap'} ${f.ref} (${f.workload.kind} ${f.workload.name})`);
    }
  }
  return [...out].sort();
}

/** env-status `cairnEnv`: the cairn-env Secret (key names only) and the workloads that load it. */
export interface CairnEnvStatus {
  exists: boolean;
  checksum: string;
  updatedAt: string | null;
  keys: string[];
  skipped: string[];
  workloads: { kind: string; name: string; generated: boolean; restartNeeded: boolean }[];
}

/** What the Variables tab says about cairn-env for one environment. */
export interface CairnEnvView {
  skipped: string[];
  /** Your own workloads with pods older than the last change: Kubernetes reads envFrom at start. */
  restart: { label: string; command: string }[];
  /** Cairn-generated workloads still rolling to the new values. */
  rolling: string[];
  /** cairn-env exists but no workload loads it. */
  unused: boolean;
}

export function cairnEnvView(state: CairnEnvStatus | null | undefined, namespace: string): CairnEnvView | null {
  if (!state) return null;
  const kind = (k: string) => k.toLowerCase();
  return {
    skipped: state.skipped || [],
    restart: (state.workloads || []).filter((w) => w.restartNeeded && !w.generated)
      .map((w) => ({ label: `${w.kind} ${w.name}`, command: `kubectl rollout restart ${kind(w.kind)}/${w.name} -n ${namespace}` })),
    rolling: (state.workloads || []).filter((w) => w.restartNeeded && w.generated).map((w) => `${w.kind} ${w.name}`),
    unused: state.exists && !(state.workloads || []).length,
  };
}

@Component({
  selector: 'app-environment-tab',
  standalone: true,
  imports: [CommonModule, FormsModule],
  template: `
<div class="env-tab">
  @if (showForm) {
    <div class="card env-form" aria-label="Add or edit variable">
      <h2>{{ editing ? 'Edit' : 'Add' }} variable</h2>
      <div class="env-form-grid">
        <div class="form-group">
          <label for="envKey">Key</label>
          <input id="envKey" [(ngModel)]="form.key" [readonly]="!!editing" placeholder="API_URL" autocomplete="off">
          @if (form.key && !keyValid(form.key)) {
            <small class="env-error">Letters, digits, _ . - ; must start with a letter or _</small>
          }
        </div>
        <div class="form-group">
          <label for="envFormScope">Environment</label>
          <select id="envFormScope" [(ngModel)]="form.environmentId" [disabled]="!!editing">
            <option value="">Shared (all environments)</option>
            @for (env of environments; track env.id) {
              <option [value]="env.id">{{ env.name }}</option>
            }
          </select>
        </div>
      </div>
      <div class="form-group">
        <label for="envValue">Value</label>
        <textarea id="envValue" [(ngModel)]="form.value" rows="3"
          [placeholder]="editing ? 'Leave empty to keep the current value' : ''"></textarea>
      </div>
      <label class="env-toggle">
        <input type="checkbox" [(ngModel)]="form.secret" [disabled]="!caps.canWriteSecret || !caps.canWritePlain">
        <span>Secret (stored encrypted, hidden in the portal)</span>
      </label>
      @if (editing && editing.type === 'plain' && form.secret) {
        <p class="env-muted">The plain value will be moved into the encrypted store and removed from config storage.</p>
      }
      @if (editing && editing.type === 'secret' && !form.secret) {
        <p class="env-warn">This stores the value in plaintext. You will be asked to confirm with your authenticator.</p>
      }
      <div class="env-form-actions">
        <button class="btn btn-sm btn-primary" (click)="save()" [disabled]="!canSave() || busy">Save</button>
        <button class="btn btn-sm" (click)="closeForm()">Cancel</button>
      </div>
    </div>
  }

  @if (showBulk) {
    <div class="card env-form" aria-label="Bulk paste">
      <h2>Paste .env</h2>
      <div class="form-group">
        <label for="bulkScope">Environment</label>
        <select id="bulkScope" [(ngModel)]="bulkEnvId">
          <option value="">Shared (all environments)</option>
          @for (env of environments; track env.id) {
            <option [value]="env.id">{{ env.name }}</option>
          }
        </select>
      </div>
      <div class="form-group">
        <label for="bulkText">KEY=VALUE lines</label>
        <textarea id="bulkText" [(ngModel)]="bulkText" (ngModelChange)="parseBulk()" rows="6" class="env-mono"
          placeholder="API_URL=https://api.example.test&#10;DB_PASSWORD=..."></textarea>
      </div>
      @if (bulkLines.length) {
        <table class="env-table">
          <thead><tr><th>Key</th><th>Secret</th><th></th></tr></thead>
          <tbody>
            @for (l of bulkLines; track $index) {
              <tr>
                <td class="env-mono">{{ l.key }}</td>
                <td><input type="checkbox" [(ngModel)]="l.secret" [attr.aria-label]="'Secret ' + l.key" class="env-check"></td>
                <td>@if (!l.valid) { <span class="badge badge-failed">invalid key</span> }</td>
              </tr>
            }
          </tbody>
        </table>
      }
      <div class="env-form-actions">
        <button class="btn btn-sm btn-primary" (click)="importBulk()" [disabled]="!validBulkLines().length || busy">
          Import {{ validBulkLines().length }} variable(s)
        </button>
        <button class="btn btn-sm" (click)="showBulk = false">Cancel</button>
      </div>
    </div>
  }

  @if (exportText !== null) {
    <div class="card env-form">
      <h2>Exported secrets</h2>
      <textarea readonly [value]="exportText" rows="8" class="env-mono"></textarea>
      <div class="env-form-actions">
        <button class="btn btn-sm" (click)="copy(exportText)">Copy</button>
        <button class="btn btn-sm" (click)="exportText = null">Close</button>
      </div>
    </div>
  }

  <section class="card card-flush env-panel" aria-labelledby="env-title">
    <div class="card-header">
      <h2 id="env-title">Variables and secrets</h2>
      <div class="env-actions">
        @if (caps.canExport && selectedEnvId) {
          <button type="button" class="btn btn-sm btn-ghost" (click)="exportSecrets()">Export secrets</button>
        }
        @if (canWriteAny) {
          <button type="button" class="btn btn-sm" (click)="openBulk()">Paste .env</button>
          <button type="button" class="btn btn-sm" (click)="openForm()">Add variable</button>
        }
      </div>
    </div>
    <div class="env-bar">
      <div class="env-seg" role="group" aria-label="Environment">
        <button type="button" [class.on]="selectedEnv === '__all'" [attr.aria-pressed]="selectedEnv === '__all'" (click)="selectedEnv = '__all'; load()">All</button>
        <button type="button" [class.on]="selectedEnv === 'global'" [attr.aria-pressed]="selectedEnv === 'global'" (click)="selectedEnv = 'global'; load()" title="Variables shared by every environment">Shared</button>
        @for (env of environments; track env.id) {
          <button type="button" [class.on]="selectedEnv === env.id" [attr.aria-pressed]="selectedEnv === env.id" (click)="selectedEnv = env.id; load()" [title]="env.name + ' (includes shared)'">{{ env.name }}</button>
        }
      </div>
      <input type="search" class="env-search" [(ngModel)]="search" placeholder="Search keys" aria-label="Search keys" autocomplete="off">
    </div>
    @if (conflicts > 0) {
      <p class="env-note env-warn" role="alert">
        {{ conflicts / 2 }} {{ conflicts / 2 === 1 ? 'key is' : 'keys are' }} stored both as plain and as secret in the same place. Keep one of each pair.
      </p>
    }
    @if (!caps.canReadValues) {
      <p class="env-note env-muted">You can see keys and types only.</p>
    }
    @if (error) { <p class="env-note env-error">{{ error }}</p> }
    @if (overrideCount > 0) {
      <p class="env-note env-warn" role="status">
        {{ overrideCount }} {{ overrideCount === 1 ? 'variable is' : 'variables are' }} also set in the running container with another value. Code that reads them from the environment does not get Cairn's value.
        <a href="/docs/guides/secrets-management#which-value-your-app-gets" target="_blank" rel="noopener">Which value wins</a>
      </p>
    }
    @if (unchecked.length) {
      <p class="env-note env-muted">
        The app also loads {{ unchecked.join(', ') }} with envFrom. Cairn can't read it, so it can't tell which of these names it sets.
      </p>
    }
    @if (overrideError) { <p class="env-note env-muted">{{ overrideError }}</p> }
    @if (envView; as ev) {
      @if (ev.restart.length) {
        <div class="env-note env-warn" role="status">
          <p>Restart needed to apply the latest variables: {{ joinLabels(ev.restart) }}. Kubernetes reads them only when a container starts.</p>
          @for (r of ev.restart; track r.command) {
            <p class="env-cmd"><code class="env-mono">{{ r.command }}</code> <button type="button" class="btn btn-sm btn-ghost" (click)="copy(r.command)">Copy</button></p>
          }
        </div>
      }
      @if (ev.rolling.length) {
        <p class="env-note env-muted">{{ ev.rolling.join(', ') }} {{ ev.rolling.length === 1 ? 'is' : 'are' }} restarting with the latest variables.</p>
      }
      @if (ev.skipped.length) {
        <p class="env-note env-muted">
          Not in the container environment, because these are not valid environment variable names: <span class="env-mono">{{ ev.skipped.join(', ') }}</span>. Read them with <span class="env-mono">platform.config()</span>, or rename them.
        </p>
      }
      @if (ev.unused) {
        <p class="env-note env-muted">
          No workload here loads <span class="env-mono">cairn-env</span>. To read these variables from the environment, add it with envFrom.
          <a href="/docs/guides/secrets-management#load-variables-into-the-container-environment" target="_blank" rel="noopener">How</a>
        </p>
      }
    }
    <div class="env-scroll">
      <table class="env-table">
        <thead>
          <tr><th>Key</th><th>Type</th><th>Environment</th><th>Value</th><th>Changed</th><th><span class="sr-only">Actions</span></th></tr>
        </thead>
        <tbody>
          @for (row of filtered(); track rowId(row)) {
            @let ov = overrideFor(row.key);
            <tr [class.env-conflict-row]="row.conflict" [class.env-override-row]="ov?.state === 'overridden'">
              <td class="env-mono env-key">
                {{ row.key }}
                @if (row.conflict) { <span class="badge badge-failed" title="Stored as both plain and secret">conflict</span> }
                @if (ov) { <span class="badge" [class.badge-pending]="ov.state === 'overridden'" [title]="ov.title">{{ ov.badge }}</span> }
              </td>
              <td>
                <span class="badge" [class.env-badge-secret]="row.type === 'secret'">{{ row.type === 'secret' ? 'Secret' : 'Plain' }}</span>
                @if (row.legacyMasked) { <span class="badge badge-pending" title="Legacy masked config value stored in plaintext">legacy</span> }
              </td>
              <td><span class="env-muted">{{ envName(row.environmentId) }}</span></td>
              <td class="env-mono env-value">
                @if (row.type === 'secret') {
                  @if (row.revealed != null) { <span class="env-revealed">{{ row.revealed }}</span> } @else { <span aria-label="masked">••••••••</span> }
                } @else if (row.masked) {
                  <span class="env-muted" aria-label="hidden">hidden</span>
                } @else {
                  {{ row.value }}
                }
              </td>
              <td class="env-muted env-small">
                {{ row.updatedAt ? (row.updatedAt | date:'short') : '—' }}
                @if (row.updatedBy) { <br>{{ row.updatedBy }} }
                @if (row.version) { <br>v{{ row.version }} }
              </td>
              <td>
                <div class="env-row-actions">
                  @if (copyable(row)) {
                    <button class="btn btn-sm" (click)="copy(row.type === 'secret' ? row.revealed! : row.value!)">Copy</button>
                  }
                  @if (row.type === 'secret' && caps.canReveal) {
                    @if (row.revealed == null) {
                      <button class="btn btn-sm" (click)="reveal(row)">Reveal</button>
                    } @else {
                      <button class="btn btn-sm" (click)="row.revealed = null">Hide</button>
                    }
                  }
                  @if (canEdit(row)) {
                    <button class="btn btn-sm" (click)="openForm(row)">Edit</button>
                  }
                  @if (row.type === 'secret' && row.secretId && caps.canViewHistory) {
                    <button class="btn btn-sm" (click)="openHistory(row)">History</button>
                  }
                  @if (row.conflict) {
                    @if (row.type === 'secret' && caps.canDeletePlain) {
                      <button class="btn btn-sm" (click)="remove(row, 'plain')">Keep secret</button>
                    }
                    @if (row.type === 'plain' && caps.canDeleteSecret) {
                      <button class="btn btn-sm" (click)="remove(row, 'secret')">Keep plain</button>
                    }
                  } @else if (canDelete(row)) {
                    <button class="btn btn-sm btn-danger" (click)="remove(row, row.type)">Delete</button>
                  }
                </div>
              </td>
            </tr>
            @if (ov?.state === 'overridden') {
              <tr class="env-override-detail">
                <td colspan="6">
                  <p>{{ ov!.summary }}</p>
                  @if (ov!.inUse) { <p class="env-mono">{{ ov!.inUse }}</p> }
                  @if (ov!.fix) { <p class="env-override-fix">Fix: {{ ov!.fix }}</p> }
                </td>
              </tr>
            }
          }
          @if (!loading && filtered().length === 0) {
            <tr><td colspan="6" class="env-empty">
              @if (search) {
                No variables match "{{ search }}".
              } @else {
                <strong>No variables yet</strong>
                <span>Add the settings your app reads when it runs, such as <span class="env-mono">API_URL</span>. Mark passwords and keys as secret; they are stored encrypted.</span>
              }
            </td></tr>
          }
        </tbody>
      </table>
    </div>
  </section>

  @if (history) {
    <div class="env-drawer-backdrop" (click)="history = null"></div>
    <aside class="env-drawer" role="dialog" aria-label="Version history">
      <div class="env-drawer-head">
        <h2>History: <span class="env-mono">{{ history.row.key }}</span></h2>
        <button class="btn btn-sm btn-ghost" (click)="history = null" aria-label="Close history">Close</button>
      </div>
      <p class="env-muted">Current version v{{ history.currentVersion }} · {{ envName(history.row.environmentId) }}</p>
      <table class="env-table">
        <thead><tr><th>Version</th><th>Changed</th><th></th></tr></thead>
        <tbody>
          @for (v of history.versions; track v.version) {
            <tr>
              <td>v{{ v.version }}</td>
              <td class="env-small env-muted">{{ v.changedAt | date:'short' }}</td>
              <td>@if (caps.canRollback) { <button class="btn btn-sm" (click)="rollback(v.version)">Rollback</button> }</td>
            </tr>
          }
          @if (!history.versions.length) {
            <tr><td colspan="3" class="env-empty">No previous versions</td></tr>
          }
        </tbody>
      </table>
    </aside>
  }
</div>
`,
  styles: [`
    .env-panel .env-actions { display: flex; gap: 6px; flex-wrap: wrap; }
    .env-bar { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; padding: 12px 20px; border-bottom: 1px solid rgb(var(--line)); }
    .env-seg { display: inline-flex; flex-wrap: wrap; border: 1px solid rgb(var(--line)); border-radius: 6px; overflow: hidden; }
    .env-seg button { padding: 5px 12px; border: 0; background: transparent; color: rgb(var(--fg-2)); font: inherit; font-size: 0.8125rem; cursor: pointer; }
    .env-seg button + button { border-left: 1px solid rgb(var(--line)); }
    .env-seg button:hover { color: rgb(var(--fg)); }
    .env-seg button.on { background: rgb(var(--raised)); color: rgb(var(--fg)); }
    .env-seg button:focus-visible { outline: 2px solid rgb(var(--accent)); outline-offset: -2px; }
    .env-search { width: 220px; margin-left: auto; height: 32px; }
    .env-note { margin: 0; padding: 10px 20px; font-size: 0.8125rem; border-bottom: 1px solid rgb(var(--line)); }
    .env-empty strong { display: block; color: rgb(var(--fg)); font-weight: 500; margin-bottom: 4px; }
    .env-empty span { color: rgb(var(--fg-2)); }
    .sr-only { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0,0,0,0); white-space: nowrap; }
    @media (max-width: 640px) { .env-search { width: 100%; margin-left: 0; } }

.env-tab { display: flex; flex-direction: column; gap: 20px; }
.env-toolbar-row { display: flex; gap: 12px; flex-wrap: wrap; align-items: flex-end; }
.env-field { margin-bottom: 0; min-width: 200px; }
.env-grow { flex: 1; }
.env-actions, .env-row-actions, .env-form-actions { display: flex; gap: 6px; flex-wrap: wrap; }
.env-form-actions { margin-top: 12px; }
.env-form-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 12px; }
.env-toggle { display: inline-flex; align-items: center; gap: 8px; cursor: pointer; color: rgb(var(--fg)); font-size: 0.875rem; }
.env-toggle input, .env-check { width: auto; }
.env-mono { font-family: 'IBM Plex Mono', ui-monospace, monospace; }
.env-key { font-weight: 600; word-break: break-all; }
.env-value { max-width: 360px; word-break: break-all; }
.env-revealed { color: rgb(var(--fg)); font-weight: 600; }
.env-muted { color: rgb(var(--fg-3)); font-size: 0.8rem; margin: 8px 0 0; }
.env-small { font-size: 0.75rem; line-height: 1.3; }
.env-warn { color: rgb(var(--warn)); font-size: 0.8rem; margin: 10px 0 0; }
.env-error { color: rgb(var(--down)); font-size: 0.8rem; }
.env-empty { text-align: center; color: rgb(var(--fg-3)); }
.env-scroll { overflow-x: auto; }
.env-conflict-row td { background: rgb(var(--down) / 0.06); }
.env-override-row td { border-bottom: 0; }
.env-override-detail td { padding-top: 0; font-size: 0.8125rem; color: rgb(var(--fg-2)); }
.env-override-detail p { margin: 0 0 4px; }
.env-override-fix { color: rgb(var(--fg)); }
.env-note p { margin: 0 0 4px; }
.env-cmd { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.env-cmd code { word-break: break-all; }
.env-badge-secret { background: rgb(var(--accent) / 0.12); color: rgb(var(--accent-text)); border-color: rgb(var(--accent) / 0.35); }
.env-drawer-backdrop { position: fixed; inset: 0; background: rgb(var(--canvas) / 0.75); z-index: 998; }
.env-drawer { position: fixed; top: 0; right: 0; bottom: 0; width: min(440px, 100%); z-index: 999; overflow-y: auto;
  background: rgb(var(--surface)); border-left: 1px solid rgb(var(--line)); padding: 20px; color: rgb(var(--fg)); box-shadow: var(--shadow); }
.env-drawer-head { display: flex; justify-content: space-between; align-items: center; gap: 8px; }
.env-drawer-head h2 { margin: 0; border: 0; padding: 0; font-size: 1rem; }
`],
})
export class EnvironmentTabComponent implements OnChanges {
  private toast = inject(ToastService);
  private dialog = inject(DialogService);

  @Input({ required: true }) projectId!: string;
  @Input() environments: { id: string; name: string }[] = [];

  private api = inject(ApiService);
  private stepUp = inject(StepUpService);

  rows: EnvVarRow[] = [];
  caps: EnvCapabilities = { ...NO_CAPS };
  /** env-status overrides of the selected environment, by key; empty for All and Shared. */
  overrides: Record<string, EnvOverride> = {};
  overrideCount = 0;
  unchecked: string[] = [];
  overrideError = '';
  envView: CairnEnvView | null = null;
  conflicts = 0;
  selectedEnv = '__all';
  search = '';
  loading = false;
  busy = false;
  error = '';

  showForm = false;
  editing: EnvVarRow | null = null;
  form = { key: '', value: '', environmentId: '', secret: true };

  showBulk = false;
  bulkText = '';
  bulkEnvId = '';
  bulkLines: BulkLine[] = [];

  exportText: string | null = null;
  history: { row: EnvVarRow; currentVersion: number; versions: { version: number; changedAt: string }[] } | null = null;

  ngOnChanges(changes: SimpleChanges) {
    if (changes['projectId'] && this.projectId) this.load();
  }

  get canWriteAny(): boolean { return this.caps.canWritePlain || this.caps.canWriteSecret; }
  /** Specific environment id when one is selected (export, defaults for new rows). */
  get selectedEnvId(): string { return this.selectedEnv !== '__all' && this.selectedEnv !== 'global' ? this.selectedEnv : ''; }

  async load() {
    if (!this.projectId) return;
    this.loading = true;
    this.error = '';
    try {
      const envParam = this.selectedEnv === '__all' ? undefined : this.selectedEnv;
      const res: any = await firstValueFrom(this.api.getEnvironmentVars(this.projectId, envParam));
      this.rows = (res?.variables || []) as EnvVarRow[];
      this.caps = { ...NO_CAPS, ...(res?.capabilities || {}) };
      this.conflicts = res?.conflicts || 0;
      void this.loadOverrides();
    } catch (err: any) {
      this.rows = [];
      this.error = 'Failed to load variables: ' + (err?.error?.error || err?.message || 'unknown error');
    } finally {
      this.loading = false;
    }
  }

  /** What the running workloads of the selected environment set themselves (env-status). */
  async loadOverrides() {
    const envId = this.selectedEnvId;
    this.overrides = {};
    this.overrideCount = 0;
    this.unchecked = [];
    this.overrideError = '';
    this.envView = null;
    if (!envId) return;
    try {
      const res: any = await firstValueFrom(this.api.getEnvironmentVariableStatus(this.projectId, envId));
      if (this.selectedEnvId !== envId) return;
      const list: EnvOverride[] = Array.isArray(res?.overrides) ? res.overrides : [];
      this.overrides = Object.fromEntries(list.map((o) => [o.key, o]));
      this.overrideCount = list.filter((o) => overrideView(o)?.state === 'overridden').length;
      this.unchecked = uncheckedSources(list);
      this.envView = cairnEnvView(res?.cairnEnv, res?.namespace || '');
    } catch {
      if (this.selectedEnvId === envId) this.overrideError = "Couldn't check what the running app uses for these variables.";
    }
  }

  joinLabels(list: { label: string }[]): string { return list.map((r) => r.label).join(', '); }

  overrideFor(key: string): OverrideView | null {
    return overrideView(this.overrides[key]);
  }

  filtered(): EnvVarRow[] {
    const q = this.search.trim().toLowerCase();
    return q ? this.rows.filter((r) => r.key.toLowerCase().includes(q)) : this.rows;
  }

  rowId(r: EnvVarRow): string { return `${r.type}:${r.environmentId || ''}:${r.key}`; }

  envName(id: string | null): string {
    if (!id) return 'Global';
    const env = this.environments.find((e) => e.id === id || e.name === id);
    return env ? env.name.toUpperCase() : id;
  }

  keyValid(k: string): boolean { return KEY_RE.test(k); }

  copyable(row: EnvVarRow): boolean {
    return row.type === 'secret' ? row.revealed != null : !row.masked && row.value != null;
  }

  canEdit(row: EnvVarRow): boolean {
    return row.type === 'secret' ? this.caps.canWriteSecret : this.caps.canWritePlain;
  }

  canDelete(row: EnvVarRow): boolean {
    return row.type === 'secret' ? this.caps.canDeleteSecret : this.caps.canDeletePlain;
  }

  async copy(text: string | null) {
    if (text == null) return;
    try { await navigator.clipboard.writeText(text); } catch { /* clipboard unavailable */ }
  }

  async reveal(row: EnvVarRow) {
    try {
      // Existing endpoint: secrets.reveal permission, MFA step-up and the secrets.reveal audit entry.
      const res: any = await this.stepUp.run(
        () => firstValueFrom(this.api.revealSecret(this.projectId, { environmentId: row.environmentId, key: row.key })),
        `Reveal ${row.key}`,
      );
      row.revealed = res?.value ?? '';
    } catch (err: any) {
      this.toast.error(`${row.key} was not revealed: ` + errorText(err));
    }
  }

  openForm(row?: EnvVarRow) {
    this.showBulk = false;
    this.editing = row || null;
    this.form = row
      ? { key: row.key, value: row.type === 'plain' && !row.masked ? (row.value || '') : '', environmentId: row.environmentId || '', secret: row.type === 'secret' }
      : { key: '', value: '', environmentId: this.selectedEnvId, secret: this.caps.canWriteSecret };
    if (!this.caps.canWriteSecret) this.form.secret = false;
    if (!this.caps.canWritePlain) this.form.secret = true;
    this.showForm = true;
  }

  closeForm() { this.showForm = false; this.editing = null; }

  canSave(): boolean {
    if (!this.keyValid(this.form.key)) return false;
    if (this.form.value !== '') return true;
    // Empty value is only allowed for a pure type change of an existing row (server keeps the value).
    return !!this.editing && (this.editing.type === 'secret') !== this.form.secret;
  }

  async save() {
    if (!this.canSave()) return;
    this.busy = true;
    try {
      const body: { environmentId: string | null; value?: string; secret: boolean } = {
        environmentId: this.form.environmentId || null,
        secret: this.form.secret,
      };
      if (this.form.value !== '') body.value = this.form.value;
      // secret → plain answers 401 step_up_required: confirm with a code and retry once.
      await this.stepUp.run(() => firstValueFrom(this.api.setEnvironmentVar(this.projectId, this.form.key, body)),
        `Store ${this.form.key} as plain text`);
      this.toast.ok(`${this.form.key} saved`);
      this.closeForm();
      await this.load();
    } catch (err: any) {
      this.toast.error(`${this.form.key} was not saved: ` + errorText(err));
    } finally {
      this.busy = false;
    }
  }

  async remove(row: EnvVarRow, type: 'plain' | 'secret') {
    const what = row.conflict ? `the ${type} copy of "${row.key}"` : `"${row.key}"`;
    const ok = await this.dialog.confirm({
      title: `Delete ${what} from ${this.envName(row.environmentId)}?`,
      message: 'Apps get the change on their next deploy or restart. This cannot be undone.',
      confirmLabel: 'Delete variable',
      danger: true,
    });
    if (!ok) return;
    try {
      await firstValueFrom(this.api.deleteEnvironmentVar(this.projectId, row.key, type, row.environmentId));
      this.toast.ok(`${row.key} deleted`);
      await this.load();
    } catch (err: any) {
      this.toast.error(`${row.key} was not deleted: ` + errorText(err));
    }
  }

  openBulk() {
    this.showForm = false;
    this.bulkText = '';
    this.bulkLines = [];
    this.bulkEnvId = this.selectedEnvId;
    this.showBulk = true;
  }

  parseBulk() {
    const prev = new Map(this.bulkLines.map((l) => [l.key, l.secret]));
    this.bulkLines = parseDotEnv(this.bulkText).map((l) => ({ ...l, secret: prev.has(l.key) ? prev.get(l.key)! : l.secret }));
    if (!this.caps.canWriteSecret) this.bulkLines.forEach((l) => (l.secret = false));
    if (!this.caps.canWritePlain) this.bulkLines.forEach((l) => (l.secret = true));
  }

  validBulkLines(): BulkLine[] { return this.bulkLines.filter((l) => l.valid); }

  /**
   * New secrets go through POST /secrets/bulk in one call. Lines that change a key's type in this
   * scope (plain ↔ secret) and plain lines use PUT /environment/:key so the other copy is removed.
   */
  async importBulk() {
    const lines = this.validBulkLines();
    if (!lines.length) return;
    this.busy = true;
    const environmentId = this.bulkEnvId || null;
    try {
      const res: any = await firstValueFrom(this.api.getEnvironmentVars(this.projectId, environmentId || 'global'));
      const existing: EnvVarRow[] = (res?.variables || []).filter((r: EnvVarRow) => (r.environmentId || null) === environmentId);
      const plainKeys = new Set(existing.filter((r) => r.type === 'plain').map((r) => r.key));
      const viaBulk = lines.filter((l) => l.secret && !plainKeys.has(l.key));
      const viaPut = lines.filter((l) => !viaBulk.includes(l));
      if (viaBulk.length) {
        await firstValueFrom(this.api.bulkImportSecrets(this.projectId, {
          environmentId,
          secrets: viaBulk.map((l) => ({ key: l.key, value: l.value })),
        }));
      }
      for (const l of viaPut) {
        await this.stepUp.run(() => firstValueFrom(this.api.setEnvironmentVar(this.projectId, l.key, { environmentId, value: l.value, secret: l.secret })),
          `Store ${l.key} as plain text`);
      }
      this.showBulk = false;
      this.bulkText = '';
      this.bulkLines = [];
      this.toast.ok(`Imported ${lines.length} variable${lines.length === 1 ? '' : 's'}`);
      await this.load();
    } catch (err: any) {
      this.toast.error('Import did not finish: ' + errorText(err) + '. Check the list for what was saved.');
      await this.load();
    } finally {
      this.busy = false;
    }
  }

  async exportSecrets() {
    const envId = this.selectedEnvId;
    if (!envId) return;
    try {
      const res: any = await this.stepUp.run(() => firstValueFrom(this.api.exportSecrets(this.projectId, envId)), 'Export secrets');
      this.exportText = res?.secrets ?? '';
    } catch (err: any) {
      this.toast.error('Secrets were not exported: ' + errorText(err));
    }
  }

  async openHistory(row: EnvVarRow) {
    if (!row.secretId) return;
    try {
      const res: any = await firstValueFrom(this.api.getSecretVersions(this.projectId, row.secretId));
      this.history = { row, currentVersion: res?.currentVersion ?? row.version ?? 1, versions: res?.history || [] };
    } catch (err: any) {
      this.toast.error('Version history did not load: ' + errorText(err));
    }
  }

  async rollback(version: number) {
    const h = this.history;
    if (!h?.row.secretId) return;
    const ok = await this.dialog.confirm({
      title: `Roll back ${h.row.key} to version ${version}?`,
      message: 'The value from that version becomes current as a new version. Apps get it on their next deploy or restart.',
      confirmLabel: 'Roll back',
    });
    if (!ok) return;
    try {
      await firstValueFrom(this.api.rollbackSecret(this.projectId, h.row.secretId, version));
      this.history = null;
      this.toast.ok(`${h.row.key} rolled back to version ${version}`);
      await this.load();
    } catch (err: any) {
      this.toast.error('Rollback did not finish: ' + errorText(err));
    }
  }
}
