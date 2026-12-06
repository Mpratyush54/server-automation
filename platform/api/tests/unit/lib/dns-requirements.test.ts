/**
 * "Records to add": providers list the records, the checklist checks each one live (mocked DNS).
 */
jest.mock('@kubernetes/client-node', () => ({ KubeConfig: class {}, NetworkingV1Api: class {}, CoreV1Api: class {} }));
jest.mock('../../../src/config/database', () => ({ getDb: jest.fn() }));

import { DnsLookup, LookupResult, DNS_OFFLINE_NOTE } from '../../../src/lib/dns-check';
import {
  DnsRequirementProvider, buildChecklist, checkRecord, dnsRequirementProviders, ingressRecordValue, registerDnsRequirementProvider, unregisterDnsRequirementProvider,
} from '../../../src/lib/dns-requirements';
import { appRecords, platformRecords, registerBuiltinDnsRequirementProviders } from '../../../src/lib/dns-requirement-providers';
import { emailDnsProvider, emailDnsRecords, sesRegion } from '../../../src/lib/email-dns';

type Zone = Record<string, Partial<Record<'A' | 'AAAA' | 'CNAME' | 'TXT' | 'MX', string[]>>>;
function zoneLookup(zone: Zone): DnsLookup {
  return async (name, type): Promise<LookupResult> => {
    const entry = zone[name];
    if (!entry) return { status: 'nxdomain', answers: [] };
    const data = entry[type] || [];
    return { status: data.length ? 'ok' : 'nodata', answers: data.map((d) => ({ type, data: d })) };
  };
}
const targets = { ips: ['203.0.113.10'], hostnames: [] as string[] };
const ctx = { targets };

describe('checkRecord', () => {
  const lookup = zoneLookup({
    'app.shop.dev': { A: ['203.0.113.10'] },
    'shop.dev': { TXT: ['v=spf1 include:amazonses.com ~all'], MX: ['inbound.shop.dev'] },
    '_dmarc.shop.dev': { TXT: ['v=DMARC1; p=none'] },
    'old.shop.dev': { CNAME: ['elsewhere.net'] },
  });

  it('checks ingress, TXT, MX and CNAME rows', async () => {
    expect((await checkRecord({ id: 'a', name: 'app.shop.dev', type: 'A', value: '203.0.113.10', match: { kind: 'ingress' } }, ctx, lookup)).status).toBe('ok');
    expect((await checkRecord({ id: 'spf', name: 'shop.dev', type: 'TXT', value: '', match: { kind: 'txt-contains', value: 'include:amazonses.com' } }, ctx, lookup)).status).toBe('ok');
    expect((await checkRecord({ id: 'dmarc', name: '_dmarc.shop.dev', type: 'TXT', value: '', match: { kind: 'txt-prefix', value: 'v=dmarc1' } }, ctx, lookup)).status).toBe('ok');
    expect((await checkRecord({ id: 'mx', name: 'shop.dev', type: 'MX', value: '', match: { kind: 'mx', value: 'inbound.shop.dev.' } }, ctx, lookup)).status).toBe('ok');
    const wrong = await checkRecord({ id: 'c', name: 'old.shop.dev', type: 'CNAME', value: 'lb.net', match: { kind: 'cname', value: 'lb.net' } }, ctx, lookup);
    expect(wrong).toEqual(expect.objectContaining({ status: 'wrong', found: ['elsewhere.net'], expected: ['lb.net'] }));
    const missing = await checkRecord({ id: 'm', name: 'none.shop.dev', type: 'TXT', value: 'x', match: { kind: 'txt-prefix', value: 'v=spf1' } }, ctx, lookup);
    expect(missing.status).toBe('missing');
    expect(missing).not.toHaveProperty('match');
  });

  it('runs custom checks and leaves manual rows unchecked', async () => {
    const custom = await checkRecord({ id: 'b', name: 'bucket', type: 'CHECK', value: '', match: { kind: 'custom', run: async () => ({ ok: false, note: 'Access denied.' }) } }, ctx, lookup);
    expect(custom).toEqual(expect.objectContaining({ status: 'error', checkNote: 'Access denied.' }));
    const thrown = await checkRecord({ id: 'b', name: 'bucket', type: 'CHECK', value: '', match: { kind: 'custom', run: async () => { throw new Error('boom'); } } }, ctx, lookup);
    expect(thrown.status).toBe('error');
    expect((await checkRecord({ id: 'd', name: 'x', type: 'CNAME', value: '', match: { kind: 'manual' } }, ctx, lookup)).status).toBe('manual');
  });
});

describe('buildChecklist', () => {
  const providers: DnsRequirementProvider[] = [
    { id: 'later', label: 'Later', order: 50, records: async () => [{ id: 'l', name: 'later.shop.dev', type: 'A', value: '', match: { kind: 'ingress' } }] },
    { id: 'empty', label: 'Empty', records: async () => [] },
    { id: 'broken', label: 'Broken', records: async () => { throw new Error('no database'); } },
  ];

  it('lists each provider with checked rows, skips empty sections and reports broken ones', async () => {
    const list = await buildChecklist({ providers, targets, env: {}, lookup: zoneLookup({ 'later.shop.dev': { A: ['203.0.113.10'] } }) });
    expect(list.dnsChecked).toBe(true);
    expect(list.sections.map((s) => [s.id, s.records.map((r) => r.status), s.error])).toEqual([
      ['later', ['ok'], undefined],
      ['broken', [], 'no database'],
    ]);
    expect(Date.parse(list.checkedAt)).not.toBeNaN();
  });

  it('notes an offline install and keeps the rows to copy', async () => {
    const list = await buildChecklist({ providers: [providers[0]], targets, env: {}, lookup: async () => ({ status: 'unreachable', answers: [] }) });
    expect(list.dnsChecked).toBe(false);
    expect(list.note).toBe(DNS_OFFLINE_NOTE);
    expect(list.sections[0].records[0]).toEqual(expect.objectContaining({ name: 'later.shop.dev', status: 'unreachable' }));
  });

  it('uses the email settings provider (lib/email-dns.ts) as the one email section', () => {
    registerBuiltinDnsRequirementProviders();
    expect(dnsRequirementProviders().find((p) => p.id === 'email')).toBe(emailDnsProvider);
  });

  it('registers providers by id, in order, and keeps one another feature registered first', () => {
    const email: DnsRequirementProvider = { id: 'email', label: 'Email (settings)', order: 30, records: async () => [] };
    registerDnsRequirementProvider(email);
    registerBuiltinDnsRequirementProviders();
    const ids = dnsRequirementProviders().map((p) => p.id);
    expect(ids).toEqual(['apps', 'platform', 'email', 'backups']);
    expect(dnsRequirementProviders().find((p) => p.id === 'email')).toBe(email);
    unregisterDnsRequirementProvider('email');
    expect(dnsRequirementProviders().map((p) => p.id)).not.toContain('email');
  });
});

describe('built-in records', () => {
  it('asks app hosts to point at the ingress, custom domains included, without previews or repeats', () => {
    const rows = appRecords([
      { id: '1', name: 'production', domain: 'app.shop.dev', customDomain: 'app.shop.dev', projectName: 'shop' },
      { id: '2', name: 'development', domain: 'shop-dev.203-0-113-10.sslip.io', customDomain: null, projectName: 'shop' },
      { id: '3', name: 'preview', domain: 'pr-1.preview.shop.dev', customDomain: null, projectName: 'shop' },
      { id: '4', name: 'staging', domain: 'app.shop.dev', customDomain: null, projectName: 'other' },
    ], ctx);
    expect(rows.map((r) => [r.name, r.type, r.value, r.label])).toEqual([
      ['app.shop.dev', 'A', '203.0.113.10', 'shop · production (custom domain)'],
      ['shop-dev.203-0-113-10.sslip.io', 'A', '203.0.113.10', 'shop · development'],
    ]);
    expect(rows[1].note).toContain('Works without DNS');
  });

  it('lists the portal host once, and a separate API host', () => {
    expect(platformRecords({ DOMAIN: 'cairn.shop.dev', API_PUBLIC_URL: 'https://cairn.shop.dev' }, ctx).map((r) => r.name)).toEqual(['cairn.shop.dev']);
    expect(platformRecords({ DOMAIN: 'cairn.shop.dev', API_PUBLIC_URL: 'https://api.shop.dev/' }, ctx).map((r) => r.name)).toEqual(['cairn.shop.dev', 'api.shop.dev']);
    expect(platformRecords({}, ctx)).toEqual([]);
  });

  it('uses a CNAME to a load balancer hostname when that is all there is', () => {
    expect(ingressRecordValue({ ips: [], hostnames: ['lb.example.net'] })).toEqual({ type: 'CNAME', value: 'lb.example.net' });
    expect(ingressRecordValue({ ips: ['2001:db8::1'], hostnames: [] })).toEqual({ type: 'AAAA', value: '2001:db8::1' });
  });

  it('derives SES email records from the email settings, checked when SES_MAIL_FROM_DOMAIN is set', () => {
    expect(sesRegion('email-smtp.eu-west-1.amazonaws.com')).toBe('eu-west-1');
    expect(sesRegion('email-smtp-fips.us-east-1.amazonaws.com')).toBe('us-east-1');
    const rows = emailDnsRecords({ provider: 'custom', host: 'email-smtp.eu-west-1.amazonaws.com', fromEmail: 'no-reply@Shop.dev' }, { SES_MAIL_FROM_DOMAIN: 'mail.shop.dev' });
    expect(rows.map((r) => [r.id, r.name, r.type, r.match.kind])).toEqual([
      ['email-spf', 'shop.dev', 'TXT', 'txt-contains'],
      ['email-dkim', '<token>._domainkey.shop.dev', 'CNAME', 'manual'],
      ['email-mailfrom-mx', 'mail.shop.dev', 'MX', 'mx'],
      ['email-mailfrom-spf', 'mail.shop.dev', 'TXT', 'txt-contains'],
      ['email-dmarc', '_dmarc.shop.dev', 'TXT', 'txt-prefix'],
    ]);
    expect(rows[2].value).toBe('10 feedback-smtp.eu-west-1.amazonses.com');
    expect(rows[2].optional).toBeUndefined();
  });

  it('checks the email rows through public DNS', async () => {
    const rows = emailDnsRecords({ provider: 'custom', host: 'email-smtp.eu-west-1.amazonaws.com', fromEmail: 'no-reply@shop.dev' }, { SES_MAIL_FROM_DOMAIN: 'mail.shop.dev' });
    const lookup = zoneLookup({
      'shop.dev': { TXT: ['v=spf1 include:amazonses.com ~all'] },
      'mail.shop.dev': { MX: ['feedback-smtp.eu-west-1.amazonses.com'] },
      '_dmarc.shop.dev': { TXT: ['v=DMARC1; p=none'] },
    });
    const checked = await Promise.all(rows.map((r) => checkRecord(r, ctx, lookup)));
    expect(checked.map((r) => [r.id, r.status])).toEqual([
      ['email-spf', 'ok'],
      ['email-dkim', 'manual'],
      ['email-mailfrom-mx', 'ok'],
      ['email-mailfrom-spf', 'missing'],
      ['email-dmarc', 'ok'],
    ]);
  });

  it('gives generic SPF/DKIM/DMARC rows for other providers, and nothing without email settings', () => {
    const rows = emailDnsRecords({ provider: 'custom', host: 'smtp.mailhost.net', fromEmail: 'ops@shop.dev' }, {});
    expect(rows.map((r) => r.id)).toEqual(['email-spf', 'email-dkim', 'email-dmarc']);
    expect(rows[0].match).toEqual({ kind: 'txt-prefix', value: 'v=spf1' });
    expect(emailDnsRecords(null)).toEqual([]);
    expect(emailDnsRecords({ provider: 'ses', host: undefined, fromEmail: 'broken' })).toEqual([]);
  });
});
