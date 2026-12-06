import { getDb } from '../config/database';
import { Environment } from '../entities/Environment';
import { Project } from '../entities/Project';
import { normalizeHost } from './host-conflicts';
import { portalHost } from './dns-check';
import { DnsRequirementProvider, RequiredRecord, dnsRequirementProviders, ingressRecordValue, registerDnsRequirementProvider } from './dns-requirements';
import { emailDnsProvider } from './email-dns';
import { offsiteAdapter, readOffsiteTarget } from './offsite-backup';
import { storageConnectionError } from './storage-service';

/**
 * Built-in providers for the "Records to add" checklist (lib/dns-requirements.ts):
 *  - apps: every environment host (assigned or custom domain) → the ingress;
 *  - platform: the portal/API host (and the API or MCP host when it is a different one);
 *  - email: SPF / DKIM / DMARC (+ SES MAIL FROM) from lib/email-dns.ts, the same rows
 *    Settings > Email shows (one source of e-mail records);
 *  - backups: "Backup destination reachable" when an off-site target is configured.
 */

type EnvRow = { id: string; name: string; domain: string | null; customDomain: string | null; projectName: string };

export function appRecords(rows: EnvRow[], ctx: Parameters<DnsRequirementProvider['records']>[0]): RequiredRecord[] {
  const { type, value } = ingressRecordValue(ctx.targets);
  const seen: string[] = [];
  const out: RequiredRecord[] = [];
  for (const row of rows) {
    if (row.name === 'preview') continue;
    const host = normalizeHost(row.customDomain) || normalizeHost(row.domain);
    if (!host || seen.includes(host)) continue;
    seen.push(host);
    out.push({
      id: `env-${row.id}`,
      label: `${row.projectName} · ${row.name}${normalizeHost(row.customDomain) ? ' (custom domain)' : ''}`,
      name: host,
      type,
      value,
      match: { kind: 'ingress' },
      ...(/\.(sslip\.io|nip\.io)$/.test(host) ? { note: 'Works without DNS: the address contains the IP.' } : {}),
    });
  }
  return out;
}

export const appsProvider: DnsRequirementProvider = {
  id: 'apps',
  label: 'Apps',
  order: 10,
  async records(ctx) {
    const ds = await getDb();
    const rows: EnvRow[] = await ds.getRepository(Environment).createQueryBuilder('e')
      .innerJoin(Project, 'p', 'p.id = e.project_id')
      .select(['e.id AS id', 'e.name AS name', 'e.domain AS domain', 'e.custom_domain AS "customDomain"', 'p.name AS "projectName"'])
      .where('e.is_active = true')
      .andWhere('p.is_active = true')
      .andWhere('p.deleted_at IS NULL')
      .orderBy('p.name', 'ASC')
      .addOrderBy('e.name', 'ASC')
      .getRawMany();
    return appRecords(rows, ctx);
  },
};

export function platformRecords(env: NodeJS.ProcessEnv, ctx: Parameters<DnsRequirementProvider['records']>[0]): RequiredRecord[] {
  const { type, value } = ingressRecordValue(ctx.targets);
  const portal = portalHost(env);
  const out: RequiredRecord[] = [];
  const add = (id: string, label: string, host: string | null) => {
    if (!host || host === 'localhost' || out.some((r) => r.name === host)) return;
    out.push({ id, label, name: host, type, value, match: { kind: 'ingress' } });
  };
  add('platform-portal', 'Portal and API', portal);
  add('platform-api', 'API', normalizeHost(env.API_PUBLIC_URL));
  add('platform-mcp', 'Remote MCP', normalizeHost(env.MCP_PUBLIC_URL));
  return out;
}

export const platformProvider: DnsRequirementProvider = {
  id: 'platform',
  label: 'Portal and API',
  order: 20,
  async records(ctx) {
    return platformRecords(process.env, ctx);
  },
};

export const backupsProvider: DnsRequirementProvider = {
  id: 'backups',
  label: 'Backups',
  order: 40,
  async records() {
    const target = await readOffsiteTarget().catch(() => null);
    if (!target) return [];
    let where = target.endpoint;
    try { where = new URL(target.endpoint).host; } catch { /* keep the raw endpoint */ }
    return [{
      id: 'backup-destination',
      label: 'Backup destination reachable',
      name: `${target.bucket}${where ? ` (${where})` : ''}`,
      type: 'CHECK',
      value: 'Cairn can write, read and delete a test object',
      match: {
        kind: 'custom',
        async run() {
          try {
            const ok = await offsiteAdapter(target).testConnection();
            return ok ? { ok: true } : { ok: false, note: 'The bucket did not accept a test object.' };
          } catch (err: any) {
            return { ok: false, note: storageConnectionError(err) };
          }
        },
      },
    }];
  },
};

let registered = false;
/**
 * Register the built-in providers once (idempotent). A provider another feature already
 * registered under the same id (e.g. "email" from the email settings) is kept.
 */
export function registerBuiltinDnsRequirementProviders(): void {
  if (registered) return;
  registered = true;
  const existing = dnsRequirementProviders().map((p) => p.id);
  for (const p of [appsProvider, platformProvider, emailDnsProvider, backupsProvider]) {
    if (!existing.includes(p.id)) registerDnsRequirementProvider(p);
  }
}
