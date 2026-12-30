import { Component } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { Observable, firstValueFrom } from 'rxjs';
import { ApiService } from '../../services/api.service';
import { errorText } from '../../shared/feedback/feedback.service';

type Template = 'dockerfile' | 'gitlabCi' | 'helm' | 'k8s';

@Component({
  selector: 'app-cicd',
  standalone: true,
  imports: [CommonModule, FormsModule],
  templateUrl: './cicd.component.html',
  styleUrl: './cicd.component.css'
})
export class CicdComponent {
  projectName = '';
  stack = 'nodejs';
  dockerfile: string | null = null;
  gitlabCi: string | null = null;
  helm: string | null = null;
  k8s: string | null = null;
  /** Why a file could not be generated, per file. */
  errors: Partial<Record<Template, string>> = {};
  loading = false;

  constructor(private api: ApiService) {}

  /** The API answers every template as { content }; the file text is shown as-is. */
  private async load(which: Template, request: Observable<any>) {
    this.loading = true;
    delete this.errors[which];
    try {
      const r = await firstValueFrom(request);
      const content = typeof r?.content === 'string' ? r.content.trim() : '';
      if (!content) throw new Error('The server returned an empty file.');
      this[which] = content;
    } catch (err: any) {
      this[which] = null;
      this.errors[which] = errorText(err, 'The file could not be generated. Try again.');
    } finally {
      this.loading = false;
    }
  }

  loadDockerfile() { return this.load('dockerfile', this.api.getDockerfile(this.stack)); }
  loadGitlabCi() { return this.load('gitlabCi', this.api.getGitlabCiYml(this.projectName, this.stack)); }
  loadHelm() { return this.load('helm', this.api.getHelmChart(this.projectName, this.stack)); }
  loadK8s() { return this.load('k8s', this.api.getK8sManifests(this.projectName)); }
}
