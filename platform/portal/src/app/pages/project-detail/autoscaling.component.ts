import { Component, Input, OnChanges } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { firstValueFrom } from 'rxjs';
import { ApiService } from '../../services/api.service';
import { fitWarning } from '../../shared/capacity/capacity-view';
import { ToastService, errorText } from '../../shared/feedback/feedback.service';
import type { AutoscalingWorkloadDto, EnvironmentAutoscalingDto } from '../../contracts';

@Component({
  selector: 'app-autoscaling',
  standalone: true,
  imports: [FormsModule],
  templateUrl: './autoscaling.component.html',
  styleUrls: ['./project-section-shared.css', './autoscaling.component.css'],
})
export class AutoscalingComponent implements OnChanges {
  @Input() projectId = '';
  @Input() environmentId = '';
  @Input() preview = false;
  @Input() canEdit = false;
  settings: any = { enabled: false, minReplicas: 1, maxReplicas: 3, targetCpuPercent: 70 };
  capabilities = { rps: false, scaleToZero: false };
  workloads: AutoscalingWorkloadDto[] = [];
  namespace = '';
  /** False when the environment was never deployed (no namespace yet); the saved settings still show. */
  deployed = true;
  loading = true;
  saving = false;
  error = '';
  /** "Won't fit: needs X, Y free" at the maximum replicas (a warning; saving still works). */
  fitWarning = '';
  /** The namespace quota would refuse this maximum (saving fails with this). */
  quotaWarning = '';
  private checkTimer?: ReturnType<typeof setTimeout>;

  constructor(private api: ApiService, private toast: ToastService) {}

  async ngOnChanges() { await this.load(); }

  async load() {
    this.loading = true;
    this.error = '';
    try { this.accept(await firstValueFrom(this.api.getEnvironmentAutoscaling(this.projectId, this.environmentId))); }
    catch (e: any) { this.error = errorText(e, 'Autoscaling status is unavailable. Try refreshing.'); }
    finally { this.loading = false; }
  }

  private accept(result: EnvironmentAutoscalingDto) {
    this.settings = { ...result.settings };
    this.capabilities = result.capabilities;
    this.workloads = result.workloads;
    this.namespace = result.namespace || '';
    this.deployed = result.deployed !== false;
  }

  private body() {
    const settings = { ...this.settings };
    for (const key of ['targetCpuPercent', 'targetMemoryPercent', 'targetRps']) if (settings[key] === '' || settings[key] == null) delete settings[key];
    return settings;
  }

  /** Re-check the fit shortly after the settings change. */
  scheduleCheck() {
    if (!this.canEdit) return;
    if (this.checkTimer) clearTimeout(this.checkTimer);
    this.checkTimer = setTimeout(() => void this.check(), 500);
  }

  async check() {
    if (!this.settings.enabled) { this.fitWarning = ''; this.quotaWarning = ''; return; }
    try {
      const result = await firstValueFrom(this.api.validateEnvironmentAutoscaling(this.projectId, this.environmentId, this.body()));
      this.fitWarning = fitWarning(result) || '';
      this.quotaWarning = result?.quotaError || '';
    } catch {
      this.fitWarning = '';
      this.quotaWarning = '';
    }
  }

  status(workload: any): string {
    if (!this.settings.enabled) return 'manual';
    const conditions = workload.hpa?.conditions || [];
    return conditions.some((c: any) => c.type === 'ScalingActive' && c.status === 'True') ? 'active' : 'waiting';
  }

  async save() {
    if (!this.canEdit || this.loading || this.saving) return;
    this.saving = true;
    this.error = '';
    const settings = this.body();
    try {
      this.accept(await firstValueFrom(this.api.putEnvironmentAutoscaling(this.projectId, this.environmentId, settings)));
      this.toast.ok('Autoscaling saved');
    } catch (e: any) {
      this.error = errorText(e, 'Autoscaling was not saved. Try again.');
      this.toast.error(this.error);
    } finally { this.saving = false; }
  }
}
