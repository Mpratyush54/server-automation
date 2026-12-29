import { Component, OnInit, inject } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { firstValueFrom } from 'rxjs';
import { ApiService } from '../../services/api.service';
import { AuthService } from '../../services/auth.service';
import { UI_GATES } from '../../role-gates';
import { OperationProgressComponent } from '../../shared/operation-progress.component';
import { ToastService, errorText } from '../../shared/feedback/feedback.service';
import { deploymentNeverRan } from '../project-detail/project-sections';

@Component({
  selector: 'app-deployments',
  standalone: true,
  imports: [CommonModule, FormsModule, OperationProgressComponent],
  templateUrl: './deployments.component.html',
  styleUrl: './deployments.component.css'
})
export class DeploymentsComponent implements OnInit {
  deployments: any[] = [];
  deployDto = { projectId: '', version: '', branch: 'main' };
  rollbackDto = { projectId: '', deploymentId: '' };
  /** Progress of the last deploy started from this page. */
  lastOperationId: string | null = null;

  private toast = inject(ToastService);
  private auth = inject(AuthService);
  // This page has no project context: show the actions to roles that hold the permission; the API
  // still checks project access for the chosen project.
  readonly canDeploy = this.auth.hasPermission(UI_GATES.triggerDeploy.permission);
  readonly canRollback = this.auth.hasPermission(UI_GATES.rollbackDeployment.permission);

  constructor(private api: ApiService) {}

  /** A record that never ran has nothing to restart. */
  neverRan(d: any): boolean { return deploymentNeverRan(d); }

  async ngOnInit() {
    try {
      const projects = await firstValueFrom(this.api.getProjects()) as any[];
      // Pushes that started nothing stay out of this list (see a project's history to show them).
      this.deployments = projects.flatMap((p: any) => (p.deployments || [])
        .filter((d: any) => !deploymentNeverRan(d))
        .map((d: any) => ({ ...d, projectName: p.name })));
    } catch { this.deployments = []; }
  }

  async deploy() {
    try {
      const d = await firstValueFrom(this.api.deploy(this.deployDto));
      this.deployments.unshift(d);
      this.lastOperationId = (d as any)?.operationId || null;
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
