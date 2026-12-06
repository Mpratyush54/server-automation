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

  it('lists hand-made secrets found in the workloads and what replaces each', () => {
    const fixture = render({ configured: true, registryHost: 'ghcr.io', username: 'octo', extraSecretNames: [] });
    const c = fixture.componentInstance;
    c.checkMigration();
    http.expectOne('/api/projects/p1/environments/e1/secret-migration').flush({
      namespace: 'shop-dev', deployed: true, registryHost: 'ghcr.io', command: 'platformctl secrets migrate --dry-run --namespace shop-dev',
      items: [
        { kind: 'registry', secret: 'ghcr-pull', hosts: ['ghcr.io'], workloads: ['Deployment/web'], status: 'adopt', replacement: 'cairn-registry under the name ghcr-pull' },
        { kind: 'sdk', secret: 'app-sdk', keys: ['PLATFORM_SDK_TOKEN'], workloads: ['Deployment/web'], replacement: 'cairn-sdk',
          manifest: ['Deployment/web, container app: secretKeyRef { name: app-sdk, key: PLATFORM_SDK_TOKEN } -> { name: cairn-sdk, key: PLATFORM_SDK_TOKEN }'] },
      ],
      unverified: [{ secret: 'app-env', workloads: ['Deployment/web'] }],
    });
    fixture.detectChanges();
    const el: HTMLElement = fixture.nativeElement;
    const text = el.querySelector('[data-testid="migration-development"]')?.textContent || '';
    expect(text).toContain('ghcr-pull');
    expect(text).toContain('under the same name');
    expect(text).toContain('Use cairn-sdk instead');
    expect(text).toContain('-> { name: cairn-sdk, key: PLATFORM_SDK_TOKEN }');
    expect(text).toContain('app-env');
    expect(text).toContain('platformctl secrets migrate --dry-run --namespace shop-dev');
  });

  it('adopts a pull secret only after a dry run and a confirmation', () => {
    const fixture = render({ configured: true, registryHost: 'ghcr.io', username: 'octo', extraSecretNames: [] });
    const c = fixture.componentInstance;
    c.migration = [{ environmentId: 'e1', environment: 'development', items: [{ kind: 'registry', secret: 'ghcr-pull', hosts: ['ghcr.io'], workloads: ['Deployment/web'], status: 'adopt' }], unverified: [] }];
    c.planAdopt('ghcr-pull');
    const dry = http.expectOne('/api/projects/p1/secret-migration/adopt-aliases');
    expect(dry.request.body).toEqual({ names: ['ghcr-pull'], dryRun: true });
    dry.flush({ dryRun: true, added: ['ghcr-pull'], extraSecretNames: ['ghcr-pull'] });
    expect(c.adoptPlan?.secret).toBe('ghcr-pull');
    c.confirmAdopt();
    const apply = http.expectOne('/api/projects/p1/secret-migration/adopt-aliases');
    expect(apply.request.body).toEqual({ names: ['ghcr-pull'], dryRun: false });
    apply.flush({ dryRun: false, added: ['ghcr-pull'], extraSecretNames: ['ghcr-pull'], pending: [{ environment: 'development', secret: 'ghcr-pull' }],
      next: 'Your own Secret ghcr-pull still exists. On the server run platformctl secrets migrate --dry-run, then platformctl secrets migrate --apply.' });
    expect(c.adoptPlan).toBeNull();
    expect(c.form.extraNames).toBe('ghcr-pull');
    expect(c.migrationMessage).toContain('platformctl secrets migrate --apply');
    expect(c.migration[0].items[0].status).toBe('listed');
  });

  it('says so when nothing is found', () => {
    const fixture = render({ configured: false, extraSecretNames: [] });
    fixture.componentInstance.checkMigration();
    http.expectOne('/api/projects/p1/environments/e1/secret-migration').flush({ deployed: true, items: [], unverified: [] });
    fixture.detectChanges();
    expect((fixture.nativeElement as HTMLElement).querySelector('[data-testid="migration-none"]')).toBeTruthy();
  });

  it('summarises per-environment outcomes', () => {
    expect(registrySaveMessage({ development: 'created' })).toBe('Saved and written to development.');
    expect(registrySaveMessage({ a: 'updated', b: 'unchanged', c: 'created' })).toBe('Saved and written to a, b and c.');
    expect(registrySaveMessage({ staging: 'not-deployed' })).toContain('staging: written as soon as');
    expect(registrySaveMessage({ production: 'error' })).toBe('Saved. production: could not be written; check the API logs, then save again.');
    expect(registrySaveMessage(undefined)).toBe('Saved.');
  });
});
