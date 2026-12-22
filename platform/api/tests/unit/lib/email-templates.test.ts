/** Plain text + HTML templates: escaping, single-line subjects, links, no secrets. */
import {
  alertEmail, deployFailedEmail, deploySucceededEmail, escapeHtml, inviteEmail, subjectLine, testEmail,
} from '../../../src/lib/email-templates';

describe('email templates', () => {
  it('every template has a subject, a text part and an HTML part', () => {
    const all = [
      testEmail({ to: 'a@example.test', portalUrl: 'https://cairn.example.test' }),
      inviteEmail({ name: 'Ann', signInUrl: 'https://cairn.example.test/login', username: 'ann' }),
      deployFailedEmail({ projectName: 'shop', environment: 'production', error: 'boom' }),
      deploySucceededEmail({ projectName: 'shop', environment: 'production', commitSha: 'abcdef1234' }),
      alertEmail({ headline: '[CRITICAL] Down', facts: [{ name: 'Project', value: 'shop' }] }),
    ];
    for (const e of all) {
      expect(e.subject).toBeTruthy();
      expect(e.subject).not.toMatch(/[\r\n]/);
      expect(e.text.length).toBeGreaterThan(10);
      expect(e.text).not.toMatch(/<[a-z]/i);
      expect(e.html).toMatch(/^<!doctype html>/);
    }
  });

  it('escapes values in HTML and keeps subjects on one line (no header injection)', () => {
    const e = deployFailedEmail({ projectName: 'x\r\nBcc: evil@example.test', environment: '<script>', error: '<img src=x onerror=alert(1)>' });
    expect(e.subject).not.toMatch(/[\r\n]/);
    expect(e.html).not.toContain('<script>');
    expect(e.html).not.toContain('<img');
    expect(e.html).toContain('&lt;img');
    expect(escapeHtml(`"'&`)).toBe('&quot;&#39;&amp;');
    expect(subjectLine('a'.repeat(300)).length).toBeLessThanOrEqual(200);
  });

  it('only http(s) links are rendered', () => {
    const e = testEmail({ to: 'a@example.test', portalUrl: 'javascript:alert(1)' });
    expect(e.html).not.toContain('javascript:');
    expect(e.text).not.toContain('javascript:');
    const ok = deploySucceededEmail({ projectName: 'shop', environment: 'prod', url: 'https://shop.example.test' });
    expect(ok.text).toContain('https://shop.example.test');
    expect(ok.html).toContain('href="https://shop.example.test"');
  });

  it('the invite never contains a password, only the sign-in link and username', () => {
    const e = inviteEmail({ name: 'Ann', invitedBy: 'Bob', signInUrl: 'https://cairn.example.test/login', username: 'ann' });
    expect(e.text).toContain('https://cairn.example.test/login');
    expect(e.text).toContain('ann');
    expect(e.text).toContain('Bob added you');
    expect(e.text.toLowerCase()).not.toMatch(/password:/);
  });

  it('deploy failure includes the error, capped', () => {
    const e = deployFailedEmail({ projectName: 'shop', environment: 'prod', error: 'x'.repeat(5000), deployedBy: 'Ann' });
    expect(e.text).toContain('Started by: Ann');
    expect(e.text.length).toBeLessThan(3000);
  });
});
