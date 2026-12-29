import { StorageSettingsComponent } from './storage-settings.component';
import { UsageSettingsComponent } from './usage-settings.component';
import { LicenseSettingsComponent } from './license-settings.component';
import { BackupSetupComponent } from './backup-setup.component';
import { UpgradePanelComponent } from './upgrade-panel.component';
import { CapacitySettingsComponent } from './capacity-settings.component';
import { DnsRecordsComponent } from './dns-records.component';
import { EmailSettingsComponent } from './email-settings.component';
import { Component, OnInit, inject } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute } from '@angular/router';
import { firstValueFrom } from 'rxjs';
import { ApiService } from '../../services/api.service';
import { AuthService } from '../../services/auth.service';
import { UiGateName } from '../../role-gates';
import { StepUpService } from '../../services/step-up.service';
import { MfaService } from '../../services/mfa.service';
import { OperationProgressComponent } from '../../shared/operation-progress.component';
import { GitConnectComponent } from './git-connect.component';
import { ToastService, DialogService, errorText } from '../../shared/feedback/feedback.service';
import { backupStaleText, restoreTestAgeDays, RESTORE_TEST_STALE_DAYS } from '../dashboard/dashboard-model';

@Component({
  selector: 'app-settings',
  standalone: true,
  imports: [CommonModule, FormsModule, OperationProgressComponent, GitConnectComponent, StorageSettingsComponent, UsageSettingsComponent, LicenseSettingsComponent, BackupSetupComponent, UpgradePanelComponent, CapacitySettingsComponent, DnsRecordsComponent, EmailSettingsComponent],
  styleUrl: './settings.component.css',
  template: `
<div class="page-header">
  <div>
    <h1 class="page-title">Settings</h1>
    <p class="page-subtitle">How people sign in, how Cairn reaches your code, and where it sends email and stores files.</p>
  </div>
</div>

<nav class="subnav" aria-label="Settings sections">
  @if (can.signIn) {
    <button type="button" [class.active]="activeTab === 'login'" [attr.aria-current]="activeTab === 'login' ? 'page' : null" (click)="activeTab = 'login'">Sign-in</button>
  }
  <button type="button" [class.active]="activeTab === 'integrations'" [attr.aria-current]="activeTab === 'integrations' ? 'page' : null" (click)="activeTab = 'integrations'">Git linking</button>
  <button type="button" [class.active]="activeTab === 'capacity'" [attr.aria-current]="activeTab === 'capacity' ? 'page' : null" (click)="activeTab = 'capacity'">Capacity</button>
  @if (can.email) {
    <button type="button" [class.active]="activeTab === 'smtp'" [attr.aria-current]="activeTab === 'smtp' ? 'page' : null" (click)="activeTab = 'smtp'">Email</button>
  }
  @if (can.storage) {
      <button type="button" [class.active]="activeTab === 'storage'" [attr.aria-current]="activeTab === 'storage' ? 'page' : null" (click)="activeTab = 'storage'">Storage</button>
  }
  @if (can.usage) {
      <button type="button" [class.active]="activeTab === 'usage'" [attr.aria-current]="activeTab === 'usage' ? 'page' : null" (click)="activeTab = 'usage'">Usage and costs</button>
  }
  @if (can.rotate) {
      <button type="button" [class.active]="activeTab === 'rotate'" [attr.aria-current]="activeTab === 'rotate' ? 'page' : null" (click)="activeTab = 'rotate'">Rotate passwords</button>
  }
  @if (can.security) {
      <button type="button" [class.active]="activeTab === 'security'" [attr.aria-current]="activeTab === 'security' ? 'page' : null" (click)="activeTab = 'security'">Security</button>
  }
  @if (can.backups) {
      <button type="button" [class.active]="activeTab === 'backups'" [attr.aria-current]="activeTab === 'backups' ? 'page' : null" (click)="activeTab = 'backups'">Backups</button>
  }
  @if (can.dns) {
      <button type="button" [class.active]="activeTab === 'dns'" [attr.aria-current]="activeTab === 'dns' ? 'page' : null" (click)="activeTab = 'dns'">DNS records</button>
  }
  @if (can.license) {
      <button type="button" [class.active]="activeTab === 'license'" [attr.aria-current]="activeTab === 'license' ? 'page' : null" (click)="activeTab = 'license'">License</button>
  }
  @if (can.upgrade) {
      <button type="button" [class.active]="activeTab === 'upgrade'" [attr.aria-current]="activeTab === 'upgrade' ? 'page' : null" (click)="activeTab = 'upgrade'">Upgrade</button>
  }
</nav>

<!-- Sign-in -->
@if (activeTab === 'login' && can.signIn) {
  <app-git-connect [isAdmin]="can.manageGit"></app-git-connect>

  <details class="card card-flush st-disclosure">
    <summary>
      <span class="st-disclosure-title">Advanced: set up sign-in by hand</span>
      <span class="st-disclosure-hint">Only if one-click connect can't reach your Git provider.</span>
    </summary>
    <div class="st-rows">
      <h3 class="st-group">GitHub</h3>
      <div class="st-row">
        <div class="st-label">
          <label for="ghLogin">Sign in with GitHub</label>
          <p>Shows the button on the login page.</p>
        </div>
        <div class="st-field">
          <label class="st-check st-check-inline"><input type="checkbox" id="ghLogin" [(ngModel)]="loginForm.githubLoginEnabled"> Show the button</label>
          <span class="status" [class.status-ok]="providers.github?.enabled">{{ providers.github?.enabled ? 'Live' : 'Needs client ID and secret' }}</span>
        </div>
      </div>
      <div class="st-row">
        <div class="st-label">
          <label for="st-gh-client">Client ID and secret</label>
          <p>From the OAuth app you created on GitHub.</p>
        </div>
        <div class="st-field">
          <input id="st-gh-client" [(ngModel)]="loginForm.githubClientId" placeholder="Client ID, e.g. Ov23li…" autocomplete="off" aria-label="Client ID">
          <input id="st-gh-secret" type="password" [(ngModel)]="loginForm.githubClientSecret" [placeholder]="loginHints.githubClientSecret?.hint || 'Client secret'" autocomplete="off" aria-label="Client secret">
          <span class="form-hint">{{ loginHints.githubClientSecret?.set ? 'A secret is saved. Leave it empty to keep it.' : 'Both are needed to turn sign-in on.' }}</span>
          @if (loginHints.githubClientSecret?.set) {
            <button type="button" class="btn btn-sm st-remove" (click)="removeSecret('githubClientSecret', 'GitHub client secret')" [disabled]="savingIntegrations">Remove</button>
          }
        </div>
      </div>
      <div class="st-row">
        <div class="st-label">
          <label for="st-gh-callback">Callback URL</label>
          <p>Paste this into the OAuth app on GitHub.</p>
        </div>
        <div class="st-field">
          <input id="st-gh-callback" class="mono st-readonly" [value]="callbackUrls.github" [readonly]="true">
        </div>
      </div>

      <h3 class="st-group">GitLab</h3>
      <div class="st-row">
        <div class="st-label">
          <label for="glLogin">Sign in with GitLab</label>
          <p>Shows the button on the login page.</p>
        </div>
        <div class="st-field">
          <label class="st-check st-check-inline"><input type="checkbox" id="glLogin" [(ngModel)]="loginForm.gitlabLoginEnabled"> Show the button</label>
          <span class="status" [class.status-ok]="providers.gitlab?.enabled">{{ providers.gitlab?.enabled ? 'Live' : 'Needs application ID and secret' }}</span>
        </div>
      </div>
      <div class="st-row">
        <div class="st-label">
          <label for="st-gl-url">GitLab address</label>
          <p>Use gitlab.com or your own GitLab server.</p>
        </div>
        <div class="st-field">
          <input id="st-gl-url" [(ngModel)]="loginForm.gitlabUrl" placeholder="https://gitlab.com">
        </div>
      </div>
      <div class="st-row">
        <div class="st-label">
          <label for="st-gl-client">Application ID and secret</label>
          <p>From the application you created on GitLab.</p>
        </div>
        <div class="st-field">
          <input id="st-gl-client" [(ngModel)]="loginForm.gitlabClientId" placeholder="Application ID" autocomplete="off" aria-label="Application ID">
          <input id="st-gl-secret" type="password" [(ngModel)]="loginForm.gitlabClientSecret" [placeholder]="loginHints.gitlabClientSecret?.hint || 'Application secret'" autocomplete="off" aria-label="Application secret">
          <span class="form-hint">{{ loginHints.gitlabClientSecret?.set ? 'A secret is saved. Leave it empty to keep it.' : 'Both are needed to turn sign-in on.' }}</span>
          @if (loginHints.gitlabClientSecret?.set) {
            <button type="button" class="btn btn-sm st-remove" (click)="removeSecret('gitlabClientSecret', 'GitLab application secret')" [disabled]="savingIntegrations">Remove</button>
          }
        </div>
      </div>
      <div class="st-row">
        <div class="st-label">
          <label for="st-gl-callback">Redirect URI</label>
          <p>Paste this into the application on GitLab.</p>
        </div>
        <div class="st-field">
          <input id="st-gl-callback" class="mono st-readonly" [value]="callbackUrls.gitlab" [readonly]="true">
        </div>
      </div>
    </div>
    <div class="st-footer">
      @if (saveMessage) {
        <span class="st-msg st-footer-msg" [class.st-ok]="saveOk" [class.st-err]="!saveOk" role="status">{{ saveMessage }}</span>
      }
      <a class="st-learn" href="https://cairnpaas.dev/docs/guides/git-providers" target="_blank" rel="noopener">Learn more</a>
      <button type="button" class="btn btn-primary" (click)="saveLogin()" [disabled]="savingIntegrations">{{ savingIntegrations ? 'Saving…' : 'Save sign-in settings' }}</button>
    </div>
  </details>
}

<!-- Email (admin) -->
@if (activeTab === 'smtp' && can.email) { <app-email-settings /> }

<!-- Storage -->
@if (activeTab === 'storage' && can.storage) { <app-storage-settings /> }

@if (activeTab === 'usage' && can.usage) { <app-usage-settings /> }

@if (activeTab === 'capacity') { <app-capacity-settings /> }

@if (activeTab === 'license' && can.license) { <app-license-settings /> }
@if (activeTab === 'upgrade' && can.upgrade) { <app-upgrade-panel /> }

<!-- Git access -->
@if (activeTab === 'integrations') {
  <section class="card card-flush st-section" aria-labelledby="st-gh-link">
    <div class="card-header"><h2 id="st-gh-link">GitHub token</h2></div>
    <div class="st-rows">
      @if (can.saveIntegrations) {
        <div class="st-row">
          <div class="st-label">
            <label for="st-gh-token">Personal access token</label>
            <p>Lets Cairn read branches and pull code. Not needed if the GitHub App is connected.</p>
          </div>
          <div class="st-field">
            <input id="st-gh-token" type="password" [(ngModel)]="integrations.githubToken" [placeholder]="loginHints.githubToken?.set ? 'Saved. Leave empty to keep it.' : 'ghp_…'" autocomplete="off">
            @if (loginHints.githubToken?.set) {
              <button type="button" class="btn btn-sm st-remove" (click)="removeSecret('githubToken', 'GitHub token')" [disabled]="savingIntegrations">Remove</button>
            }
            <span class="form-hint">Sign-in is set up on the Sign-in tab.</span>
          </div>
        </div>
        <div class="st-row">
          <div class="st-label">
            <label for="st-gh-org">Default organization</label>
            <p>Optional. Used when you pick repositories.</p>
          </div>
          <div class="st-field">
            <input id="st-gh-org" [(ngModel)]="integrations.githubOrg" placeholder="my-org">
          </div>
        </div>
      }
      <div class="st-row">
        <div class="st-label">
          <label for="st-gh-webhook">Webhook</label>
          <p>GitHub calls this address on every push so Cairn can deploy.</p>
        </div>
        <div class="st-field">
          <input id="st-gh-webhook" class="mono st-readonly" [value]="apiBase + '/webhooks/github'" [readonly]="true" aria-label="Webhook address">
          <span class="form-hint">Secret: <span class="mono">{{ loginHints.webhookSecret?.hint || 'Not set' }}</span></span>
        </div>
      </div>
    </div>
    @if (can.saveIntegrations) {
      <div class="st-footer">
        <a class="st-learn" href="https://cairnpaas.dev/docs/guides/git-providers" target="_blank" rel="noopener">Learn more</a>
        <button type="button" class="btn btn-primary" (click)="saveGitHubToken()" [disabled]="savingIntegrations">Save</button>
      </div>
    }
  </section>

  <section class="card card-flush st-section" aria-labelledby="st-gl-link">
    <div class="card-header"><h2 id="st-gl-link">GitLab token</h2></div>
    <div class="st-rows">
      @if (can.saveIntegrations) {
        <div class="st-row">
          <div class="st-label">
            <label for="st-gl-token">Personal access token</label>
            <p>Lets Cairn start pipelines and hear about merge requests.</p>
          </div>
          <div class="st-field">
            <input id="st-gl-token" type="password" [(ngModel)]="integrations.gitlabToken" [placeholder]="loginHints.gitlabToken?.set ? 'Saved. Leave empty to keep it.' : 'glpat-…'" autocomplete="off">
            @if (loginHints.gitlabToken?.set) {
              <button type="button" class="btn btn-sm st-remove" (click)="removeSecret('gitlabToken', 'GitLab token')" [disabled]="savingIntegrations">Remove</button>
            }
          </div>
        </div>
        <div class="st-row">
          <div class="st-label">
            <label for="st-gl-instance">GitLab address and group</label>
            <p>Group is optional and used when you pick repositories.</p>
          </div>
          <div class="st-field">
            <input id="st-gl-instance" [(ngModel)]="integrations.gitlabUrl" placeholder="https://gitlab.com" aria-label="GitLab address">
            <input id="st-gl-group" [(ngModel)]="integrations.gitlabGroup" placeholder="Default group, e.g. my-group" aria-label="Default group">
          </div>
        </div>
      }
      <div class="st-row">
        <div class="st-label">
          <label for="st-gl-webhook">Webhook</label>
          <p>GitLab calls this address on every push.</p>
        </div>
        <div class="st-field">
          <input id="st-gl-webhook" class="mono st-readonly" [value]="apiBase + '/webhooks/gitlab'" [readonly]="true">
        </div>
      </div>
    </div>
    @if (can.saveIntegrations) {
      <div class="st-footer">
        <button type="button" class="btn btn-primary" (click)="saveGitLabToken()" [disabled]="savingIntegrations">Save</button>
      </div>
    }
  </section>

  <section class="card card-flush st-section" aria-labelledby="st-clickup">
    <div class="card-header"><h2 id="st-clickup">ClickUp</h2></div>
    <div class="st-rows">
      @if (can.saveIntegrations) {
        <div class="st-row">
          <div class="st-label">
            <label for="st-cu-token">API token</label>
            <p>Links tasks to branches and updates them when a build finishes.</p>
          </div>
          <div class="st-field">
            <input id="st-cu-token" type="password" [(ngModel)]="integrations.clickupToken" [placeholder]="loginHints.clickupToken?.set ? 'Saved. Leave empty to keep it.' : 'pk_…'" autocomplete="off">
            @if (loginHints.clickupToken?.set) {
              <button type="button" class="btn btn-sm st-remove" (click)="removeSecret('clickupToken', 'ClickUp token')" [disabled]="savingIntegrations">Remove</button>
            }
          </div>
        </div>
      }
      <div class="st-row">
        <div class="st-label">
          <label for="st-cu-list">Default list ID</label>
          <p>New tasks go to this list.</p>
        </div>
        <div class="st-field">
          <input id="st-cu-list" [(ngModel)]="integrations.clickupListId" [readonly]="!can.saveIntegrations" placeholder="901234567890">
        </div>
      </div>
    </div>
    @if (can.saveIntegrations) {
      <div class="st-footer">
        <button type="button" class="btn btn-primary" (click)="saveClickupConfig()" [disabled]="savingIntegrations">Save</button>
      </div>
    }
  </section>
  @if (saveMessage) {
    <p class="st-msg" [class.st-ok]="saveOk" [class.st-err]="!saveOk" role="status">{{ saveMessage }}</p>
  }
}

<!-- Security -->
@if (activeTab === 'backups' && can.backups) {
  <app-backup-setup [isAdmin]="can.configureBackups"></app-backup-setup>
}
@if (activeTab === 'dns' && can.dns) { <app-dns-records /> }

@if (activeTab === 'security' && can.security) {
  <section class="card card-flush st-section mfa-policy" aria-labelledby="st-mfa">
    <div class="card-header"><h2 id="st-mfa">Two-factor sign-in</h2></div>
    <div class="st-rows">
      <div class="st-row">
        <div class="st-label">
          <span class="st-label-text">Required for</span>
          <p>These roles must set up an authenticator app before they can use Cairn.</p>
        </div>
        <div class="st-field">
          <fieldset class="st-roles">
            <legend class="st-sr-only">Roles that require two-factor sign-in</legend>
            @for (r of allRoles; track r) {
              <label><input type="checkbox" [checked]="mfaRoles.includes(r)" (change)="toggleMfaRole(r)" [disabled]="!can.manageMfa"> {{ r }}</label>
            }
          </fieldset>
          <span class="form-hint">Revealing secrets, rotating passwords and creating agent tokens always ask for a code.@if (mfaPolicySource) { Set by: {{ mfaPolicySource }}. }</span>
        </div>
      </div>
    </div>
    <div class="st-footer">
      @if (mfaPolicyMessage) {
        <span class="st-msg st-footer-msg" role="status">{{ mfaPolicyMessage }}</span>
      }
      @if (!can.manageMfa) { <span class="muted">Only admins can change this.</span> }
      <a class="st-learn" href="https://cairnpaas.dev/docs/guides/mfa" target="_blank" rel="noopener">Learn more</a>
      @if (can.manageMfa) {
        <button type="button" class="btn btn-primary" (click)="saveMfaPolicy()" [disabled]="savingMfaPolicy">Save</button>
      }
    </div>
  </section>

  <section class="card card-flush st-section" aria-labelledby="st-backups-title">
    <div class="card-header">
      <h2 id="st-backups-title">Recovery backups</h2>
      <button type="button" class="btn btn-sm btn-ghost" (click)="loadBackups()">Refresh</button>
    </div>
    @if (backupError) {
      <p class="st-body st-msg st-err">{{ backupError }}</p>
    }
    @if (backupOverview?.storage?.localOnly) {
      <p class="st-body st-msg st-warn-text" role="alert">
        Backups are stored only on this server. If the server or its disk is lost, the backups are lost too.
        <a href="/docs/operations/backups">Set up off-site backups</a>
      </p>
    }
    @if (backupStale) {
      <p class="st-body st-msg st-err" role="alert" data-testid="backup-stale">
        {{ backupStale }} The nightly backup is set up but has not finished a backup since {{ backupOverview.lastFullBackupAt | date:'medium' }}.
        Check the <code>platform-backup-nightly</code> job in the <code>platform</code> namespace.
      </p>
    }
    @if (backupOverview) {
      <ul class="st-backups" aria-label="Where backups are stored">
        <li>
          <span class="st-backups-label">Stored in</span>
          @if (backupOverview.storage?.target; as target) {
            <span class="status status-ok">Off-site</span>
            <span class="secondary">{{ target.endpoint || target.endpointHost }}/{{ target.bucket }}{{ target.prefix ? '/' + target.prefix : '' }}</span>
          } @else {
            <span class="status status-warn">This server only</span>
          }
        </li>
        @if (backupOverview.postgres?.engine === 'cnpg') {
          <li>
            <span class="st-backups-label">Database change log</span>
            <span class="status" [ngClass]="backupOverview.postgres.archiving === 'ok' ? 'status-ok' : backupOverview.postgres.archiving === 'failing' ? 'status-down' : 'status-warn'">{{ archiveWord(backupOverview.postgres.archiving) }}</span>
            @if (backupOverview.postgres.lastArchivedWalAt) {
              <span class="secondary">last saved {{ backupOverview.postgres.lastArchivedWalAt | date:'medium' }}</span>
            }
          </li>
          <li>
            <span class="st-backups-label">Last database snapshot</span>
            @if (backupOverview.postgres.lastBaseBackupAt) {
              <span class="secondary">{{ backupOverview.postgres.lastBaseBackupAt | date:'medium' }}</span>
            } @else {
              <span class="muted">None yet</span>
            }
          </li>
          <li>
            <span class="st-backups-label">Restore to any moment</span>
            @if (backupOverview.postgres.recoveryWindow?.from) {
              <span class="secondary">from {{ backupOverview.postgres.recoveryWindow.from | date:'medium' }} to {{ backupOverview.postgres.recoveryWindow.to | date:'medium' }}</span>
            } @else {
              <span class="muted">Available after the first database snapshot</span>
            }
          </li>
        } @else if (backupOverview.postgres?.engine === 'bitnami') {
          <li>
            <span class="st-backups-label">Restore to any moment</span>
            <span class="muted">Not available yet. On the server run <code>sudo platformctl postgres migrate --confirm</code></span>
          </li>
        }
        <li>
          <span class="st-backups-label">Last full backup</span>
          @if (backupOverview.lastFullBackupAt) {
            <span class="secondary">{{ backupOverview.lastFullBackupAt | date:'medium' }}</span>
          } @else {
            <span class="muted">None yet</span>
          }
        </li>
      </ul>
    }
    @if (backupStatus.length) {
      <ul class="st-backups">
        @for (item of backupStatus; track item.operation) {
          <li>
            <span class="st-backups-label">{{ item.operation === 'backup' ? 'Latest backup' : 'Latest restore test' }}</span>
            @if (item.status) {
              <span class="status" [ngClass]="item.status.success ? 'status-ok' : 'status-down'">{{ item.status.success ? 'Passed' : 'Failed' }}</span>
              <span class="secondary">{{ item.status.finishedAt | date:'medium' }}</span>
              <!-- Older restore tests published no size (0): show the duration only. -->
              <span class="muted" data-testid="backup-size">
                @if (item.status.bytes > 0) {
                  {{ formatBytes(item.status.bytes) }} in
                }
                {{ item.status.durationSeconds | number:'1.0-0' }} s
              </span>
            } @else {
              <span class="muted">No result yet</span>
            }
          </li>
        }
      </ul>
      @if (restoreTestHint) {
        <p class="st-body st-msg" data-testid="restore-test-hint">
          {{ restoreTestHint }} A restore test checks that the newest backup can be restored. Use <strong>Run restore test</strong> above,
          or on the server run <code>sudo platformctl backup restore-test &lt; identity.txt</code> with your backup key.
        </p>
      }
      @if (backupOverview?.history?.length) {
        <h3 class="st-backups-head" id="st-backups-history">Recent backups</h3>
        <ul class="st-backups" aria-labelledby="st-backups-history" data-testid="backup-history">
          @for (run of backupOverview.history; track run.id + run.finishedAt) {
            <li>
              <span class="st-backups-label">{{ run.finishedAt | date:'medium' }}</span>
              <span class="status" [ngClass]="run.success ? 'status-ok' : 'status-down'">{{ run.success ? 'Passed' : 'Failed' }}</span>
              <span class="muted">
                @if (run.bytes > 0) {
                  {{ formatBytes(run.bytes) }} in
                }
                {{ run.durationSeconds | number:'1.0-0' }} s
              </span>
            </li>
          }
        </ul>
      }
    } @else if (!backupError) {
      <div class="st-empty">
        <strong>No backup results yet</strong>
        <span>Results show here after the first backup. Turn on nightly backups under Backup setup above. A restore test runs only when you start one.</span>
      </div>
    }
  </section>
}

<!-- Rotate passwords -->
@if (activeTab === 'rotate' && can.rotate) {
  <section class="card card-flush st-section" aria-labelledby="st-rotate">
    <div class="card-header"><h2 id="st-rotate">Rotate passwords</h2></div>
    <div class="st-rows">
      <div class="st-row">
        <div class="st-label">
          <label for="st-rotate-confirm">Confirm</label>
          <p>Replaces Cairn's internal passwords with new ones. Running apps keep working.</p>
        </div>
        <div class="st-field">
          <input id="st-rotate-confirm" class="mono" [(ngModel)]="rotateConfirm" placeholder="Type ROTATE" autocomplete="off">
          <span class="form-hint">New values are shown <strong>once</strong>. Copy them into a password manager. If this page loses them, read the admin password on the server: <code>sudo platformctl update</code>, then <code>sudo cat /etc/platform/credentials/admin</code>.</span>
          <details class="st-details">
            <summary>What gets rotated</summary>
            <p class="st-note">The admin account, the database, the cache, the webhook secret and the deploy tool. If a service rejects the new password, Cairn retries and fixes it without SSH. MongoDB, file storage (MinIO), Portainer and the sign-in key (JWT) are left unchanged.</p>
          </details>
        </div>
      </div>
    </div>
    <div class="st-footer">
      <a class="st-learn" href="https://cairnpaas.dev/docs/deployment/update-secrets" target="_blank" rel="noopener">Learn more</a>
      <button type="button" class="btn btn-danger" (click)="rotateSecrets()" [disabled]="rotating || rotateConfirm !== 'ROTATE'">{{ rotating ? 'Rotating…' : 'Rotate passwords' }}</button>
    </div>
    @if (rotateError || rotationOperationId || rotateValues || rotateResults.length) {
      <div class="st-body st-rotate-out">
        @if (rotateError) {
          <p class="st-msg st-err" role="alert">{{ rotateError }}</p>
          @if (rotateAnswerLost) {
            <p class="st-note">The rotation may still have finished. The new admin password is saved on the cluster. To read it, run <code>sudo platformctl update</code> on the server, then <code>sudo cat /etc/platform/credentials/admin</code>. Check the progress below before you rotate again.</p>
          }
        }
        @if (rotationOperationId) {
          <app-operation-progress [operationId]="rotationOperationId" title="Password rotation"></app-operation-progress>
        }
        @if (rotateValues) {
          <h3 class="st-subhead">New values (copy now)</h3>
          <pre class="st-pre">{{ rotateValues | json }}</pre>
        }
        @if (rotateResults.length) {
          <ul class="st-results">
            @for (r of rotateResults; track r) {
              <li>
                <span class="status" [ngClass]="r.ok ? 'status-ok' : 'status-down'">{{ r.ok ? 'Rotated' : 'Failed' }}</span>
                <span class="mono">{{ r.key }}</span>
                <span class="st-result-detail">{{ r.detail }}</span>
              </li>
            }
          </ul>
        }
      </div>
    }
  </section>
}
`
})
export class SettingsComponent implements OnInit {
  activeTab = 'login';
  backupStatus: any[] = [];
  /** Where backups go and the PostgreSQL recovery window (#186). */
  backupOverview: any = null;
  backupError = '';
  storageProviders: any[] = [];
  storageTestResults: Record<string, any> = {};
  apiBase = '/api';
  /**
   * Tabs and actions this person may use: the permission each one's API route checks
   * (role-gates.ts, AuthService.can). Tech leads see the Git linking tab but cannot save it,
   * because PUT /settings/integrations needs role.settings.integrations.update.
   */
  can = {
    signIn: false, manageGit: false, readIntegrations: false, saveIntegrations: false, email: false,
    storage: false, usage: false, rotate: false, security: false, manageMfa: false, backups: false,
    configureBackups: false, dns: false, license: false, upgrade: false,
  };
  savingIntegrations = false;
  saveMessage = '';
  saveOk = false;
  providers: any = { github: { enabled: false }, gitlab: { enabled: false } };
  callbackUrls = { github: '', gitlab: '' };
  loginHints: any = {};
  loginForm: any = {
    githubLoginEnabled: true,
    githubClientId: '',
    githubClientSecret: '',
    gitlabLoginEnabled: true,
    gitlabUrl: 'https://gitlab.com',
    gitlabClientId: '',
    gitlabClientSecret: '',
  };

  newStorage: any = { name: '', providerType: 'minio', endpointUrl: '', bucketName: '', isDefault: false, credentials: { accessKeyId: '', secretAccessKey: '', region: '', clientId: '', clientSecret: '', refreshToken: '' } };
  integrations: any = { githubToken: '', githubOrg: '', gitlabToken: '', gitlabUrl: 'https://gitlab.com', gitlabGroup: '', clickupToken: '', clickupListId: '' };

  rotateConfirm = '';
  rotating = false;
  rotateError = '';
  /** The request failed without an answer (gateway timeout, lost connection): values may exist only on the cluster. */
  rotateAnswerLost = false;
  rotateValues: Record<string, string> | null = null;
  rotateResults: any[] = [];
  /** Latest secret-rotation operation (live step progress, also after an API restart). */
  rotationOperationId: string | null = null;

  private stepUp = inject(StepUpService);
  private route = inject(ActivatedRoute, { optional: true });
  private mfa = inject(MfaService);
  readonly allRoles = ['admin', 'devops', 'tech_lead', 'developer', 'viewer'];
  mfaRoles: string[] = [];
  mfaPolicySource = '';
  mfaPolicyMessage = '';
  savingMfaPolicy = false;

  private toast = inject(ToastService);
  private dialog = inject(DialogService);

  constructor(private api: ApiService, private auth: AuthService) {}

  async loadMfaPolicy() {
    try {
      const p = await firstValueFrom(this.mfa.getPolicy());
      this.mfaRoles = [...(p.requiredRoles || [])];
      this.mfaPolicySource = p.source;
    } catch {
      this.mfaPolicySource = '';
    }
  }

  toggleMfaRole(role: string) {
    this.mfaRoles = this.mfaRoles.includes(role) ? this.mfaRoles.filter((r) => r !== role) : [...this.mfaRoles, role];
  }

  async saveMfaPolicy() {
    this.savingMfaPolicy = true;
    this.mfaPolicyMessage = '';
    try {
      const p: any = await this.stepUp.run(() => firstValueFrom(this.mfa.setPolicy(this.mfaRoles)), 'Change two-factor sign-in rules');
      this.mfaRoles = [...(p.requiredRoles || [])];
      this.mfaPolicySource = p.source;
      this.mfaPolicyMessage = 'Policy saved. It applies at each user\'s next sign-in.';
    } catch (err: any) {
      this.mfaPolicyMessage = errorText(err, 'Failed to save policy');
    } finally {
      this.savingMfaPolicy = false;
    }
  }

  async loadLatestRotation() {
    try {
      const ops = await firstValueFrom(this.api.listOperations({ type: 'platform.secret-rotation', limit: 1 }));
      this.rotationOperationId = (ops as any[])?.[0]?.id || this.rotationOperationId;
    } catch {}
  }

  async ngOnInit() {
    const can = (gate: UiGateName) => this.auth.can(gate);
    this.can = {
      signIn: can('settingsSignIn'), manageGit: can('manageGitApps'), readIntegrations: can('readIntegrations'),
      saveIntegrations: can('saveIntegrations'), email: can('settingsEmail'), storage: can('settingsStorage'),
      usage: can('settingsUsage'), rotate: can('settingsRotate'), security: can('settingsSecurity'),
      manageMfa: can('manageMfaPolicy'), backups: can('settingsBackups'), configureBackups: can('configureBackups'),
      dns: can('settingsDns'), license: can('settingsLicense'), upgrade: can('settingsUpgrade'),
    };
    if (this.can.rotate) void this.loadLatestRotation();
    if (this.can.security) void this.loadMfaPolicy();

    this.activeTab = this.can.signIn ? 'login' : 'integrations';
    // Deep link from global search: /settings?tab=<activeTab>, only tabs this role can see.
    this.route?.queryParamMap.subscribe((q) => {
      const tab = q.get('tab');
      const allowed: Record<string, boolean> = {
        integrations: true, capacity: true, login: this.can.signIn, storage: this.can.storage, usage: this.can.usage,
        rotate: this.can.rotate, security: this.can.security, backups: this.can.backups, dns: this.can.dns,
        smtp: this.can.email, license: this.can.license, upgrade: this.can.upgrade,
      };
      if (tab && allowed[tab]) {
        this.activeTab = tab;
      }
    });

    await Promise.all([
      this.can.storage ? this.loadStorage() : null,
      this.can.readIntegrations ? this.loadIntegrations() : null,
      this.can.backups ? this.loadBackups() : null,
    ]);

    this.apiBase = (window.location.origin.includes('4200')
      ? window.location.origin.replace('4200', '3000')
      : window.location.origin) + '/api';
  }

  /** Backup size in a readable unit (B, KB, MB, GB). */
  formatBytes(n: number | null | undefined): string {
    if (n == null || isNaN(n)) return '—';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let i = 0; let v = n;
    while (v >= 1000 && i < units.length - 1) { v /= 1000; i++; }
    return `${i ? v.toFixed(1) : v} ${units[i]}`;
  }

  /** "No backup in the last N days." when the nightly job is set up but stopped finishing backups. */
  get backupStale(): string | null {
    return backupStaleText(this.backupOverview?.nightlyScheduled, this.backupOverview?.lastFullBackupAt);
  }

  /** A nudge when no restore test has run, or the last one is older than 30 days. Restore tests are never scheduled. */
  get restoreTestHint(): string {
    const item = this.backupStatus.find((i: any) => i.operation === 'restore-test');
    const days = restoreTestAgeDays(item?.status?.finishedAt);
    if (days === null) return 'No restore test has run yet.';
    if (days > RESTORE_TEST_STALE_DAYS) return `The last restore test was ${days} days ago.`;
    return '';
  }

  async loadBackups() {
    try {
      const res = await firstValueFrom(this.api.getBackupStatus());
      this.backupStatus = res?.items ?? [];
      this.backupOverview = res?.storage ? res : null;
      this.backupError = '';
    } catch { this.backupError = 'Backup status unavailable. Check the backup jobs and cluster access.'; }
  }

  archiveWord(state: string): string {
    return state === 'ok' ? 'Working' : state === 'failing' ? 'Failing' : state === 'not-configured' ? 'Not set up' : 'Unknown';
  }

  async loadIntegrations() {
    try {
      const data = await firstValueFrom(this.api.getIntegrations());
      this.loginForm.githubLoginEnabled = data.githubLoginEnabled !== false;
      this.loginForm.githubClientId = data.githubClientId || '';
      this.loginForm.gitlabLoginEnabled = data.gitlabLoginEnabled !== false;
      this.loginForm.gitlabUrl = data.gitlabUrl || 'https://gitlab.com';
      this.loginForm.gitlabClientId = data.gitlabClientId || '';
      this.integrations.gitlabUrl = data.gitlabUrl || 'https://gitlab.com';
      this.integrations.githubOrg = data.githubOrg || '';
      this.integrations.gitlabGroup = data.gitlabGroup || '';
      this.integrations.clickupListId = data.clickupListId || '';
      this.loginHints = data;
      this.providers = data.providers || this.providers;
      this.callbackUrls = data.callbackUrls || this.callbackUrls;
    } catch {
      this.loginHints = {};
    }
  }

  async loadStorage() {
    try { this.storageProviders = await firstValueFrom(this.api.getStorageProviders()); } catch { this.storageProviders = []; }
  }

  async saveStorage() {
    try {
      await firstValueFrom(this.api.createStorageProvider(this.newStorage));
      this.newStorage = { name: '', providerType: 'minio', endpointUrl: '', bucketName: '', isDefault: false, credentials: {} };
      await this.loadStorage();
      this.toast.ok('Storage provider saved');
    } catch (err: any) { this.toast.error('Storage provider was not saved: ' + errorText(err)); }
  }

  async testStorage(s: any) {
    try {
      const res = await firstValueFrom(this.api.testStorageProvider(s.id));
      this.storageTestResults[s.id] = res;
    } catch (err: any) { this.storageTestResults[s.id] = { success: false, message: errorText(err) }; }
  }

  async setDefaultStorage(id: string) {
    await firstValueFrom(this.api.setDefaultStorage(id));
    await this.loadStorage();
  }

  async deleteStorage(id: string) {
    const ok = await this.dialog.confirm({
      title: 'Remove this storage provider?',
      message: 'Cairn stops using it for backups and uploads. Files already stored in it are not deleted.',
      confirmLabel: 'Remove provider',
      danger: true,
    });
    if (!ok) return;
    await firstValueFrom(this.api.deleteStorageProvider(id));
    await this.loadStorage();
  }

  private async persistIntegrations(payload: any, okMessage: string) {
    this.savingIntegrations = true;
    this.saveMessage = '';
    try {
      await firstValueFrom(this.api.saveIntegrations(payload));
      this.saveOk = true;
      this.saveMessage = okMessage;
      this.loginForm.githubClientSecret = '';
      this.loginForm.gitlabClientSecret = '';
      this.integrations.githubToken = '';
      this.integrations.gitlabToken = '';
      this.integrations.clickupToken = '';
      await this.loadIntegrations();
    } catch (err: any) {
      this.saveOk = false;
      this.saveMessage = errorText(err, 'Save failed');
      this.toast.error('Settings were not saved: ' + this.saveMessage);
    } finally {
      this.savingIntegrations = false;
    }
  }

  async saveLogin() {
    await this.persistIntegrations({
      githubLoginEnabled: this.loginForm.githubLoginEnabled,
      githubClientId: this.loginForm.githubClientId,
      githubClientSecret: this.loginForm.githubClientSecret,
      gitlabLoginEnabled: this.loginForm.gitlabLoginEnabled,
      gitlabUrl: this.loginForm.gitlabUrl,
      gitlabClientId: this.loginForm.gitlabClientId,
      gitlabClientSecret: this.loginForm.gitlabClientSecret,
    }, 'Sign-in settings saved. The buttons appear on the login page once both ID and secret are set.');
  }

  /** Delete a saved secret or token (the API clears it on null). */
  async removeSecret(field: 'githubClientSecret' | 'gitlabClientSecret' | 'githubToken' | 'gitlabToken' | 'clickupToken', label: string) {
    const ok = await this.dialog.confirm({
      title: `Remove the ${label}?`,
      message: 'Cairn stops using it right away. If the server has one set in its environment, that one is used instead.',
      confirmLabel: 'Remove',
      danger: true,
    });
    if (!ok) return;
    await this.persistIntegrations({ [field]: null }, `${label[0].toUpperCase()}${label.slice(1)} removed.`);
  }

  saveGitHubToken() {
    return this.persistIntegrations({
      githubToken: this.integrations.githubToken,
      githubOrg: this.integrations.githubOrg,
    }, 'GitHub token saved.');
  }

  saveGitLabToken() {
    return this.persistIntegrations({
      gitlabToken: this.integrations.gitlabToken,
      gitlabUrl: this.integrations.gitlabUrl,
      gitlabGroup: this.integrations.gitlabGroup,
    }, 'GitLab settings saved.');
  }

  saveClickupConfig() {
    return this.persistIntegrations({
      clickupToken: this.integrations.clickupToken,
      clickupListId: this.integrations.clickupListId,
    }, 'ClickUp settings saved.');
  }

  async rotateSecrets() {
    this.rotateError = '';
    this.rotateAnswerLost = false;
    this.rotateValues = null;
    this.rotateResults = [];
    if (this.rotateConfirm !== 'ROTATE') {
      this.rotateError = 'Type ROTATE to confirm.';
      return;
    }
    this.rotating = true;
    // Show step progress while the rotation request is running.
    const poll = setInterval(() => void this.loadLatestRotation(), 1500);
    // A retried request with the same key is replayed instead of rotating twice.
    const idempotencyKey = (globalThis.crypto as any)?.randomUUID?.() || `rotate-${Date.now()}-${Math.random()}`;
    try {
      const res: any = await this.stepUp.run(() => firstValueFrom(this.api.rotateSecrets('ROTATE', idempotencyKey)), 'Rotate passwords');
      this.rotateValues = res.values || null;
      this.rotateResults = res.results || [];
      if (res.operationId) this.rotationOperationId = res.operationId;
      this.rotateConfirm = '';
    } catch (err: any) {
      this.rotateError = err.status === 409
        ? 'Another secret rotation is already in progress.'
        : errorText(err, 'Rotation failed');
      this.rotateAnswerLost = !err.status || err.status >= 500;
      // The API may have restarted mid-rotation: show the (resumed) operation.
      void this.loadLatestRotation();
    } finally {
      clearInterval(poll);
      this.rotating = false;
    }
  }
}
