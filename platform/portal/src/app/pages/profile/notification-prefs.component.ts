import { Component, OnInit, inject } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { firstValueFrom } from 'rxjs';
import { ApiService } from '../../services/api.service';
import { ToastService, errorText } from '../../shared/feedback/feedback.service';

export const PREF_LABELS: { key: string; label: string; hint: string }[] = [
  { key: 'deployFailedMine', label: 'My deploys fail', hint: 'Deploys you started.' },
  { key: 'deployFailedProjects', label: 'Any deploy fails in my projects', hint: 'Projects you are a member of.' },
  { key: 'deploySucceeded', label: 'Deploys finish in my projects', hint: 'Can be a lot of email.' },
  { key: 'alerts', label: 'Alerts', hint: 'When an alert channel emails project members.' },
];

@Component({
  selector: 'app-notification-prefs',
  standalone: true,
  imports: [FormsModule],
  styleUrl: './profile.component.css',
  template: `
<section class="card card-flush" aria-labelledby="pf-notify" data-testid="notification-prefs">
  <div class="card-header"><h2 id="pf-notify">Email me when</h2></div>
  <div class="pf-body">
    @if (loadError) {
      <p class="pf-msg" role="alert">{{ loadError }}</p>
    } @else if (prefs) {
      @if (!emailConfigured) { <p class="pf-intro">Email is off on this server, so nothing is sent yet.</p> }
      @for (p of labels; track p.key) {
        <label class="pf-pref">
          <input type="checkbox" [ngModel]="prefs[p.key]" (ngModelChange)="toggle(p.key, $event)" [disabled]="saving">
          <span><span class="pf-pref-label">{{ p.label }}</span> <span class="form-hint">{{ p.hint }}</span></span>
        </label>
      }
    }
  </div>
</section>
`,
})
export class NotificationPrefsComponent implements OnInit {
  private api = inject(ApiService);
  private toast = inject(ToastService);
  readonly labels = PREF_LABELS;
  prefs: Record<string, boolean> | null = null;
  emailConfigured = true;
  loadError = '';
  saving = false;

  async ngOnInit() {
    try {
      const r: any = await firstValueFrom(this.api.getNotificationPrefs());
      this.prefs = r.prefs;
      this.emailConfigured = r.emailConfigured !== false;
    } catch (err) {
      this.loadError = errorText(err, 'Could not load your email choices.');
    }
  }

  async toggle(key: string, value: boolean) {
    if (!this.prefs) return;
    const before = this.prefs[key];
    this.prefs = { ...this.prefs, [key]: value };
    this.saving = true;
    try {
      const r: any = await firstValueFrom(this.api.saveNotificationPrefs({ [key]: value }));
      this.prefs = r.prefs;
    } catch (err) {
      this.prefs = { ...this.prefs, [key]: before };
      this.toast.error('Not saved: ' + errorText(err));
    } finally {
      this.saving = false;
    }
  }
}
