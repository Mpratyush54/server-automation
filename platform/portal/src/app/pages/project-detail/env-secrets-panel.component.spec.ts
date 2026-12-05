import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { EnvSecretsPanelComponent, registrySaveMessage } from './env-secrets-panel.component';

describe('EnvSecretsPanelComponent (registry pull credential)', () => {
  const project = { id: 'p1', environments: [{ id: 'e1', name: 'development' }] };
  let http: HttpTestingController;

  beforeEach(() => {
    TestBed.configureTestingModule({ imports: [EnvSecretsPanelComponent], providers: [provideHttpClient(), provideHttpClientTesting()] });
    http = TestBed.inject(HttpTestingController);
  });
  afterEach(() => http.verify());

  function render(credential: any, canManage = true) {
    const fixture = TestBed.createComponent(EnvSecretsPanelComponent);
    fixture.componentInstance.project = project;
    fixture.componentInstance.canManage = canManage;
    fixture.componentInstance.ngOnChanges({ project: {} as any });
    http.expectOne('/api/projects/p1/registry-credential').flush(credential);
    fixture.detectChanges();
    return fixture;
  }
  const label = (el: HTMLElement, id: string) => el.querySelector(`label[for="${id}"]`)?.textContent?.trim();

  it('labels the token for GitHub Container Registry and offers extra pull-secret names', () => {
    const fixture = render({ configured: false, extraSecretNames: [] });
    const el: HTMLElement = fixture.nativeElement;
    expect(el.querySelector('#set-registry-title')?.textContent).toContain('pull secret');
    expect(label(el, 'registry-token')).toBe('GitHub token (read:packages)');
    expect(label(el, 'registry-extra-names')).toBe('Also create as (optional)');
    fixture.componentInstance.form.registryHost = 'registry.example.com';
    fixture.detectChanges();
    expect(label(el, 'registry-token')).toBe('Registry token (read access)');
  });

  it('saves the extra names, shows where the secret was written and any warnings', () => {
    const fixture = render({ configured: false, extraSecretNames: [] });
    const c = fixture.componentInstance;
    c.form.username = 'octo';
    c.form.token = 'ghp_x';
    c.form.extraNames = 'ghcr-pull';
    c.saveRegistry();
    const req = http.expectOne('/api/projects/p1/registry-credential');
    expect(req.request.method).toBe('PUT');
    expect(req.request.body).toEqual({ registryHost: 'ghcr.io', username: 'octo', token: 'ghp_x', extraSecretNames: 'ghcr-pull' });
    req.flush({
      configured: true, registryHost: 'ghcr.io', username: 'octo', extraSecretNames: ['ghcr-pull'],
      environments: { development: 'created', staging: 'created', production: 'not-deployed' },
      warnings: ['production: a Secret named ghcr-pull already exists and was not created by Cairn, so it was left as it is.'],
    });
    fixture.detectChanges();
    const text = (fixture.nativeElement as HTMLElement).textContent || '';
    expect(text).toContain('Saved and written to development and staging.');
    expect(text).toContain('was not created by Cairn');
    expect(text).toContain('also as');
    expect(c.form.token).toBe('');
  });

  it('lets a saved credential change without retyping the token', () => {
    const fixture = render({ configured: true, registryHost: 'ghcr.io', username: 'octo', extraSecretNames: ['ghcr-pull'] });
    const c = fixture.componentInstance;
    expect(c.form.extraNames).toBe('ghcr-pull');
    expect(c.canSave).toBeTrue();
    c.form.username = '';
    expect(c.canSave).toBeFalse();
  });

  it('summarises per-environment outcomes', () => {
    expect(registrySaveMessage({ development: 'created' })).toBe('Saved and written to development.');
    expect(registrySaveMessage({ a: 'updated', b: 'unchanged', c: 'created' })).toBe('Saved and written to a, b and c.');
    expect(registrySaveMessage({ staging: 'not-deployed' })).toContain('staging: written as soon as');
    expect(registrySaveMessage({ production: 'error' })).toBe('Saved. production: could not be written; check the API logs, then save again.');
    expect(registrySaveMessage(undefined)).toBe('Saved.');
  });
});
