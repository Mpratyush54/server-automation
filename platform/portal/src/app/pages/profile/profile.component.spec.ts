import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { provideRouter } from '@angular/router';
import { of, throwError } from 'rxjs';
import { ProfileComponent } from './profile.component';
import { ApiService } from '../../services/api.service';
import { AuthService } from '../../services/auth.service';
import { MfaService } from '../../services/mfa.service';

describe('ProfileComponent password change', () => {
  let api: any;

  beforeEach(async () => {
    api = {
      getMe: () => of({ id: 'u1', name: 'Pat', email: 'pat@example.test', role: 'developer', hasPassword: true }),
      setPassword: jasmine.createSpy('setPassword'),
      getNotificationPrefs: () => of({}),
    };
    await TestBed.configureTestingModule({
      imports: [ProfileComponent],
      providers: [
        provideRouter([]), provideHttpClient(), provideHttpClientTesting(),
        { provide: ApiService, useValue: api },
        { provide: AuthService, useValue: jasmine.createSpyObj('AuthService', ['setUser', 'logout']) },
        { provide: MfaService, useValue: { status: () => of({ enabled: false, required: false }) } },
      ],
    }).compileComponents();
  });

  it('shows a wrong current password under the field, not as an ended session', async () => {
    api.setPassword.and.returnValue(throwError(() => ({
      status: 400,
      error: { error: 'Current password is incorrect.', code: 'current_password_incorrect' },
    })));
    const fixture = TestBed.createComponent(ProfileComponent);
    const c = fixture.componentInstance;
    c.me = { ...c.me, hasPassword: true };
    c.currentPassword = 'wrong';
    c.newPassword = 'new-password-1';
    await c.changePassword();
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;
    expect(el.querySelector('[data-testid="current-password-error"]')?.textContent).toContain('That is not your current password.');
    expect(el.querySelector('#pf-current')?.getAttribute('aria-invalid')).toBe('true');
    expect(c.error).toBe('');
  });

  it('clears the field error after a successful change', async () => {
    api.setPassword.and.returnValue(of({ success: true }));
    const fixture = TestBed.createComponent(ProfileComponent);
    const c = fixture.componentInstance;
    c.currentPasswordError = 'old';
    c.currentPassword = 'right';
    c.newPassword = 'new-password-1';
    await c.changePassword();
    expect(c.currentPasswordError).toBe('');
    expect(c.success).toBe('Password updated.');
  });
});
