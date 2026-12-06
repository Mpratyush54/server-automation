/**
 * "Records to add": DNS records a feature needs, listed for the operator to create at their
 * DNS provider. Features register a provider; callers collect the list for a context.
 *
 * Kept deliberately small: a record is type / name / value / purpose.
 */

export type DnsRecordType = 'A' | 'AAAA' | 'CNAME' | 'TXT' | 'MX';

export interface DnsRecordRequirement {
  type: DnsRecordType;
  /** Fully qualified name, e.g. `_dmarc.example.com`. */
  name: string;
  /** Record value. MX values are `<priority> <host>`. */
  value: string;
  /** Why the record is needed, in one short sentence. */
  purpose: string;
  /** Which feature asked for it (e.g. `email`). */
  source: string;
  /** Recommended but not required for the feature to work. */
  optional?: boolean;
  /** Extra guidance when the value cannot be derived here (e.g. "copy from the SES console"). */
  note?: string;
}

export interface DnsRequirementContext {
  /** Platform domain (DOMAIN), when known. */
  domain?: string | null;
}

export type DnsRequirementProvider = (ctx: DnsRequirementContext) => DnsRecordRequirement[] | Promise<DnsRecordRequirement[]>;

const providers: { id: string; fn: DnsRequirementProvider }[] = [];

/** Register (or replace) the provider for a feature. */
export function registerDnsRequirementProvider(id: string, fn: DnsRequirementProvider): void {
  const i = providers.findIndex((p) => p.id === id);
  if (i >= 0) providers[i] = { id, fn };
  else providers.push({ id, fn });
}

/** All records every registered feature needs. A failing provider is skipped. */
export async function collectDnsRequirements(ctx: DnsRequirementContext = {}): Promise<DnsRecordRequirement[]> {
  const out: DnsRecordRequirement[] = [];
  for (const p of providers) {
    try {
      out.push(...(await p.fn(ctx)));
    } catch {
      /* one feature's problem must not hide the others */
    }
  }
  return out;
}
