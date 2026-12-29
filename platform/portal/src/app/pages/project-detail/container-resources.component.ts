import { Component, Input, OnChanges } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { firstValueFrom } from 'rxjs';
import { ApiService } from '../../services/api.service';
import { fitWarning } from '../../shared/capacity/capacity-view';
import { ToastService, errorText } from '../../shared/feedback/feedback.service';

interface Values { requests: { cpu: string; memory: string }; limits: { cpu: string; memory: string } }

/**
 * CPU and memory per environment, next to Autoscaling. Applies to the workloads Cairn creates
 * (built from Git, previews); workloads from the project's repository are shown read-only.
 */
@Component({
  selector: 'app-container-resources',
  standalone: true,
  imports: [FormsModule],
  templateUrl: './container-resources.component.html',
  styleUrls: ['./project-section-shared.css', './autoscaling.component.css', './container-resources.component.css'],
})
export class ContainerResourcesComponent implements OnChanges {
  @Input() projectId = '';
  @Input() environmentId = '';
  @Input() canEdit = false;
  values: Values = { requests: { cpu: '', memory: '' }, limits: { cpu: '', memory: '' } };
  custom = false;
  workloads: any[] = [];
  quota: any = null;
  limitRange: any = null;
  loading = true;
  saving = false;
  error = '';
  /** "Won't fit: needs X, Y free" for the values in the form (a warning; saving still works). */
  fitWarning = '';
  /** The namespace quota would refuse these values (saving fails with this). */
  quotaWarning = '';
  private checkTimer?: ReturnType<typeof setTimeout>;

  constructor(private api: ApiService, private toast: ToastService) {}

  async ngOnChanges() { await this.load(); }

  get repoWorkloads() { return this.workloads.filter(w => w.managedBy === 'repo'); }
  get cairnWorkloads() { return this.workloads.filter(w => w.managedBy === 'cairn'); }

  async load() {
    this.loading = true;
    this.error = '';
    try { this.accept(await firstValueFrom(this.api.getEnvironmentResources(this.projectId, this.environmentId))); }
    catch (e: any) { this.error = errorText(e, 'Container resources are unavailable. Try refreshing.'); }
    finally { this.loading = false; }
  }

  private accept(result: any) {
    const effective = result.effective || result.defaults;
    this.values = { requests: { ...effective.requests }, limits: { ...effective.limits } };
    this.custom = !!result.settings;
    this.workloads = result.workloads || [];
    this.quota = result.quota || null;
    this.limitRange = result.limitRange || null;
  }

  private body() {
    const trim = (s: string) => String(s ?? '').trim();
    return { requests: { cpu: trim(this.values.requests.cpu), memory: trim(this.values.requests.memory) },
      limits: { cpu: trim(this.values.limits.cpu), memory: trim(this.values.limits.memory) } };
  }

  /** Re-check the fit shortly after the values change. */
  scheduleCheck() {
    if (!this.canEdit) return;
    if (this.checkTimer) clearTimeout(this.checkTimer);
    this.checkTimer = setTimeout(() => void this.check(), 500);
  }

  async check() {
    const body = this.body();
    if (![body.requests.cpu, body.requests.memory, body.limits.cpu, body.limits.memory].every(Boolean)) return;
    try {
      const result = await firstValueFrom(this.api.validateEnvironmentResources(this.projectId, this.environmentId, body));
      this.fitWarning = fitWarning(result) || '';
      this.quotaWarning = result?.quotaError || '';
    } catch {
      // Invalid values are reported on save; an unreachable cluster just shows no warning.
      this.fitWarning = '';
      this.quotaWarning = '';
    }
  }

  describe(c: any): string {
    const v = (x: string | null) => x ?? 'not set';
    return `${v(c.requests.cpu)} CPU, ${v(c.requests.memory)} requested; ${v(c.limits.cpu)} CPU, ${v(c.limits.memory)} limit`;
  }

  async save() {
    if (!this.canEdit || this.loading || this.saving) return;
    this.saving = true;
    this.error = '';
    const trim = (s: string) => String(s ?? '').trim();
    const body = { requests: { cpu: trim(this.values.requests.cpu), memory: trim(this.values.requests.memory) },
      limits: { cpu: trim(this.values.limits.cpu), memory: trim(this.values.limits.memory) } };
    try {
      const result = await firstValueFrom(this.api.putEnvironmentResources(this.projectId, this.environmentId, body));
      this.accept(result);
      this.toast.ok(result.updatedWorkloads ? 'Container resources saved. Pods are restarting with the new values.' : 'Container resources saved');
    } catch (e: any) {
      this.error = errorText(e, 'Container resources were not saved. Try again.');
      this.toast.error(this.error);
    } finally { this.saving = false; }
  }

  async reset() {
    if (!this.canEdit || this.loading || this.saving || !this.custom) return;
    this.saving = true;
    this.error = '';
    try {
      this.accept(await firstValueFrom(this.api.resetEnvironmentResources(this.projectId, this.environmentId)));
      this.toast.ok('Container resources reset');
    } catch (e: any) {
      this.error = errorText(e, 'Container resources were not reset. Try again.');
      this.toast.error(this.error);
    } finally { this.saving = false; }
  }
}
