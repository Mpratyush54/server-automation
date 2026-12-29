import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { of } from 'rxjs';
import { ApiService } from '../../services/api.service';
import { AuditLogsComponent, AUDIT_PAGE_SIZE } from './audit-logs.component';

describe('AuditLogsComponent', () => {
  let http: HttpTestingController;

  function setup() {
    TestBed.configureTestingModule({
      imports: [AuditLogsComponent],
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: ApiService, useValue: { getUsers: () => of([{ id: 'u1', name: 'Asha', email: 'asha@example.com' }]) } },
      ],
    });
    http = TestBed.inject(HttpTestingController);
    return TestBed.createComponent(AuditLogsComponent).componentInstance;
  }

  afterEach(() => http.verify());

  it('loads more pages with the cursor from the X-Next-Cursor header', async () => {
    const component = setup();
    await component.loadUsers();

    const first = component.loadAuditLogs();
    const req1 = http.expectOne((r) => r.url === '/api/audit-logs');
    expect(req1.request.params.get('limit')).toBe(String(AUDIT_PAGE_SIZE));
    expect(req1.request.params.has('before')).toBeFalse();
    req1.flush([{ id: 'a1', userId: 'u1', action: 'project.updated', ipAddress: '10.0.0.1', metadata: null }], { headers: { 'X-Next-Cursor': 'c1' } });
    await first;
    expect(component.logs.length).toBe(1);
    expect(component.logs[0].userName).toBe('Asha');
    expect(component.logs[0].ip).toBe('10.0.0.1');
    expect(component.nextCursor).toBe('c1');

    const more = component.loadMore();
    const req2 = http.expectOne((r) => r.url === '/api/audit-logs');
    expect(req2.request.params.get('before')).toBe('c1');
    req2.flush([{ id: 'a2', userId: 'u1', action: 'deploy.started', metadata: null }]);
    await more;
    expect(component.logs.map((l) => l.id)).toEqual(['a1', 'a2']);
    expect(component.nextCursor).toBeNull();

    // Nothing more to load: no request.
    await component.loadMore();
  });

  it('shows an error when the page cannot be loaded', async () => {
    const component = setup();
    const p = component.loadAuditLogs();
    http.expectOne((r) => r.url === '/api/audit-logs').flush({ error: 'boom' }, { status: 500, statusText: 'Server Error' });
    await p;
    expect(component.loadError).not.toBe('');
    expect(component.loading).toBeFalse();
  });
});
