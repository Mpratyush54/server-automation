/**
 * DNS pre-check: public DNS answers compared with the cluster's ingress addresses, through a
 * mocked resolver (no network).
 */
jest.mock('@kubernetes/client-node', () => ({ KubeConfig: class {}, NetworkingV1Api: class {} }));
jest.mock('../../../src/config/database', () => ({ getDb: jest.fn() }));

import {
  DnsLookup, LookupResult, checkHost, checkHosts, ingressTargets, joinTxt, parseDohJson, DNS_OFFLINE_NOTE, DNS_OFF_NOTE,
} from '../../../src/lib/dns-check';

type Zone = Record<string, Partial<Record<'A' | 'AAAA' | 'CNAME' | 'TXT' | 'MX', string[]>>>;

/** A resolver over a fixed zone; names not in it are NXDOMAIN. */
function zoneLookup(zone: Zone): DnsLookup & jest.Mock {
  return jest.fn(async (name: string, type: any): Promise<LookupResult> => {
    const entry = zone[name];
    if (!entry) return { status: 'nxdomain', answers: [] };
    const data = entry[type as keyof typeof entry] || [];
    return { status: data.length ? 'ok' : 'nodata', answers: data.map((d) => ({ type, data: d })) };
  }) as any;
}
const offline: DnsLookup = async () => ({ status: 'unreachable', answers: [] });
const targets = { ips: ['203.0.113.10'], hostnames: ['lb-1.elb.example.net'] };

describe('DoH parsing', () => {
  it('reads A, CNAME and TXT answers and NXDOMAIN', () => {
    expect(parseDohJson({ Status: 0, Answer: [
      { type: 5, data: 'Edge.Example.net.' }, { type: 1, data: '203.0.113.10' }, { type: 16, data: '"v=spf1 " "include:amazonses.com ~all"' },
    ] })).toEqual({ status: 'ok', answers: [
      { type: 'CNAME', data: 'edge.example.net' }, { type: 'A', data: '203.0.113.10' }, { type: 'TXT', data: 'v=spf1 include:amazonses.com ~all' },
    ] });
    expect(parseDohJson({ Status: 3 })).toEqual({ status: 'nxdomain', answers: [] });
    expect(parseDohJson({ Status: 0, Answer: [] })).toEqual({ status: 'nodata', answers: [] });
    expect(parseDohJson({ Status: 2 }).status).toBe('unreachable');
    expect(joinTxt('plain')).toBe('plain');
  });
});

describe('checkHost', () => {
  it('is OK when an address matches the ingress', async () => {
    const row = await checkHost('app.shop.dev', targets, zoneLookup({ 'app.shop.dev': { A: ['203.0.113.10'] } }));
    expect(row).toEqual({ host: 'app.shop.dev', expected: ['lb-1.elb.example.net', '203.0.113.10'], found: ['203.0.113.10'], status: 'ok' });
  });

  it('is OK through a CNAME to the load balancer hostname', async () => {
    const row = await checkHost('app.shop.dev', targets, zoneLookup({ 'app.shop.dev': { CNAME: ['lb-1.elb.example.net'], A: ['198.51.100.7'] } }));
    expect(row.status).toBe('ok');
    expect(row.found).toEqual(['lb-1.elb.example.net', '198.51.100.7']);
  });

  it('reports a host with no records as missing and one pointing elsewhere as wrong', async () => {
    const lookup = zoneLookup({ 'old.shop.dev': { A: ['198.51.100.99'] } });
    expect((await checkHost('new.shop.dev', targets, lookup)).status).toBe('missing');
    const wrong = await checkHost('old.shop.dev', targets, lookup);
    expect(wrong.status).toBe('wrong');
    expect(wrong.found).toEqual(['198.51.100.99']);
  });

  it('cannot compare without targets, and reports an unreachable resolver', async () => {
    expect((await checkHost('a.shop.dev', { ips: [], hostnames: [] }, zoneLookup({ 'a.shop.dev': { A: ['1.2.3.4'] } }))).status).toBe('unknown');
    expect((await checkHost('a.shop.dev', targets, offline)).status).toBe('unreachable');
  });
});

describe('checkHosts', () => {
  it('fails the report when one host is not ready, and labels rows', async () => {
    const lookup = zoneLookup({ 'shop-prod.new.dev': { A: ['203.0.113.10'] } });
    const report = await checkHosts([
      { host: 'shop-prod.new.dev', label: 'production' },
      { host: 'shop-dev.new.dev', label: 'development' },
      { host: 'SHOP-PROD.new.dev' },
    ], { lookup, targets, env: {} });
    expect(report.checked).toBe(true);
    expect(report.ok).toBe(false);
    expect(report.rows.map((r) => [r.host, r.label, r.status])).toEqual([
      ['shop-prod.new.dev', 'production', 'ok'],
      ['shop-dev.new.dev', 'development', 'missing'],
    ]);
  });

  it('skips with a note when public DNS cannot be reached (air-gapped)', async () => {
    const report = await checkHosts([{ host: 'a.new.dev' }], { lookup: offline, targets, env: {} });
    expect(report).toEqual(expect.objectContaining({ checked: false, ok: true, skippedReason: DNS_OFFLINE_NOTE }));
  });

  it('skips when DNS checks are turned off', async () => {
    const lookup = zoneLookup({});
    const report = await checkHosts([{ host: 'a.new.dev' }], { lookup, targets, env: { DNS_CHECKS: 'off' } });
    expect(report).toEqual(expect.objectContaining({ checked: false, ok: true, skippedReason: DNS_OFF_NOTE }));
    expect(lookup).not.toHaveBeenCalled();
  });
});

describe('ingressTargets', () => {
  it('uses the operator-set addresses when present', async () => {
    const read = jest.fn();
    expect(await ingressTargets({ env: { INGRESS_PUBLIC_IPS: '203.0.113.10, 203.0.113.11', INGRESS_PUBLIC_HOSTNAME: 'LB.example.net.' }, readPlatformIngressStatus: read }))
      .toEqual({ ips: ['203.0.113.10', '203.0.113.11'], hostnames: ['lb.example.net'] });
    expect(read).not.toHaveBeenCalled();
  });

  it('joins the ingress status with what the portal host resolves to publicly', async () => {
    const lookup = zoneLookup({ 'cairn.shop.dev': { A: ['203.0.113.10'] } });
    const result = await ingressTargets({
      env: { DOMAIN: 'cairn.shop.dev' },
      lookup,
      readPlatformIngressStatus: async () => [{ ip: '172.31.5.9' }, { hostname: 'lb.example.net' }],
    });
    expect(result).toEqual({ ips: ['172.31.5.9', '203.0.113.10'], hostnames: ['lb.example.net'] });
  });

  it('still answers when the ingress cannot be read', async () => {
    const result = await ingressTargets({ env: {}, lookup: offline, readPlatformIngressStatus: async () => { throw new Error('forbidden'); } });
    expect(result).toEqual({ ips: [], hostnames: [] });
  });
});
