import { Component, OnInit, inject } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { firstValueFrom } from 'rxjs';
import { ApiService } from '../../services/api.service';
import { OperationProgressComponent } from '../../shared/operation-progress.component';
import { ToastService, errorText } from '../../shared/feedback/feedback.service';
import { deploymentNeverRan } from '../project-detail/project-sections';
import type { DeploymentDto } from '../../contracts';

@Component({
  selector: 'app-deployments',
  standalone: true,
  imports: [CommonModule, FormsModule, OperationProgressComponent],
  templateUrl: './deployments.component.html',
  styleUrl: './deployments.component.css'
})
export class DeploymentsComponent implements OnInit {
  deployments: Array<DeploymentDto & { projectName?: string }> = [];
  deployDto = { projectId: '', version: '', branch: 'main' };
  rollbackDto = { projectId: '', deploymentId: '' };
  /** Progress of the last deploy started from this page. */
  lastOperationId: string | null = null;

  private toast = inject(ToastService);

  constructor(private api: ApiService) {}

  /** A record that never ran has nothing to restart. */
  neverRan(d: any): boolean { return deploymentNeverRan(d); }

  async ngOnInit() {
    try {
      const projects = await firstValueFrom(this.api.getProjects());
      // Pushes that started nothing stay out of this list (see a project's history to show them).
      this.deployments = projects.flatMap((p) => (p.deployments || [])
        .filter((d) => !deploymentNeverRan(d))
        .map((d) => ({ ...d, projectName: p.name })));
    } catch { this.deployments = []; }
  }

  async deploy() {
    try {
      const d = await firstValueFrom(this.api.deploy(this.deployDto));
      this.deployments.unshift(d);
      this.lastOperationId = d?.operationId || null;
      this.deployDto = { projectId: '', version: '', branch: 'main' };
      this.toast.ok('Deployment started');
    } catch (err: any) { this.toast.error('Deployment did not start: ' + errorText(err)); }
  }

  async rollback() {
    try {
      await firstValueFrom(this.api.rollback(this.rollbackDto));
      this.toast.ok('Rollback started');
    } catch (err: any) { this.toast.error('Rollback did not start: ' + errorText(err)); }
  }

  async restart(id: string) {
    try {
      await firstValueFrom(this.api.restartDeployment(id));
      this.toast.ok('Restart started');
    } catch {}
  }
}
