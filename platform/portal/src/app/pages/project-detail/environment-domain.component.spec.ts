import { TestBed } from '@angular/core/testing';
import { of, throwError } from 'rxjs';
import { EnvironmentDomainComponent, certificateText } from './environment-domain.component';
import { ApiService } from '../../services/api.service';

const notReady = {
  checked: true, ok: false, checkedAt: '2026-12-06T10:00:00Z', expected: { ips: ['203.0.113.10'], hostnames: [] },
  rows: [{ host: 'app.shop.dev', label: 'production', expected: ['203.0.113.10'], found: [], status: 'missing' }],
};

describe('EnvironmentDomainComponent', () => {
  let api: jasmine.SpyObj<ApiService>;

  beforeEach(async () => {
    api = jasmine.createSpyObj<ApiService>('ApiService', ['setEnvironmentDomain', 'getEnvironmentCertificates']);
    api.getEnvironmentCertificates.and.returnValue(of({ host: 'app.shop.dev', certificates: [] }) as any);
    await TestBed.configureTestingModule({ imports: [EnvironmentDomainComponent], providers: [{ provide: ApiService, useValue: api }] }).compileComponents();
  });

  function create() {
    const c = TestBed.createComponent(EnvironmentDomainComponent).componentInstance;
    c.projectId = 'p1';
    c.env = { id: 'prod', name: 'production', namespace: 'shop-prod', domain: 'shop-prod.shop.dev', customDomain: null };
    c.projectDomain = 'shop.dev';
    c.canEdit = true;
    return c;
  }

  it('shows the DNS table when DNS is not ready, then saves anyway on request', async () => {
    const c = create();
    c.value = 'app.shop.dev';
    api.setEnvironmentDomain.and.returnValue(throwError(() => ({ status: 409, error: { code: 'dns_not_ready', error: 'DNS for app.shop.dev does not point to this server yet.', dns: notReady } })) as any);
    await c.save(false);
    expect(c.pending?.rows[0].status).toBe('missing');
    expect(c.env.customDomain).toBeNull();

    api.setEnvironmentDomain.and.returnValue(of({ id: 'prod', customDomain: 'app.shop.dev', domain: 'app.shop.dev', ingress: 'updated' }) as any);
    await c.save(true);
    expect(api.setEnvironmentDomain).toHaveBeenCalledWith('p1', 'prod', 'app.shop.dev', true);
    expect(c.pending).toBeNull();
    expect(c.env.domain).toBe('app.shop.dev');
    expect(c.message).toContain('now answers at app.shop.dev');
  });

  it('shows a host conflict as an error', async () => {
    const c = create();
    c.value = 'app.shop.dev';
    api.setEnvironmentDomain.and.returnValue(throwError(() => ({ status: 409, error: { code: 'host_conflict', error: 'Host app.shop.dev is already used.' } })) as any);
    await c.save(false);
    expect(c.error).toBe('Host app.shop.dev is already used.');
    expect(c.pending).toBeNull();
  });

  it('names the default address and explains certificates in plain words', () => {
    const c = create();
    expect(c.defaultHost).toBe('shop-prod.shop.dev');
    expect(certificateText({ host: 'a', state: 'ready' })).toBe('Valid');
    expect(certificateText({ host: 'a', state: 'pending', dns: { status: 'wrong', expected: ['203.0.113.10'], found: ['198.51.100.1'] } }))
      .toContain('DNS points to 198.51.100.1');
    expect(certificateText({ host: 'a', state: 'pending', challenge: { reason: 'Waiting for HTTP-01 challenge propagation' } }))
      .toBe('Waiting for HTTP-01 challenge propagation');
  });
});
