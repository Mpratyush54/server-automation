import { HttpErrorResponse } from '@angular/common/http';
import { ERROR_MESSAGES, describeApiError, isErrorCode } from './error-messages';
import { errorText } from './feedback/feedback.service';

describe('describeApiError', () => {
  const http = (status: number, error: any) => new HttpErrorResponse({ status, error, url: '/api/x' });

  it('turns a code in `error` into a sentence with the step-up action', () => {
    const d = describeApiError(http(401, { error: 'step_up_required', message: 'Confirm with your authenticator app (POST /api/auth/mfa/step-up), then retry.' }));
    expect(d.code).toBe('step_up_required');
    expect(d.text).toBe("Confirm it's you to continue.");
    expect(d.action).toBe('step-up');
  });

  it('uses the map for a code in `code` even when the server sent a sentence', () => {
    const d = describeApiError(http(409, { error: 'A backup key exists', code: 'BACKUP_KEY_EXISTS' }));
    expect(d.text).toBe(ERROR_MESSAGES['BACKUP_KEY_EXISTS'].message);
  });

  it('keeps the server sentence for codes that carry specifics', () => {
    const d = describeApiError(http(409, { error: 'Host shop.example.com is used by production of Shop', code: 'host_conflict' }));
    expect(d.text).toBe('Host shop.example.com is used by production of Shop');
    const h = describeApiError(http(403, { error: 'Portal actions on the server are off. Run the command on the server instead.', code: 'host_operations_disabled' }));
    expect(h.action).toEqual({ label: 'Open settings', link: '/settings' });
  });

  it('never shows a bare unknown code', () => {
    expect(describeApiError(http(400, { error: 'brand_new_code' }), 'Could not save.').text).toBe('Could not save.');
    expect(describeApiError(http(400, { error: 'brand_new_code', message: 'Readable reason.' })).text).toBe('Readable reason.');
    expect(describeApiError('SOME_CODE', 'Fallback.').text).toBe('Fallback.');
  });

  it('ignores Angular\'s generic "Http failure response" text', () => {
    expect(describeApiError(http(500, null), 'The command was not started.').text).toBe('The command was not started.');
    expect(describeApiError(http(502, '<html>Bad gateway</html>'), 'Try again.').text).toBe('Try again.');
  });

  it('shows a plain server sentence and plain Error messages', () => {
    expect(describeApiError(http(400, { error: 'Name is required' })).text).toBe('Name is required');
    expect(describeApiError(new Error('Network down'), 'x').text).toBe('Network down');
  });

  it('errorText uses the same rules', () => {
    expect(errorText(http(401, { error: 'step_up_required' }))).toBe("Confirm it's you to continue.");
    expect(errorText(http(500, null), 'Save failed')).toBe('Save failed');
  });

  it('every map key is a code and every message is a sentence', () => {
    for (const [code, entry] of Object.entries(ERROR_MESSAGES)) {
      expect(isErrorCode(code)).withContext(code).toBeTrue();
      expect(entry.message).withContext(code).toMatch(/^[A-Z].*\.$/);
    }
  });
});
