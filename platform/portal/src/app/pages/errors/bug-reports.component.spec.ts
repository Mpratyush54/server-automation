import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { BugReportsComponent } from './bug-reports.component';

describe('BugReportsComponent', () => {
  let http: HttpTestingController;

  function setup() {
    TestBed.configureTestingModule({ imports: [BugReportsComponent], providers: [provideHttpClient(), provideHttpClientTesting()] });
    http = TestBed.inject(HttpTestingController);
    const fixture = TestBed.createComponent(BugReportsComponent);
    fixture.componentInstance.projectId = 'p1';
    return fixture;
  }

  afterEach(() => http.verify());

  it('lists the project bug reports from GET /api/bug-reports', async () => {
    const fixture = setup();
    fixture.componentInstance.ngOnChanges();
    const req = http.expectOne((r) => r.url === '/api/bug-reports');
    expect(req.request.params.get('projectId')).toBe('p1');
    req.flush({ reports: [{ description: 'Checkout crashed', category: 'react-crash', environment: 'production', timestamp: '2026-01-01T00:00:00Z',
      consoleLogs: [{ level: 'error', message: 'boom', stack: 'at x' }] }], total: 1 });
    await fixture.whenStable();
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;
    expect(el.textContent).toContain('Checkout crashed');
    expect(el.textContent).toContain('react-crash');
    expect(el.querySelector('pre')?.textContent).toContain('ERROR boom');
    expect(el.querySelector('[data-testid="bug-reports-empty"]')).toBeNull();
  });

  it('shows an empty state', async () => {
    const fixture = setup();
    fixture.componentInstance.ngOnChanges();
    http.expectOne((r) => r.url === '/api/bug-reports').flush({ reports: [], total: 0 });
    await fixture.whenStable();
    fixture.detectChanges();
    expect((fixture.nativeElement as HTMLElement).querySelector('[data-testid="bug-reports-empty"]')).toBeTruthy();
  });

  it('formats string and object console entries', () => {
    const c = setup().componentInstance;
    expect(c.logLine('plain')).toBe('plain');
    expect(c.logLine({ level: 'warn', message: 'm' })).toBe('WARN m');
    expect(c.logLine(null)).toBe('');
  });
});
