import { promises as dnsPromises } from 'dns';
import { normalizeHost } from './host-conflicts';
import { loadKubeConfig } from './kube-config';
import { withTimeout } from './with-timeout';

/**
 * DNS checks through public resolvers (issue #18 of the v2.0.7 install report).
 *
 * Before a domain change is saved, and on the "Records to add" page, Cairn asks public DNS what
 * a host resolves to and compares it with where the cluster's ingress can be reached. Public
 * resolvers are used on purpose: the cluster's own DNS (CoreDNS, split-horizon resolvers) may
 * answer differently from what Let's Encrypt and the app's users see.
 *
 * Lookups go over DNS-over-HTTPS (Cloudflare, then Google) and fall back to plain UDP to
 * 1.1.1.1 / 8.8.8.8, each with a short timeout. When none of them answers (an offline or
 * air-gapped install), the check is skipped with a note instead of blocking the change.
 */

export type DnsRecordType = 'A' | 'AAAA' | 'CNAME' | 'TXT' | 'MX';
export type DnsAnswer = { type: DnsRecordType; data: string };
export type LookupStatus = 'ok' | 'nxdomain' | 'nodata' | 'unreachable';
export type LookupResult = { status: LookupStatus; answers: DnsAnswer[] };
export type DnsLookup = (name: string, type: DnsRecordType) => Promise<LookupResult>;

/** Where hosts should point: the ingress's public addresses and/or a hostname (load balancer). */
export type IngressTargets = { ips: string[]; hostnames: string[] };

export type HostCheckStatus = 'ok' | 'missing' | 'wrong' | 'unknown' | 'unreachable';
export type HostCheckRow = {
  host: string;
  /** What the host should resolve to (IPs, or load balancer hostnames for a CNAME). */
  expected: string[];
  /** What public DNS returned: CNAME targets first, then addresses. */
  found: string[];
  status: HostCheckStatus;
  /** Extra context for the row (environment name and similar), set by the caller. */
  label?: string;
};
export type DnsCheckReport = {
  /** False when the check did not run (turned off, or public DNS unreachable). */
  checked: boolean;
  skippedReason?: string;
  /** True when every row is OK, or the check was skipped. */
  ok: boolean;
  checkedAt: string;
  expected: IngressTargets;
  rows: HostCheckRow[];
};

const TYPE_CODES: Record<DnsRecordType, number> = { A: 1, AAAA: 28, CNAME: 5, TXT: 16, MX: 15 };
const CODE_TYPES: Record<number, DnsRecordType> = { 1: 'A', 28: 'AAAA', 5: 'CNAME', 16: 'TXT', 15: 'MX' };
export const LOOKUP_TIMEOUT_MS = 3000;
const DOH_ENDPOINTS = ['https://cloudflare-dns.com/dns-query', 'https://dns.google/resolve'];
const UDP_SERVERS = ['1.1.1.1', '8.8.8.8'];

export const DNS_OFFLINE_NOTE = 'Public DNS could not be reached from the server (offline or air-gapped install), so DNS was not checked.';
export const DNS_OFF_NOTE = 'DNS checks are turned off on this install (DNS_CHECKS=off).';

/** Lower-case name without the trailing dot. */
export function normalizeName(value: string): string {
  return String(value || '').trim().toLowerCase().replace(/\.$/, '');
}

/** TXT data as one string: DoH returns `"v=spf1 " "include:..."` (quoted, possibly split). */
export function joinTxt(data: string): string {
  const parts = String(data || '').match(/"((?:[^"\\]|\\.)*)"/g);
  if (!parts) return String(data || '');
  return parts.map((p) => p.slice(1, -1).replace(/\\"/g, '"')).join('');
}

/** Parse a DNS-over-HTTPS JSON answer (RFC 8427 style, as Cloudflare and Google return it). */
export function parseDohJson(body: any): LookupResult {
  const status = Number(body?.Status);
  if (status === 3) return { status: 'nxdomain', answers: [] };
  if (status !== 0) return { status: 'unreachable', answers: [] };
  const answers: DnsAnswer[] = [];
  for (const a of Array.isArray(body?.Answer) ? body.Answer : []) {
    const type = CODE_TYPES[Number(a?.type)];
    if (!type || typeof a?.data !== 'string') continue;
    let data = a.data;
    if (type === 'TXT') data = joinTxt(data);
    else if (type === 'MX') data = normalizeName(data.split(/\s+/).pop() || '');
    else data = normalizeName(data);
    answers.push({ type, data });
  }
  return { status: answers.length ? 'ok' : 'nodata', answers };
}

async function dohLookup(endpoint: string, name: string, type: DnsRecordType): Promise<LookupResult> {
  const url = `${endpoint}?name=${encodeURIComponent(name)}&type=${TYPE_CODES[type]}`;
  const res = await fetch(url, { headers: { accept: 'application/dns-json' }, signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS) });
  if (!res.ok) throw new Error(`DoH ${res.status}`);
  return parseDohJson(await res.json());
}

async function udpLookup(name: string, type: DnsRecordType): Promise<LookupResult> {
  const resolver = new dnsPromises.Resolver({ timeout: LOOKUP_TIMEOUT_MS, tries: 1 });
  resolver.setServers(UDP_SERVERS);
  try {
    let answers: DnsAnswer[] = [];
    if (type === 'A') answers = (await resolver.resolve4(name)).map((data) => ({ type, data }));
    else if (type === 'AAAA') answers = (await resolver.resolve6(name)).map((data) => ({ type, data }));
    else if (type === 'CNAME') answers = (await resolver.resolveCname(name)).map((data) => ({ type, data: normalizeName(data) }));
    else if (type === 'TXT') answers = (await resolver.resolveTxt(name)).map((chunks) => ({ type, data: chunks.join('') }));
    else answers = (await resolver.resolveMx(name)).map((mx) => ({ type, data: normalizeName(mx.exchange) }));
    return { status: answers.length ? 'ok' : 'nodata', answers };
  } catch (err: any) {
    if (err?.code === 'ENOTFOUND') return { status: 'nxdomain', answers: [] };
    if (err?.code === 'ENODATA') return { status: 'nodata', answers: [] };
    return { status: 'unreachable', answers: [] };
  }
}

/** The default lookup: DoH (Cloudflare, Google), then UDP to 1.1.1.1/8.8.8.8. */
export const publicLookup: DnsLookup = async (name, type) => {
  for (const endpoint of DOH_ENDPOINTS) {
    try {
      return await dohLookup(endpoint, name, type);
    } catch { /* next resolver */ }
  }
  return udpLookup(name, type);
};

/** Every address and CNAME a host resolves to, through `lookup`. */
export async function resolveHost(host: string, lookup: DnsLookup = publicLookup): Promise<{ reachable: boolean; ips: string[]; cnames: string[] }> {
  const results = await Promise.all((['A', 'AAAA', 'CNAME'] as DnsRecordType[]).map((t) =>
    withTimeout(lookup(host, t), LOOKUP_TIMEOUT_MS * 3, { status: 'unreachable', answers: [] } as LookupResult)));
  const reachable = results.some((r) => r.status !== 'unreachable');
  const ips: string[] = [];
  const cnames: string[] = [];
  for (const r of results) {
    for (const a of r.answers) {
      if ((a.type === 'A' || a.type === 'AAAA') && !ips.includes(a.data)) ips.push(a.data);
      if (a.type === 'CNAME' && !cnames.includes(a.data)) cnames.push(a.data);
    }
  }
  return { reachable, ips, cnames };
}

/** Targets as the strings shown in the "expected" column. */
export function expectedValues(targets: IngressTargets): string[] {
  return [...targets.hostnames, ...targets.ips];
}

/** Compare one host's public DNS with the ingress targets. */
export async function checkHost(host: string, targets: IngressTargets, lookup: DnsLookup = publicLookup): Promise<HostCheckRow> {
  const expected = expectedValues(targets);
  const { reachable, ips, cnames } = await resolveHost(host, lookup);
  const found = [...cnames, ...ips];
  let status: HostCheckStatus;
  if (!reachable) status = 'unreachable';
  else if (!found.length) status = 'missing';
  else if (!expected.length) status = 'unknown';
  else if (ips.some((ip) => targets.ips.includes(ip))) status = 'ok';
  else if (cnames.some((c) => targets.hostnames.some((h) => c === h || c.endsWith(`.${h}`)))) status = 'ok';
  else status = 'wrong';
  return { host, expected, found, status };
}

export function dnsChecksDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return ['off', 'false', '0', 'disabled'].includes(String(env.DNS_CHECKS || '').trim().toLowerCase());
}

/**
 * Check every host against the ingress targets. The report is skipped (checked: false, ok: true)
 * when checks are turned off or no public resolver answered for any host.
 */
export async function checkHosts(
  hosts: { host: string; label?: string }[],
  opts: { lookup?: DnsLookup; targets?: IngressTargets; env?: NodeJS.ProcessEnv } = {},
): Promise<DnsCheckReport> {
  const checkedAt = new Date().toISOString();
  const lookup = opts.lookup || publicLookup;
  const unique = hosts.filter((h, i) => normalizeHost(h.host) && hosts.findIndex((o) => normalizeHost(o.host) === normalizeHost(h.host)) === i);
  if (dnsChecksDisabled(opts.env)) {
    return { checked: false, skippedReason: DNS_OFF_NOTE, ok: true, checkedAt, expected: { ips: [], hostnames: [] }, rows: [] };
  }
  const targets = opts.targets || await ingressTargets({ lookup, env: opts.env });
  const rows = await Promise.all(unique.map(async (h) => ({ ...(await checkHost(normalizeHost(h.host)!, targets, lookup)), ...(h.label ? { label: h.label } : {}) })));
  if (rows.length && rows.every((r) => r.status === 'unreachable')) {
    return { checked: false, skippedReason: DNS_OFFLINE_NOTE, ok: true, checkedAt, expected: targets, rows };
  }
  return { checked: true, ok: rows.every((r) => r.status === 'ok'), checkedAt, expected: targets, rows };
}

// ── Ingress targets ──────────────────────────────────────────────────────────

function csv(value: string | undefined): string[] {
  return String(value || '').split(',').map((s) => normalizeName(s)).filter(Boolean);
}

const IP_RE = /^(\d{1,3}\.){3}\d{1,3}$|:/;

export type IngressTargetDeps = {
  lookup?: DnsLookup;
  env?: NodeJS.ProcessEnv;
  /** status.loadBalancer.ingress of the platform's own Ingress; may throw. */
  readPlatformIngressStatus?: () => Promise<{ ip?: string; hostname?: string }[]>;
};

async function defaultPlatformIngressStatus(): Promise<{ ip?: string; hostname?: string }[]> {
  const k8s = await import('@kubernetes/client-node');
  const kc = new k8s.KubeConfig();
  loadKubeConfig(kc);
  const res: any = await kc.makeApiClient(k8s.NetworkingV1Api).readNamespacedIngress({ namespace: process.env.PLATFORM_NAMESPACE || 'platform', name: 'platform' });
  return (res?.body || res)?.status?.loadBalancer?.ingress || [];
}

/** The portal's own host: DOMAIN, or the host of PORTAL_URL. */
export function portalHost(env: NodeJS.ProcessEnv = process.env): string | null {
  return normalizeHost(env.PORTAL_URL) || normalizeHost(env.DOMAIN);
}

/**
 * Where application hosts should point:
 *  - INGRESS_PUBLIC_IPS / INGRESS_PUBLIC_HOSTNAME when the operator set them (they win), else
 *  - the addresses ingress-nginx published on the platform's own Ingress, plus
 *  - what the portal's host (DOMAIN) resolves to publicly: it is served by the same ingress, and
 *    on clouds the published address is often the node's private IP while DNS has the public one.
 */
export async function ingressTargets(deps: IngressTargetDeps = {}): Promise<IngressTargets> {
  const env = deps.env || process.env;
  const explicitIps = csv(env.INGRESS_PUBLIC_IPS);
  const explicitHosts = csv(env.INGRESS_PUBLIC_HOSTNAME);
  if (explicitIps.length || explicitHosts.length) return { ips: explicitIps, hostnames: explicitHosts };

  const ips: string[] = [];
  const hostnames: string[] = [];
  const add = (list: string[], v: string | undefined) => { const n = normalizeName(v || ''); if (n && !list.includes(n)) list.push(n); };
  const status = await withTimeout((deps.readPlatformIngressStatus || defaultPlatformIngressStatus)(), 5000, [] as { ip?: string; hostname?: string }[]);
  for (const s of status || []) {
    add(ips, s?.ip);
    add(hostnames, s?.hostname);
  }
  const portal = portalHost(env);
  if (portal && !portal.endsWith('.local')) {
    const resolved = await resolveHost(portal, deps.lookup || publicLookup);
    for (const ip of resolved.ips) add(ips, ip);
    for (const c of resolved.cnames) if (!IP_RE.test(c)) add(hostnames, c);
  }
  return { ips, hostnames };
}
