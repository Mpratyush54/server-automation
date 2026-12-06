/** E-mail DNS records registered with lib/dns-requirements.ts. */
jest.mock('../../../src/lib/email-config', () => {
  const actual = jest.requireActual('../../../src/lib/email-config');
  return { ...actual, resolveEmailConfig: jest.fn(async () => ({ source: 'env', provider: 'custom', host: 'email-smtp.eu-west-1.amazonaws.com', fromEmail: 'noreply@example.test' })) };
});

import { collectDnsRequirements, registerDnsRequirementProvider } from '../../../src/lib/dns-requirements';
import { emailDnsRecords } from '../../../src/lib/email-dns';

describe('email DNS records', () => {
  it('SES: SPF, DKIM from the SES console, custom MAIL FROM and DMARC', () => {
    const r = emailDnsRecords({ source: 'database', provider: 'custom', host: 'email-smtp.eu-west-1.amazonaws.com', fromEmail: 'noreply@Example.test' });
    const spf = r.find((x) => x.type === 'TXT' && x.name === 'example.test')!;
    expect(spf.value).toBe('v=spf1 include:amazonses.com ~all');
    const dkim = r.find((x) => x.type === 'CNAME')!;
    expect(dkim.note).toMatch(/SES console/);
    expect(r.find((x) => x.type === 'MX')).toMatchObject({ name: 'mail.example.test', value: '10 feedback-smtp.eu-west-1.amazonses.com', optional: true });
    expect(r.find((x) => x.name === '_dmarc.example.test')).toMatchObject({ type: 'TXT', optional: true });
    expect(r.every((x) => x.source === 'email' && x.purpose)).toBe(true);
  });

  it('legacy SES rows keep the region in host', () => {
    const r = emailDnsRecords({ source: 'database', provider: 'ses', host: 'ap-south-1', fromEmail: 'a@example.test' });
    expect(r.find((x) => x.type === 'MX')!.value).toBe('10 feedback-smtp.ap-south-1.amazonses.com');
  });

  it('other services: SPF include when known, DKIM guidance, no MAIL FROM', () => {
    const r = emailDnsRecords({ source: 'database', provider: 'custom', host: 'smtp.sendgrid.net', fromEmail: 'a@example.test' });
    expect(r[0].value).toBe('v=spf1 include:sendgrid.net ~all');
    expect(r.find((x) => x.type === 'MX')).toBeUndefined();
    const unknown = emailDnsRecords({ source: 'database', provider: 'custom', host: 'mail.internal.test', fromEmail: 'a@example.test' });
    expect(unknown[0].value).toBe('v=spf1 a mx ~all');
  });

  it('nothing when e-mail is not set up', () => {
    expect(emailDnsRecords(null)).toEqual([]);
  });

  it('is registered as a provider; a failing provider does not hide others', async () => {
    registerDnsRequirementProvider('broken', () => { throw new Error('x'); });
    const all = await collectDnsRequirements({});
    expect(all.some((x) => x.source === 'email' && x.value.includes('amazonses.com'))).toBe(true);
  });
});
