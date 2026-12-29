import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { ActivatedRoute, convertToParamMap } from '@angular/router';
import { PublicStatusComponent, PublicStatusPayload, latencyText, uptimeText } from './public-status.component';

const payload = (over: Partial<PublicStatusPayload> = {}): PublicStatusPayload => ({
  slug: 'acme',
  title: 'Acme status',
  branding: { logoUrl: null, primaryColor: null, accentColor: '#2563eb' },
  generatedAt: '2026-12-01T10:00:00.000Z',
  status: 'operational',
  components: [{
    id: 'c1',
    name: 'Sign-in',
    type: 'http',
    status: 'operational',
    lastCheckedAt: '2026-12-01T09:59:00.000Z',
    uptime: { '24h': 99.5, '7d': 98.25, '30d': 99.9 },
    avgLatencyMs24h: 123.6,
    days: [],
  }, {
    id: 'c2',
    name: 'Never run',
    type: 'http',
    status: 'unknown',
    lastCheckedAt: null,
    uptime: { '24h': null, '7d': null, '30d': null },
    avgLatencyMs24h: null,
    days: [],
  }],
  incidents: [],
  ...over,
});

describe('PublicStatusComponent', () => {
  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [PublicStatusComponent],
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: ActivatedRoute, useValue: { snapshot: { paramMap: convertToParamMap({ slug: 'acme' }) } } },
      ],
    }).compileComponents();
  });

  it('formats uptime and latency, with a dash when there is no data', () => {
    expect(uptimeText(99.5)).toBe('99.5%');
    expect(uptimeText(0)).toBe('0%');
    expect(uptimeText(null)).toBe('—');
    expect(latencyText(123.6)).toBe('124 ms');
    expect(latencyText(null)).toBe('—');
  });

  it('shows the last check, 24h and 7d uptime and average response time of each component', () => {
    const fixture = TestBed.createComponent(PublicStatusComponent);
    fixture.detectChanges();
    fixture.componentInstance.payload = payload();
    fixture.componentInstance.loading = false;
    fixture.detectChanges();

    const stats = Array.from((fixture.nativeElement as HTMLElement).querySelectorAll('.comp-stats'))
      .map((el) => (el.textContent || '').replace(/\s+/g, ' '));
    expect(stats.length).toBe(2);
    expect(stats[0]).toContain('Uptime 24h 99.5%');
    expect(stats[0]).toContain('Uptime 7d 98.25%');
    expect(stats[0]).toContain('Avg response 24h 124 ms');
    expect(stats[0]).not.toContain('Not checked yet');
    expect(stats[1]).toContain('Not checked yet');
    expect(stats[1]).toContain('Uptime 24h —');
    fixture.destroy();
  });

  it('passes the accent colour to the page for the all-operational banner', () => {
    const fixture = TestBed.createComponent(PublicStatusComponent);
    fixture.detectChanges();
    fixture.componentInstance.payload = payload();
    expect(fixture.componentInstance.cssVars()['--sp-accent']).toBe('#2563eb');
    fixture.componentInstance.loading = false;
    fixture.detectChanges();
    const banner = (fixture.nativeElement as HTMLElement).querySelector('.overall');
    expect(banner?.getAttribute('data-status')).toBe('operational');
    fixture.destroy();
  });
});
