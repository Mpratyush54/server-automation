import { TestBed } from '@angular/core/testing';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { HttpErrorResponse, provideHttpClient } from '@angular/common/http';
import { CicdComponent } from './cicd.component';
import { ApiService } from '../../services/api.service';
import { of, throwError } from 'rxjs';

/** The API answers every template as { content }. */
describe('CicdComponent', () => {
  let apiService: jasmine.SpyObj<ApiService>;

  beforeEach(async () => {
    const spy = jasmine.createSpyObj('ApiService', ['getDockerfile', 'getGitlabCiYml', 'getHelmChart', 'getK8sManifests']);

    await TestBed.configureTestingModule({
      imports: [CicdComponent],
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: ApiService, useValue: spy },
      ],
    }).compileComponents();

    apiService = TestBed.inject(ApiService) as jasmine.SpyObj<ApiService>;
  });

  it('should create', () => {
    const fixture = TestBed.createComponent(CicdComponent);
    expect(fixture.componentInstance).toBeTruthy();
  });

  it('shows the Dockerfile text from content', async () => {
    apiService.getDockerfile.and.returnValue(of({ content: 'FROM node:20' }));
    const fixture = TestBed.createComponent(CicdComponent);
    fixture.componentInstance.stack = 'nodejs';
    await fixture.componentInstance.loadDockerfile();
    expect(fixture.componentInstance.dockerfile).toBe('FROM node:20');
    expect(fixture.componentInstance.loading).toBeFalse();
  });

  it('shows the GitLab CI file text from content', async () => {
    apiService.getGitlabCiYml.and.returnValue(of({ content: '\nstages:\n  - build\n' }));
    const fixture = TestBed.createComponent(CicdComponent);
    fixture.componentInstance.projectName = 'test';
    await fixture.componentInstance.loadGitlabCi();
    expect(fixture.componentInstance.gitlabCi).toBe('stages:\n  - build');
  });

  it('shows the Helm chart and manifests as text, not JSON', async () => {
    apiService.getHelmChart.and.returnValue(of({ content: 'apiVersion: v2\nname: test' }));
    apiService.getK8sManifests.and.returnValue(of({ content: 'kind: Deployment' }));
    const fixture = TestBed.createComponent(CicdComponent);
    fixture.componentInstance.projectName = 'test';
    await fixture.componentInstance.loadHelm();
    await fixture.componentInstance.loadK8s();
    fixture.detectChanges();
    expect(fixture.componentInstance.helm).toBe('apiVersion: v2\nname: test');
    const text = (fixture.nativeElement as HTMLElement).textContent || '';
    expect(text).toContain('kind: Deployment');
    expect(text).not.toContain('"content"');
  });

  it('says why a file could not be generated', async () => {
    apiService.getDockerfile.and.returnValue(throwError(() => new HttpErrorResponse({ status: 500, error: { error: 'Template service is down' } })));
    const fixture = TestBed.createComponent(CicdComponent);
    fixture.componentInstance.projectName = 'test';
    await fixture.componentInstance.loadDockerfile();
    fixture.detectChanges();
    expect(fixture.componentInstance.dockerfile).toBeNull();
    expect(fixture.componentInstance.errors.dockerfile).toBe('Template service is down');
    expect((fixture.nativeElement as HTMLElement).querySelector('[role="alert"]')?.textContent).toContain('Template service is down');
  });
});
