import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { of, throwError } from 'rxjs';
import { SettingsComponent } from './settings.component';
import { ApiService } from '../../services/api.service';
import { StepUpService } from '../../services/step-up.service';
import { DialogService } from '../../shared/feedback/feedback.service';

describe('SettingsComponent rotate passwords', () => {
  let api: jasmine.SpyObj<ApiService>;

  beforeEach(async () => {
    api = jasmine.createSpyObj<ApiService>('ApiService', ['rotateSecrets', 'listOperations']);
    api.listOperations.and.returnValue(of([{ id: 'op-1' }]) as any);
    await TestBed.configureTestingModule({
      imports: [SettingsComponent],
      providers: [
        provideRouter([]), provideHttpClient(), provideHttpClientTesting(),
        { provide: ApiService, useValue: api },
        { provide: StepUpService, useValue: { run: (fn: () => Promise<unknown>) => fn() } },
      ],
    }).compileComponents();
  });

  function create() {
    const c = TestBed.createComponent(SettingsComponent).componentInstance;
    c.rotateConfirm = 'ROTATE';
    return c;
  }

  it('explains how to read the new admin password when the answer is lost', async () => {
    api.rotateSecrets.and.returnValue(throwError(() => ({ status: 502, message: 'Bad Gateway' })) as any);
    const c = create();
    await c.rotateSecrets();
    expect(c.rotateAnswerLost).toBeTrue();
    expect(c.rotateValues).toBeNull();
  });

  it('does not show the recovery note when the API refused the request', async () => {
    api.rotateSecrets.and.returnValue(throwError(() => ({ status: 409 })) as any);
    const c = create();
    await c.rotateSecrets();
    expect(c.rotateAnswerLost).toBeFalse();
    expect(c.rotateError).toContain('already in progress');
  });

  it('shows the new values when the answer arrives', async () => {
    api.rotateSecrets.and.returnValue(of({ values: { ADMIN_PASSWORD: 'x' }, results: [], operationId: 'op-2' }) as any);
    const c = create();
    await c.rotateSecrets();
    expect(c.rotateAnswerLost).toBeFalse();
    expect(c.rotateValues).toEqual({ ADMIN_PASSWORD: 'x' });
    expect(c.rotationOperationId).toBe('op-2');
  });
});

describe('SettingsComponent recovery backups', () => {
  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [SettingsComponent],
      providers: [
        provideRouter([]), provideHttpClient(), provideHttpClientTesting(),
        { provide: ApiService, useValue: jasmine.createSpyObj<ApiService>('ApiService', ['getBackupStatus']) },
        { provide: StepUpService, useValue: { run: (fn: () => Promise<unknown>) => fn() } },
      ],
    }).compileComponents();
  });

  async function render(items: any[]) {
    const fixture = TestBed.createComponent(SettingsComponent);
    const c = fixture.componentInstance;
    fixture.detectChanges();
    await fixture.whenStable();
    c.isDevOps = true;
    c.activeTab = 'security';
    c.backupStatus = items;
    fixture.detectChanges();
    return Array.from((fixture.nativeElement as HTMLElement).querySelectorAll('[data-testid="backup-size"]'))
      .map((el) => (el.textContent || '').replace(/\s+/g, ' ').trim());
  }

  it('shows the size when it is known and hides it instead of "0 B" when it is not', async () => {
    const at = '2026-11-18T03:00:00Z';
    const sizes = await render([
      { operation: 'backup', status: { success: true, finishedAt: at, durationSeconds: 42, bytes: 2_500_000 } },
      { operation: 'restore-test', status: { success: true, finishedAt: at, durationSeconds: 9, bytes: 0 } },
    ]);
    expect(sizes[0]).toBe('2.5 MB in 42 s');
    expect(sizes[1]).toBe('9 s');
    expect(sizes.join(' ')).not.toContain('0 B');
  });

  async function renderOverview(items: any[], overview: any) {
    const fixture = TestBed.createComponent(SettingsComponent);
    const c = fixture.componentInstance;
    fixture.detectChanges();
    await fixture.whenStable();
    c.isDevOps = true;
    c.activeTab = 'security';
    c.backupStatus = items;
    c.backupOverview = overview;
    c.backupError = '';
    fixture.detectChanges();
    return fixture.nativeElement as HTMLElement;
  }
  const text = (el: Element | null) => (el?.textContent || '').replace(/\s+/g, ' ').trim();

  it('lists recent backups and flags a nightly job that stopped', async () => {
    const old = new Date(Date.now() - 5 * 86_400_000 - 3_600_000).toISOString();
    const el = await renderOverview(
      [{ operation: 'backup', status: { success: true, finishedAt: old, durationSeconds: 5, bytes: 10 } }, { operation: 'restore-test', status: null }],
      { storage: { localOnly: false, target: null }, postgres: null, lastFullBackupAt: old, nightlyScheduled: true,
        history: [{ id: 'b2', success: false, finishedAt: old, durationSeconds: 3, bytes: 0 }, { id: 'b1', success: true, finishedAt: old, durationSeconds: 5, bytes: 2_000_000 }] });
    expect(text(el.querySelector('[data-testid="backup-stale"]'))).toContain('No backup in the last 5 days.');
    const rows = el.querySelectorAll('[data-testid="backup-history"] li');
    expect(rows.length).toBe(2);
    expect(text(rows[0])).toContain('Failed');
    expect(text(rows[1])).toContain('2.0 MB in 5 s');
    expect(text(el.querySelector('[data-testid="restore-test-hint"]'))).toContain('sudo platformctl backup restore-test < identity.txt');
  });

  it('does not flag a fresh backup, a recent restore test, or an older status without history', async () => {
    const now = new Date().toISOString();
    const el = await renderOverview(
      [{ operation: 'backup', status: { success: true, finishedAt: now, durationSeconds: 5, bytes: 10 } }, { operation: 'restore-test', status: { success: true, finishedAt: now, durationSeconds: 5, bytes: 0 } }],
      { storage: { localOnly: false, target: null }, postgres: null, lastFullBackupAt: now, nightlyScheduled: true });
    expect(el.querySelector('[data-testid="backup-stale"]')).toBeNull();
    expect(el.querySelector('[data-testid="restore-test-hint"]')).toBeNull();
    expect(el.querySelector('[data-testid="backup-history"]')).toBeNull();
  });

  it('no longer claims a nightly restore test in the empty state', async () => {
    const el = await renderOverview([], null);
    expect(text(el)).not.toContain('tests a restore');
    expect(text(el)).toContain('A restore test runs only when you start one.');
  });
});

describe('SettingsComponent remove saved secrets', () => {
  let api: jasmine.SpyObj<ApiService>;
  let confirmed: boolean;

  beforeEach(async () => {
    confirmed = true;
    api = jasmine.createSpyObj<ApiService>('ApiService', ['saveIntegrations', 'getIntegrations']);
    api.saveIntegrations.and.returnValue(of({ ok: true }) as any);
    api.getIntegrations.and.returnValue(of({ githubToken: { set: false, hint: '' } }) as any);
    await TestBed.configureTestingModule({
      imports: [SettingsComponent],
      providers: [
        provideRouter([]), provideHttpClient(), provideHttpClientTesting(),
        { provide: ApiService, useValue: api },
        { provide: StepUpService, useValue: { run: (fn: () => Promise<unknown>) => fn() } },
        { provide: DialogService, useValue: { confirm: () => Promise.resolve(confirmed) } },
      ],
    }).compileComponents();
  });

  it('sends null for the removed token after confirmation', async () => {
    const c = TestBed.createComponent(SettingsComponent).componentInstance;
    await c.removeSecret('githubToken', 'GitHub token');
    expect(api.saveIntegrations).toHaveBeenCalledWith({ githubToken: null });
    expect(c.saveMessage).toBe('GitHub token removed.');
  });

  it('does nothing when the dialog is cancelled', async () => {
    confirmed = false;
    const c = TestBed.createComponent(SettingsComponent).componentInstance;
    await c.removeSecret('clickupToken', 'ClickUp token');
    expect(api.saveIntegrations).not.toHaveBeenCalled();
  });
});

describe('SettingsComponent for tech leads (integrations are DevOps only)', () => {
  let api: jasmine.SpyObj<ApiService>;

  beforeEach(async () => {
    localStorage.setItem('plat_user_profile', JSON.stringify({ id: 'u1', role: 'tech_lead' }));
    api = jasmine.createSpyObj<ApiService>('ApiService', ['getIntegrations', 'getClusterCapacity']);
    api.getClusterCapacity.and.returnValue(of({}) as any);
    await TestBed.configureTestingModule({
      imports: [SettingsComponent],
      providers: [
        provideRouter([]), provideHttpClient(), provideHttpClientTesting(),
        { provide: ApiService, useValue: api },
        { provide: StepUpService, useValue: { run: (fn: () => Promise<unknown>) => fn() } },
      ],
    }).compileComponents();
  });

  afterEach(() => localStorage.removeItem('plat_user_profile'));

  it('opens a tab they can use and does not load the integrations', async () => {
    const fixture = TestBed.createComponent(SettingsComponent);
    fixture.detectChanges();
    await fixture.whenStable();
    expect(fixture.componentInstance.activeTab).toBe('capacity');
    expect(api.getIntegrations).not.toHaveBeenCalled();
  });

  it('hides the token editors on Git linking and says who can change them', async () => {
    const fixture = TestBed.createComponent(SettingsComponent);
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.componentInstance.activeTab = 'integrations';
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;
    expect(el.querySelector('#st-gh-token')).toBeNull();
    expect(el.querySelector('#st-gl-token')).toBeNull();
    expect(el.querySelector('#st-cu-token')).toBeNull();
    expect(el.querySelector('#st-cu-list')?.hasAttribute('readonly')).toBeTrue();
    expect(el.querySelector('[data-testid="integrations-readonly"]')?.textContent).toContain('Ask a DevOps user to change these.');
    expect(el.textContent).not.toContain('Save');
  });
});
