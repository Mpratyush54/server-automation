import { Component, OnInit } from '@angular/core';
import { CommonModule } from '@angular/common';
import { firstValueFrom } from 'rxjs';
import { ApiService } from '../../services/api.service';
import { errorText } from '../../shared/feedback/feedback.service';
import { CapacityBarComponent } from '../../shared/capacity/capacity-bar.component';
import type { ClusterCapacityDetailDto, ClusterCapacityDto } from '../../contracts';

/**
 * Settings > Capacity: CPU and memory the servers can hand out, what pods reserved (requests) and
 * may use at most (limits), and pods waiting for room. Administrators and DevOps see every server
 * and the waiting pods; others see the totals.
 */
@Component({
  selector: 'app-capacity-settings',
  standalone: true,
  imports: [CommonModule, CapacityBarComponent],
  styleUrl: './settings.component.css',
  template: `
<section class="card card-flush st-section" aria-labelledby="capacity-title" data-testid="capacity-settings">
  <div class="card-header">
    <h2 id="capacity-title">Capacity</h2>
    <button type="button" class="btn btn-sm btn-ghost" (click)="load()" [disabled]="loading">Refresh</button>
  </div>
  <div class="st-body">
    <p class="st-note">Kubernetes starts a pod only where its CPU and memory requests fit next to the others. Reserved is what pods requested; a server can be idle and still full.</p>
    @if (loading && !capacity) { <p class="st-note">Loading…</p> }
    @if (error) { <p class="error" role="alert">{{ error }}</p> }
    @if (capacity) {
      <div class="cap-block"><app-capacity-bar [capacity]="capacity" /></div>
      @if (!capacity.detail) {
        <p class="st-note">{{ capacity.nodes }} {{ capacity.nodes === 1 ? 'server' : 'servers' }}. Ask an administrator for the details of each server.</p>
      }
    }
  </div>
  @if (detailView; as capacity) {
    <div class="table-scroll">
      <table>
        <thead>
          <tr><th>Server</th><th>CPU reserved</th><th>CPU limits</th><th>Memory reserved</th><th>Memory limits</th><th>Pods</th></tr>
        </thead>
        <tbody>
          @for (n of capacity.nodes; track n.name) {
            <tr>
              <td><span class="mono">{{ n.name }}</span>
                @if (!n.ready) { <span class="cell-sub error">Not ready</span> }
                @else if (!n.schedulable) { <span class="cell-sub warn">Not taking new pods</span> }
              </td>
              <td>{{ n.requested.cpu }} of {{ n.allocatable.cpu }} <span class="cell-sub">{{ n.percent.cpu }}%</span></td>
              <td>{{ n.limits.cpu }} <span class="cell-sub" [class.warn]="n.percent.cpuLimits > 100">{{ n.percent.cpuLimits }}%</span></td>
              <td>{{ n.requested.memory }} of {{ n.allocatable.memory }} <span class="cell-sub">{{ n.percent.memory }}%</span></td>
              <td>{{ n.limits.memory }} <span class="cell-sub" [class.warn]="n.percent.memoryLimits > 100">{{ n.percent.memoryLimits }}%</span></td>
              <td>{{ n.pods }}@if (n.podLimit) { of {{ n.podLimit }}}</td>
            </tr>
          }
          <tr class="cap-total">
            <td>Total</td>
            <td>{{ capacity.total.requested.cpu }} of {{ capacity.total.allocatable.cpu }}</td>
            <td>{{ capacity.total.limits.cpu }}</td>
            <td>{{ capacity.total.requested.memory }} of {{ capacity.total.allocatable.memory }}</td>
            <td>{{ capacity.total.limits.memory }}</td>
            <td></td>
          </tr>
        </tbody>
      </table>
    </div>
    <div class="st-body">
      <p class="st-note">Free for new pods: {{ capacity.total.free.cpu }} CPU and {{ capacity.total.free.memory }} memory. Limits above 100% are allowed, but pods then compete for CPU and the busiest ones can run out of memory.</p>
      @if (capacity.pending.length) {
        <h3 class="cap-h3">Waiting for room</h3>
        <ul class="cap-pending">
          @for (p of capacity.pending; track p.namespace + '/' + p.name) {
            <li><span class="mono">{{ p.namespace }}/{{ p.name }}</span>: {{ p.message }}</li>
          }
        </ul>
        <p class="st-note">Lower CPU/memory requests or replicas in the project's Configuration, stop something you don't need, or add a server.</p>
      }
    </div>
  }
</section>
`,
  styles: [`
.cap-block { margin-top: 12px; max-width: 640px; }
.cap-total td { font-weight: 500; }
.warn { color: rgb(var(--warn)); }
.error { color: rgb(var(--down)); }
.cap-h3 { margin: 16px 0 6px; font-size: 0.9375rem; }
.cap-pending { margin: 0; padding-left: 18px; font-size: 0.8125rem; display: flex; flex-direction: column; gap: 4px; }
`],
})
export class CapacitySettingsComponent implements OnInit {
  capacity: ClusterCapacityDto | null = null;

  /** The per-server view (administrators and DevOps only). */
  get detailView(): ClusterCapacityDetailDto | null {
    return this.capacity?.detail ? this.capacity : null;
  }
  loading = false;
  error = '';

  constructor(private api: ApiService) {}

  ngOnInit() { void this.load(); }

  async load() {
    this.loading = true;
    this.error = '';
    try {
      this.capacity = await firstValueFrom(this.api.getClusterCapacity());
    } catch (e: any) {
      this.error = errorText(e, 'Capacity is unavailable. Try again in a moment.');
    } finally {
      this.loading = false;
    }
  }
}
