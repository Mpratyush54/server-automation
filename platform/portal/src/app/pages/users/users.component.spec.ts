import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { provideRouter } from '@angular/router';
import { of } from 'rxjs';
import { UsersComponent } from './users.component';
import { ApiService } from '../../services/api.service';
import { AuthService } from '../../services/auth.service';

/** Mirrors checkRoleGrant: only admins grant the admin role or change and delete admin accounts. */
describe('UsersComponent role limits', () => {
  const people = [
    { id: 'a1', name: 'Ada', email: 'ada@example.test', role: 'admin', isActive: true },
    { id: 'd1', name: 'Dev', email: 'dev@example.test', role: 'developer', isActive: true },
  ];

  async function render(role: string) {
    const auth = {
      canManageUsers: () => role === 'admin' || role === 'devops',
      isAdmin: () => role === 'admin',
    };
    await TestBed.configureTestingModule({
      imports: [UsersComponent],
      providers: [
        provideRouter([]), provideHttpClient(), provideHttpClientTesting(),
        { provide: ApiService, useValue: { getUsers: () => of(people) } },
        { provide: AuthService, useValue: auth },
      ],
    }).compileComponents();
    const fixture = TestBed.createComponent(UsersComponent);
    await fixture.componentInstance.ngOnInit();
    fixture.detectChanges();
    return fixture;
  }

  function rowFor(el: HTMLElement, email: string): HTMLElement {
    return Array.from(el.querySelectorAll('tbody tr')).find((r) => r.textContent?.includes(email)) as HTMLElement;
  }

  it('devops: no Edit or Delete on an admin row, and no admin option in the form', async () => {
    const fixture = await render('devops');
    const el = fixture.nativeElement as HTMLElement;
    expect(rowFor(el, 'ada@example.test').querySelector('button')).toBeNull();
    expect(rowFor(el, 'dev@example.test').textContent).toContain('Edit');
    fixture.componentInstance.openCreateModal();
    fixture.detectChanges();
    const options = Array.from(el.querySelectorAll('#us-role option')).map((o) => (o as HTMLOptionElement).value);
    expect(options).not.toContain('admin');
    expect(options).toContain('devops');
  });

  it('admin: can edit admins and grant the admin role', async () => {
    const fixture = await render('admin');
    const el = fixture.nativeElement as HTMLElement;
    expect(rowFor(el, 'ada@example.test').textContent).toContain('Edit');
    fixture.componentInstance.openCreateModal();
    fixture.detectChanges();
    const options = Array.from(el.querySelectorAll('#us-role option')).map((o) => (o as HTMLOptionElement).value);
    expect(options).toContain('admin');
  });

  it('tech lead: sees the list read-only', async () => {
    const fixture = await render('tech_lead');
    const el = fixture.nativeElement as HTMLElement;
    expect(el.textContent).toContain('ada@example.test');
    expect(el.querySelectorAll('tbody button').length).toBe(0);
    expect(el.textContent).not.toContain('New user');
  });
});
