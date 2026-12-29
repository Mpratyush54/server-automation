import { TestBed } from '@angular/core/testing';
import { HttpErrorResponse } from '@angular/common/http';
import { of, throwError } from 'rxjs';
import { EmailSettingsComponent, formFromConfig, payloadFromForm, sesRegion, EmailPreset } from './email-settings.component';
import { ApiService } from '../../services/api.service';
import { StepUpService } from '../../services/step-up.service';
import { asContract } from '../../testing/fixture';
import type { EmailSettingsDto } from '../../contracts';

const PRESETS: EmailPreset[] = [
  { id: 'ses', label: 'Amazon SES', host: 'email-smtp.us-east-1.amazonaws.com', port: 587, tlsMode: 'starttls', region: true },
  { id: 'sendgrid', label: 'SendGrid', host: 'smtp.sendgrid.net', port: 587, tlsMode: 'starttls' },
];

describe('email settings helpers', () => {
  it('recognises an SES host and its region', () => {
    expect(sesRegion('email-smtp.eu-west-1.amazonaws.com')).toBe('eu-west-1');
    expect(sesRegion('smtp.example.com')).toBeNull();
    const f = formFromConfig({ host: 'email-smtp.eu-west-1.amazonaws.com', port: 587, tlsMode: 'starttls', fromEmail: 'a@b.co', hasPassword: true }, PRESETS);
    expect(f.preset).toBe('ses');
    expect(f.region).toBe('eu-west-1');
    expect(f.password).toBe('');
  });

  it('builds the request: SES host from region, blank password left out', () => {
    const f = formFromConfig({ host: 'smtp.sendgrid.net', port: 587, tlsMode: 'starttls', username: 'apikey', fromEmail: 'a@b.co' }, PRESETS);
    expect(f.preset).toBe('sendgrid');
    expect('password' in payloadFromForm(f)).toBeFalse();
    const ses = { ...f, preset: 'ses', region: 'ap-south-1', password: 'x' };
    expect(payloadFromForm(ses)).toEqual(jasmine.objectContaining({ host: 'email-smtp.ap-south-1.amazonaws.com', password: 'x' }));
  });
});

describe('EmailSettingsComponent', () => {
  let api: jasmine.SpyObj<ApiService>;

  beforeEach(async () => {
    api = jasmine.createSpyObj<ApiService>('ApiService', ['getEmailSettings', 'saveEmailSettings', 'sendTestEmail', 'removeEmailSettings']);
    await TestBed.configureTestingModule({
      imports: [EmailSettingsComponent],
      providers: [
        { provide: ApiService, useValue: api },
        { provide: StepUpService, useValue: { run: (fn: () => Promise<unknown>) => fn() } },
      ],
    }).compileComponents();
  });

  async function render() {
    const f = TestBed.createComponent(EmailSettingsComponent);
    f.detectChanges();
    await f.whenStable();
    f.detectChanges();
    return f.nativeElement as HTMLElement;
  }

  it('shows env-locked settings, status and DNS records', async () => {
    api.getEmailSettings.and.returnValue(of(asContract<EmailSettingsDto>({
      configured: true, source: 'env', editable: false, envVars: ['SMTP_HOST', 'SMTP_PASS'], presets: PRESETS,
      config: { host: 'email-smtp.us-east-1.amazonaws.com', port: 587, tlsMode: 'starttls', fromEmail: 'noreply@example.com', hasPassword: true },
      status: { lastSendAt: '2026-12-01T00:00:00Z', ok: false, error: '535 Authentication failed' },
      dnsRecords: [{ type: 'TXT', name: 'example.com', value: 'v=spf1 include:amazonses.com ~all', purpose: 'SPF', source: 'email' }],
    })));
    const el = await render();
    expect(el.querySelector('[data-testid="email-env"]')?.textContent).toContain('SMTP_HOST');
    expect(el.querySelector('[data-testid="email-status"]')?.textContent).toContain('535 Authentication failed');
    expect(el.querySelector('[data-testid="email-save"]')).toBeNull();
    expect(el.querySelector('[data-testid="email-test"]')).not.toBeNull();
    expect(el.querySelector('[data-testid="email-dns"]')?.textContent).toContain('include:amazonses.com');
  });

  it('asks for the password again under the field when the server changed', async () => {
    api.getEmailSettings.and.returnValue(of(asContract<EmailSettingsDto>({
      configured: true, source: 'database', editable: true, envVars: [], presets: PRESETS,
      config: { host: 'smtp.sendgrid.net', port: 587, tlsMode: 'starttls', username: 'apikey', fromEmail: 'a@b.co', hasPassword: true },
      status: null, dnsRecords: [],
    })));
    api.saveEmailSettings.and.returnValue(throwError(() => new HttpErrorResponse({
      status: 400, error: { error: 'Enter the password again: the server, port or username changed.', code: 'smtp_password_required' },
    })));
    const f = TestBed.createComponent(EmailSettingsComponent);
    f.detectChanges();
    await f.whenStable();
    f.componentInstance.form.host = 'smtp.other.example';
    await f.componentInstance.save();
    f.detectChanges();
    const el = f.nativeElement as HTMLElement;
    const msg = el.querySelector('[data-testid="email-pass-error"]')?.textContent || '';
    expect(msg).toContain('Enter the password again');
    expect(msg).not.toContain('smtp_password_required');
    expect(el.querySelector('#em-pass')?.getAttribute('aria-invalid')).toBe('true');
    expect(f.componentInstance.saving).toBeFalse();
  });
});
