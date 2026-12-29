import { Component, Input } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { firstValueFrom } from 'rxjs';
import { ApiService } from '../../services/api.service';
import { errorText } from '../../shared/feedback/feedback.service';
import type { EnvironmentEventDto, PodSummaryDto } from '../../contracts';

type Tab = 'pods' | 'events' | 'logs' | 'variables';

/**
 * What runs in one environment: pods and container states, events, container logs (including
 * the previous container after a crash) and which Secrets and ConfigMaps the app references.
 * Loads only when opened. Never shows values of variables, Secrets or ConfigMaps.
 */
@Component({
  selector: 'app-environment-runtime',
  standalone: true,
  imports: [FormsModule],
  templateUrl: './environment-runtime.component.html',
  styleUrls: ['./project-section-shared.css', './environment-runtime.component.css'],
})
export class EnvironmentRuntimeComponent {
  @Input() projectId = '';
  @Input() environmentId = '';
  open = false;
  tab: Tab = 'pods';
  loading = false;
  error = '';
  deployed = true;

  pods: PodSummaryDto[] = [];
  events: EnvironmentEventDto[] = [];
  warningsOnly = false;
  eventObject = '';
  variables: any = null;

  logPod = '';
  logContainer = '';
  logPrevious = false;
  logs = '';
  logTruncated = false;

  constructor(private api: ApiService) {}

  async toggle(event: Event) {
    this.open = (event.target as HTMLDetailsElement).open;
    if (this.open) await this.load();
  }

  async show(tab: Tab) {
    this.tab = tab;
    await this.load();
  }

  async load() {
    this.loading = true;
    this.error = '';
    try {
      if (this.tab === 'pods') {
        const r = await firstValueFrom(this.api.getEnvironmentPods(this.projectId, this.environmentId));
        this.pods = r.pods || [];
        this.deployed = r.deployed !== false;
      } else if (this.tab === 'events') {
        const r = await firstValueFrom(this.api.getEnvironmentEvents(this.projectId, this.environmentId, { object: this.eventObject || undefined, type: this.warningsOnly ? 'Warning' : undefined }));
        this.events = r.events || [];
        this.deployed = r.deployed !== false;
      } else if (this.tab === 'variables') {
        this.variables = await firstValueFrom(this.api.getEnvironmentVariableStatus(this.projectId, this.environmentId));
        this.deployed = this.variables.deployed !== false;
      } else {
        if (!this.pods.length) this.pods = (await firstValueFrom(this.api.getEnvironmentPods(this.projectId, this.environmentId))).pods || [];
        if (!this.logPod && this.pods.length) this.selectPod(this.pods[0].name);
        if (this.logPod) await this.loadLogs();
      }
    } catch (e: any) {
      this.error = errorText(e, 'Status is unavailable. Try again.');
    } finally { this.loading = false; }
  }

  allContainers(pod: any): any[] { return [...(pod.initContainers || []), ...(pod.containers || [])]; }

  containersOf(podName: string): string[] {
    const pod = this.pods.find(p => p.name === podName);
    return pod ? [...pod.containers, ...pod.initContainers].map((c: any) => c.name) : [];
  }

  selectPod(name: string) {
    this.logPod = name;
    this.logContainer = this.containersOf(name)[0] || '';
    this.logPrevious = false;
  }

  async openLogs(pod: any, container: any, previous = false) {
    this.logPod = pod.name;
    this.logContainer = container.name;
    this.logPrevious = previous;
    this.tab = 'logs';
    await this.load();
  }

  async openEvents(name: string) {
    this.eventObject = name;
    this.tab = 'events';
    await this.load();
  }

  async loadLogs() {
    this.loading = true;
    this.error = '';
    try {
      const r = await firstValueFrom(this.api.getContainerLogs(this.projectId, this.environmentId, this.logPod, { container: this.logContainer, previous: this.logPrevious }));
      this.logs = r.logs || '';
      this.logTruncated = !!r.truncated;
    } catch (e: any) {
      this.logs = '';
      this.error = errorText(e, 'Logs are unavailable. Try again.');
    } finally { this.loading = false; }
  }

  podTone(pod: any): string {
    if (pod.phase === 'Failed' || pod.containers.some((c: any) => c.problem)) return 'status status-down';
    if (pod.phase === 'Running' && pod.ready) return 'status status-ok';
    return 'status status-warn';
  }

  containerText(c: any): string {
    const parts = [c.state];
    if (c.reason) parts.push(c.reason);
    if (c.exitCode != null) parts.push(`exit code ${c.exitCode}`);
    return parts.join(', ');
  }

  refTone(ref: any): string {
    if (ref.problem) return 'status status-down';
    if (ref.exists === true) return 'status status-ok';
    return 'status';
  }

  refText(ref: any): string {
    if (ref.exists === false) return ref.optional ? 'missing (optional)' : 'missing';
    if (ref.missingKeys?.length) return `missing key ${ref.missingKeys.join(', ')}`;
    if (ref.exists === true) return 'present';
    return ref.error || 'unknown until a pod uses it';
  }

  sourceText(v: any): string {
    if (v.source === 'secret') return `Secret ${v.ref}, key ${v.key}`;
    if (v.source === 'configMap') return `ConfigMap ${v.ref}, key ${v.key}`;
    if (v.source === 'field') return 'pod field';
    if (v.source === 'resource') return 'resource field';
    return 'set in the workload';
  }

  when(iso: string | null): string {
    if (!iso) return '';
    const s = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 1000));
    if (s < 60) return `${s}s ago`;
    if (s < 3600) return `${Math.floor(s / 60)}m ago`;
    if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
    return `${Math.floor(s / 86400)}d ago`;
  }
}
