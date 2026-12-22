import { TestBed } from '@angular/core/testing';
import { of, throwError } from 'rxjs';
import { DnsRecordsComponent, Checklist, checklistSummary, recordStatusLabel } from './dns-records.component';
import { ApiService } from '../../services/api.service';

const list: Checklist = {
  checkedAt: '2026-12-06T10:00:00Z',
  dnsChecked: true,
  targets: { ips: ['203.0.113.10'], hostnames: [] },
  sections: [
    { id: 'apps', label: 'Apps', records: [
      { id: 'env-1', name: 'app.shop.dev', type: 'A', value: '203.0.113.10', status: 'ok', found: ['203.0.113.10'], expected: ['203.0.113.10'] },
      { id: 'env-2', name: 'dev.shop.dev', type: 'A', value: '203.0.113.10', status: 'wrong', found: ['198.51.100.1'], expected: ['203.0.113.10'] },
    ] },
    { id: 'email', label: 'Email sending', records: [
      { id: 'email-dkim', name: '<token>._domainkey.shop.dev', type: 'CNAME', value: '<token>.dkim.amazonses.com', status: 'manual', found: [], expected: [] },
    ] },
    { id: 'backups', label: 'Backups', records: [
      { id: 'backup-destination', name: 'backups (s3.amazonaws.com)', type: 'CHECK', value: 'test object', status: 'error', found: [], expected: [], checkNote: 'Access denied.' },
    ] },
  ],
};

describe('DnsRecordsComponent', () => {
  let api: jasmine.SpyObj<ApiService>;

  beforeEach(async () => {
    api = jasmine.createSpyObj<ApiService>('ApiService', ['getDnsRecords', 'recheckDnsRecords']);
    api.getDnsRecords.and.returnValue(of(list) as any);
    api.recheckDnsRecords.and.returnValue(of({ ...list, checkedAt: '2026-12-06T11:00:00Z' }) as any);
    await TestBed.configureTestingModule({ imports: [DnsRecordsComponent], providers: [{ provide: ApiService, useValue: api }] }).compileComponents();
  });

  it('shows every section with its rows and the last check time', async () => {
    const fixture = TestBed.createComponent(DnsRecordsComponent);
    await fixture.componentInstance.ngOnInit();
    fixture.detectChanges();
    const text = fixture.nativeElement.textContent as string;
    expect(text).toContain('Records to add');
    expect(text).toContain('app.shop.dev');
    expect(text).toContain('Wrong value');
    expect(text).toContain('Now: 198.51.100.1');
    expect(text).toContain('Check by hand');
    expect(text).toContain('Unreachable');
    expect(text).toContain('Access denied.');
    expect(text).toContain('2 to fix.');
  });

  it('checks again on request', async () => {
    const c = TestBed.createComponent(DnsRecordsComponent).componentInstance;
    await c.ngOnInit();
    await c.recheck();
    expect(api.recheckDnsRecords).toHaveBeenCalled();
    expect(c.list?.checkedAt).toBe('2026-12-06T11:00:00Z');
  });

  it('shows the error when the check fails', async () => {
    api.getDnsRecords.and.returnValue(throwError(() => ({ error: { error: 'Could not check the DNS records' } })) as any);
    const c = TestBed.createComponent(DnsRecordsComponent).componentInstance;
    await c.ngOnInit();
    expect(c.error).toBe('Could not check the DNS records');
  });

  it('summarises and labels rows', () => {
    expect(checklistSummary(list)).toEqual({ ok: 1, todo: 2, manual: 1 });
    expect(recordStatusLabel({ type: 'CHECK', status: 'ok' })).toBe('Reachable');
    expect(recordStatusLabel({ type: 'TXT', status: 'missing' })).toBe('Missing');
  });
});
