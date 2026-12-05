import { Component, OnInit, inject } from '@angular/core';
import { CommonModule } from '@angular/common';
import { HttpClient } from '@angular/common/http';
import { RouterModule } from '@angular/router';
import { firstValueFrom } from 'rxjs';
import { AuthService } from '../services/auth.service';

const DISMISS_KEY = 'platform.upgradeBanner.dismissed';

/** What the banner says, or null for no banner. */
export function upgradeBannerText(info: any, dismissedTag: string | null): string | null {
  if (info?.active?.kind === 'upgrade') return `${info.active.summary}…`;
  if (!info?.updateAvailable || !info?.latest?.tag || dismissedTag === info.latest.tag) return null;
  return `Cairn ${info.latest.tag} is available.`;
}

/** The banner's link: progress, the Upgrade button, or the server command when portal actions are off. */
export function upgradeBannerLink(info: any): string {
  if (info?.active?.kind === 'upgrade') return 'Show progress';
  return info?.hostOperations?.enabled === false ? 'How to upgrade' : 'Upgrade';
}

/**
 * "New version available → Upgrade" for admins (#7). Shows nothing when the release is unknown
 * (no outbound internet access) or for other roles.
 */
@Component({
  selector: 'app-upgrade-banner',
  standalone: true,
  imports: [CommonModule, RouterModule],
  template: `
@if (text) {
  <div class="upgrade-banner" role="status">
    <span>{{ text }}</span>
    <a routerLink="/settings" [queryParams]="{ tab: 'upgrade' }">{{ link }} →</a>
    @if (!upgrading) { <button type="button" class="btn btn-ghost btn-sm" (click)="dismiss()" aria-label="Hide until the next release">Hide</button> }
  </div>
}
`,
  styles: [`
.upgrade-banner { display: flex; align-items: center; gap: 12px; padding: 8px 14px; margin-bottom: 16px; border: 1px solid rgb(var(--line)); border-radius: 8px; font-size: 14px; }
.upgrade-banner a { font-weight: 600; }
.upgrade-banner button { margin-left: auto; }
`],
})
export class UpgradeBannerComponent implements OnInit {
  text: string | null = null;
  upgrading = false;
  link = 'Upgrade';
  private tag: string | null = null;
  private http = inject(HttpClient);
  private auth = inject(AuthService);

  async ngOnInit() {
    if (!this.auth.isAdmin()) return;
    try {
      const info: any = await firstValueFrom(this.http.get('/api/platform/upgrade'));
      let dismissed: string | null = null;
      try { dismissed = localStorage.getItem(DISMISS_KEY); } catch { /* storage unavailable */ }
      this.tag = info?.latest?.tag || null;
      this.upgrading = info?.active?.kind === 'upgrade';
      this.link = upgradeBannerLink(info);
      this.text = upgradeBannerText(info, dismissed);
    } catch {
      this.text = null;
    }
  }

  dismiss() {
    try { if (this.tag) localStorage.setItem(DISMISS_KEY, this.tag); } catch { /* storage unavailable */ }
    this.text = null;
  }
}
