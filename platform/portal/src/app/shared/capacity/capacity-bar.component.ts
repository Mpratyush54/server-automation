import { Component, Input } from '@angular/core';
import { RouterModule } from '@angular/router';
import { capacityBars, capacityHeadline } from './capacity-view';

/**
 * CPU and memory reserved on the server, as two bars (dashboard and Settings > Capacity).
 * `capacity` is the GET /api/cluster/capacity answer (summary or detail).
 */
@Component({
  selector: 'app-capacity-bar',
  standalone: true,
  imports: [RouterModule],
  template: `
@if (capacity?.percent) {
  <div class="cap" [attr.aria-label]="'Server capacity'">
    @for (bar of bars; track bar.label) {
      <div class="cap-row">
        <span class="cap-label">{{ bar.label }}</span>
        <div class="cap-track" role="progressbar" [attr.aria-valuenow]="bar.percent" aria-valuemin="0" aria-valuemax="100" [attr.aria-label]="bar.label + ' reserved'">
          <div class="cap-fill" [class.cap-warn]="bar.tone === 'warn'" [class.cap-down]="bar.tone === 'down'" [style.width.%]="bar.width"></div>
        </div>
        <span class="cap-text">{{ bar.text }}</span>
      </div>
    }
    @if (headline; as h) {
      <p class="cap-headline" [class.warn]="h.tone === 'warn'" [class.error]="h.tone === 'down'">{{ h.text }}</p>
    }
    @if (showLink) {
      <a class="cap-link" routerLink="/settings" [queryParams]="{ tab: 'capacity' }">Capacity details</a>
    }
  </div>
}
`,
  styles: [`
.cap { display: flex; flex-direction: column; gap: 8px; }
.cap-row { display: grid; grid-template-columns: 64px minmax(80px, 1fr) auto; align-items: center; gap: 12px; font-size: 0.8125rem; }
.cap-label { color: rgb(var(--fg-2)); font-weight: 500; }
.cap-track { height: 8px; border-radius: 4px; background: rgb(var(--raised)); overflow: hidden; }
.cap-fill { height: 100%; border-radius: 4px; background: rgb(var(--ok)); }
.cap-fill.cap-warn { background: rgb(var(--warn)); }
.cap-fill.cap-down { background: rgb(var(--down)); }
.cap-text { color: rgb(var(--fg-3)); white-space: nowrap; }
.cap-headline { margin: 4px 0 0; font-size: 0.8125rem; }
.cap-headline.warn { color: rgb(var(--warn)); }
.cap-headline.error { color: rgb(var(--down)); }
.cap-link { font-size: 0.8125rem; }
@media (max-width: 600px) { .cap-row { grid-template-columns: 56px 1fr; } .cap-text { grid-column: 2; } }
`],
})
export class CapacityBarComponent {
  @Input() capacity: any = null;
  /** Link to Settings > Capacity (on the dashboard). */
  @Input() showLink = false;

  get bars() { return capacityBars(this.capacity); }
  get headline() { return capacityHeadline(this.capacity); }
}
