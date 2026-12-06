import { DnsLookup, IngressTargets, expectedValues, checkHost, joinTxt, normalizeName, publicLookup, DNS_OFFLINE_NOTE, DNS_OFF_NOTE, dnsChecksDisabled, ingressTargets } from './dns-check';
import { withTimeout } from './with-timeout';

/**
 * "Records to add": every DNS record (and a few non-DNS prerequisites) this install needs, with
 * a live check of each.
 *
 * Features register a provider that lists the records they need; the checklist page
 * (routes/dns-records.ts) collects them all and checks them through public DNS. Providers only
 * describe records: nothing here writes to a DNS provider. The built-in providers live in
 * lib/dns-requirement-providers.ts; email settings and other features add their own with
 * registerDnsRequirementProvider().
 *
 * A provider:
 *
 *   registerDnsRequirementProvider({
 *     id: 'email',
 *     label: 'Email sending',
 *     async records(ctx) {
 *       return [{ id: 'email-spf', name: 'example.com', type: 'TXT', value: 'v=spf1 include:amazonses.com ~all',
 *                 match: { kind: 'txt-contains', value: 'include:amazonses.com' } }];
 *     },
 *   });
 */

export type RequiredRecordType = 'A' | 'AAAA' | 'CNAME' | 'TXT' | 'MX' | 'CHECK';

/** How a record is verified. */
export type RecordMatch =
  /** The name resolves (A/AAAA or through a CNAME) to the ingress targets. */
  | { kind: 'ingress' }
  /** A CNAME at the name equals the value (case-insensitive, trailing dot ignored). */
  | { kind: 'cname'; value: string }
  /** One TXT record at the name contains the value. */
  | { kind: 'txt-contains'; value: string }
  /** One TXT record at the name starts with the value (e.g. "v=DMARC1"). */
  | { kind: 'txt-prefix'; value: string }
  /** An MX record at the name points to the value. */
  | { kind: 'mx'; value: string }
  /** A custom, non-DNS check (e.g. "Backup destination reachable"). */
  | { kind: 'custom'; run: () => Promise<{ ok: boolean; found?: string[]; note?: string }> }
  /** Shown for the user to copy; Cairn cannot verify it (e.g. values only the provider knows). */
  | { kind: 'manual' };

export type RequiredRecord = {
  /** Stable id, unique within the install (e.g. "env-<id>", "email-spf"). */
  id: string;
  /** Short label shown on the row ("production environment", "SPF"). */
  label?: string;
  /** DNS name to create the record at; for CHECK rows, what is checked. */
  name: string;
  type: RequiredRecordType;
  /** The value to enter (or a description of it for ingress/manual rows). */
  value: string;
  match: RecordMatch;
  /** One line of help for the row. */
  note?: string;
};

export type RequirementContext = {
  /** Where application and portal hosts should point. */
  targets: IngressTargets;
};

export type DnsRequirementProvider = {
  id: string;
  /** Section heading on the checklist ("Apps", "Portal and API", "Email sending", "Backups"). */
  label: string;
  /** Lower comes first. Built-ins use 10, 20, 30, 40. */
  order?: number;
  records: (ctx: RequirementContext) => Promise<RequiredRecord[]>;
};

export type RecordStatus = 'ok' | 'missing' | 'wrong' | 'unknown' | 'manual' | 'unreachable' | 'error';
export type CheckedRecord = Omit<RequiredRecord, 'match'> & { status: RecordStatus; found: string[]; expected: string[]; checkNote?: string };
export type ChecklistSection = { id: string; label: string; records: CheckedRecord[]; error?: string };
export type Checklist = {
  checkedAt: string;
  /** False when DNS checks are turned off or public DNS was unreachable (rows still listed). */
  dnsChecked: boolean;
  note?: string;
  targets: IngressTargets;
  sections: ChecklistSection[];
};

const providers: DnsRequirementProvider[] = [];

/** Add (or replace, by id) a provider. */
export function registerDnsRequirementProvider(provider: DnsRequirementProvider): void {
  const i = providers.findIndex((p) => p.id === provider.id);
  if (i >= 0) providers[i] = provider;
  else providers.push(provider);
}

export function unregisterDnsRequirementProvider(id: string): void {
  const i = providers.findIndex((p) => p.id === id);
  if (i >= 0) providers.splice(i, 1);
}

export function dnsRequirementProviders(): DnsRequirementProvider[] {
  return [...providers].sort((a, b) => (a.order ?? 100) - (b.order ?? 100));
}

const CHECK_MS = 12000;
/** Custom checks may do real work (an S3 put/get probe takes two 10-second calls at most). */
const CUSTOM_CHECK_MS = 25000;

/** Check one record. Never throws. */
export async function checkRecord(record: RequiredRecord, ctx: RequirementContext, lookup: DnsLookup, dnsEnabled = true): Promise<CheckedRecord> {
  const { match, ...rest } = record;
  const row = (status: RecordStatus, found: string[] = [], expected: string[] = [], checkNote?: string): CheckedRecord =>
    ({ ...rest, status, found, expected, ...(checkNote ? { checkNote } : {}) });
  try {
    if (match.kind === 'manual') return row('manual');
    if (match.kind === 'custom') {
      const r = await withTimeout(match.run(), CUSTOM_CHECK_MS, { ok: false, note: 'The check timed out.' });
      return row(r.ok ? 'ok' : 'error', r.found || [], [], r.note);
    }
    if (!dnsEnabled) return row('unknown');
    const name = normalizeName(record.name);
    if (match.kind === 'ingress') {
      const r = await checkHost(name, ctx.targets, lookup);
      return row(r.status, r.found, r.expected);
    }
    const type = match.kind === 'cname' ? 'CNAME' : match.kind === 'mx' ? 'MX' : 'TXT';
    const res = await withTimeout(lookup(name, type), CHECK_MS, { status: 'unreachable' as const, answers: [] });
    if (res.status === 'unreachable') return row('unreachable', [], [match.value]);
    const found = res.answers.filter((a) => a.type === type).map((a) => (type === 'TXT' ? joinTxt(a.data) : normalizeName(a.data)));
    if (!found.length) return row('missing', [], [match.value]);
    const want = match.value;
    const ok = match.kind === 'cname' || match.kind === 'mx'
      ? found.includes(normalizeName(want))
      : match.kind === 'txt-prefix'
        ? found.some((f) => f.toLowerCase().startsWith(want.toLowerCase()))
        : found.some((f) => f.toLowerCase().includes(want.toLowerCase()));
    return row(ok ? 'ok' : 'wrong', found, [want]);
  } catch (err: any) {
    return row('error', [], [], err?.message || 'The check failed.');
  }
}

/** Collect every provider's records and check them. */
export async function buildChecklist(opts: { lookup?: DnsLookup; targets?: IngressTargets; env?: NodeJS.ProcessEnv; providers?: DnsRequirementProvider[] } = {}): Promise<Checklist> {
  const lookup = opts.lookup || publicLookup;
  const dnsEnabled = !dnsChecksDisabled(opts.env);
  const targets = opts.targets || (dnsEnabled ? await ingressTargets({ lookup, env: opts.env }) : { ips: [], hostnames: [] });
  const ctx: RequirementContext = { targets };
  const list = opts.providers || dnsRequirementProviders();
  const sections: ChecklistSection[] = [];
  for (const provider of list) {
    let records: RequiredRecord[] = [];
    try {
      // A failing provider is shown with its error (withTimeout would turn it into "no records").
      let timer: NodeJS.Timeout | undefined;
      const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('Listing the records timed out.')), CHECK_MS); });
      records = (await Promise.race([provider.records(ctx), timeout]).finally(() => clearTimeout(timer))) ?? [];
    } catch (err: any) {
      sections.push({ id: provider.id, label: provider.label, records: [], error: err?.message || 'Could not list the records.' });
      continue;
    }
    if (!records.length) continue;
    const checked = await Promise.all(records.map((r) => checkRecord(r, ctx, lookup, dnsEnabled)));
    sections.push({ id: provider.id, label: provider.label, records: checked });
  }
  const dnsRows = sections.flatMap((s) => s.records).filter((r) => r.type !== 'CHECK' && r.status !== 'manual');
  const unreachable = dnsRows.length > 0 && dnsRows.every((r) => r.status === 'unreachable');
  return {
    checkedAt: new Date().toISOString(),
    dnsChecked: dnsEnabled && !unreachable,
    ...(!dnsEnabled ? { note: DNS_OFF_NOTE } : unreachable ? { note: DNS_OFFLINE_NOTE } : {}),
    targets,
    sections,
  };
}

/** The value an ingress row asks for, in words the user can copy into a DNS panel. */
export function ingressRecordValue(targets: IngressTargets): { type: RequiredRecordType; value: string } {
  if (targets.hostnames.length && !targets.ips.length) return { type: 'CNAME', value: targets.hostnames[0] };
  if (targets.ips.length) return { type: targets.ips[0].includes(':') ? 'AAAA' : 'A', value: targets.ips.join(', ') };
  return { type: 'A', value: expectedValues(targets).join(', ') || "the server's public IP" };
}
