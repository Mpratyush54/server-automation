import { SimpleChange } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { ActivatedRoute, convertToParamMap, provideRouter } from '@angular/router';
import { DEFAULT_CONFIGS, draftToBody, timelineBars, SyntheticResultView, SyntheticsComponent } from './synthetics.component';

describe('synthetics editor helpers', () => {
  const base = {
    id: null, name: ' Home ', type: 'http' as const, enabled: true, intervalSeconds: 300, timeoutMs: 10000,
    configText: JSON.stringify(DEFAULT_CONFIGS.http), alertEnabled: true, failureThreshold: 2, severity: 'critical' as const,
    secretNames: ['OLD'], newSecrets: [{ name: 'TOKEN', value: 'abc' }, { name: '', value: 'ignored' }], removedSecrets: ['OLD'],
  };

  it('builds the API body with secret changes only', () => {
    const body = draftToBody(base);
    expect(body['name']).toBe('Home');
    expect(body['config'].url).toBe('https://example.com/');
    expect(body['alertPolicy']).toEqual({ enabled: true, failureThreshold: 2, severity: 'critical' });
    expect(body['secrets']).toEqual({ TOKEN: 'abc', OLD: null });
  });

  it('omits secrets when unchanged and rejects invalid JSON', () => {
    expect(draftToBody({ ...base, newSecrets: [], removedSecrets: [] })['secrets']).toBeUndefined();
    expect(() => draftToBody({ ...base, configText: '{nope' })).toThrowError(/not valid JSON/);
  });

  it('timeline: oldest first, height relative to the slowest run', () => {
    const r = (id: string, latencyMs: number | null, status: 'pass' | 'fail'): SyntheticResultView => ({
      id, status, latencyMs, statusCode: null, error: null, assertions: null, steps: null, sslExpiresAt: null, hasScreenshot: false, startedAt: '2026-11-10T10:00:00Z',
    });
    const bars = timelineBars([r('new', 50, 'pass'), r('mid', null, 'fail'), r('old', 100, 'pass')]);
    expect(bars.map((b) => b.id)).toEqual(['old', 'mid', 'new']);
    expect(bars.map((b) => b.height)).toEqual([100, 100, 50]);
  });
});

describe('SyntheticsComponent ?check= links', () => {
  afterEach(() => TestBed.resetTestingModule());

  it('selects the check the project page passes, also after the page was reused', async () => {
    TestBed.configureTestingModule({
      imports: [SyntheticsComponent],
      providers: [
        provideHttpClient(), provideHttpClientTesting(), provideRouter([]),
        { provide: ActivatedRoute, useValue: { snapshot: { paramMap: convertToParamMap({}), queryParamMap: convertToParamMap({}) } } },
      ],
    });
    const c = TestBed.createComponent(SyntheticsComponent).componentInstance;
    c.projectId = 'p1';
    c.checkId = 'a';
    spyOn(c as any, 'load').and.callFake(async () => { c.checks = [{ id: 'a' }, { id: 'b' }] as any; });
    const select = spyOn(c, 'select').and.callFake(async (chk: any) => { c.selected = chk; });
    await c.ngOnInit();
    expect(select).toHaveBeenCalledWith(jasmine.objectContaining({ id: 'a' }));
    c.checkId = 'b';
    c.ngOnChanges({ checkId: new SimpleChange('a', 'b', false) });
    await Promise.resolve();
    expect(select).toHaveBeenCalledWith(jasmine.objectContaining({ id: 'b' }));
    c.ngOnDestroy();
  });
});
