import { getDb } from '../config/database';
import { Environment } from '../entities/Environment';
import { Project } from '../entities/Project';
import { SmtpConfig, SmtpProvider } from '../entities/SmtpConfig';
import { normalizeHost } from './host-conflicts';
import { portalHost } from './dns-check';
import { DnsRequirementProvider, RequiredRecord, dnsRequirementProviders, ingressRecordValue, registerDnsRequirementProvider } from './dns-requirements';
import { offsiteAdapter, readOffsiteTarget } from './offsite-backup';
import { storageConnectionError } from './storage-service';

/**
 * Built-in providers for the "Records to add" checklist (lib/dns-requirements.ts):
 *  - apps: every environment host (assigned or custom domain) → the ingress;
 *  - platform: the portal/API host (and the API or MCP host when it is a different one);
 *  - email: SPF / DKIM / DMARC (+ SES MAIL FROM) for the default email settings. The email
 *    settings feature may register its own provider with the id "email" to replace this one;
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

const SPF_INCLUDE: Partial<Record<SmtpProvider, string>> = {
  [SmtpProvider.SES]: 'include:amazonses.com',
  [SmtpProvider.SENDGRID]: 'include:sendgrid.net',
  [SmtpProvider.MAILGUN]: 'include:mailgun.org',
};

/** SES region from an SMTP host such as email-smtp.eu-west-1.amazonaws.com. */
export function sesRegion(host: string | null | undefined): string | null {
  const m = /email-smtp(?:-fips)?\.([a-z0-9-]+)\.amazonaws\.com$/i.exec(String(host || '').trim());
  return m ? m[1].toLowerCase() : null;
}

export function emailRecords(cfg: Pick<SmtpConfig, 'provider' | 'host' | 'fromEmail'> | null, env: NodeJS.ProcessEnv = process.env): RequiredRecord[] {
  const domain = normalizeHost(String(cfg?.fromEmail || '').split('@')[1]);
  if (!cfg || !domain) return [];
  const ses = cfg.provider === SmtpProvider.SES || !!sesRegion(cfg.host);
  const include = ses ? SPF_INCLUDE[SmtpProvider.SES]! : SPF_INCLUDE[cfg.provider];
  const out: RequiredRecord[] = [
    include
      ? { id: 'email-spf', label: 'SPF', name: domain, type: 'TXT', value: `v=spf1 ${include} ~all`, match: { kind: 'txt-contains', value: include },
        note: 'If the domain already has an SPF record, add the include to it. A domain may have only one SPF record.' }
      : { id: 'email-spf', label: 'SPF', name: domain, type: 'TXT', value: 'v=spf1 include:<your mail provider> ~all', match: { kind: 'txt-prefix', value: 'v=spf1' },
        note: 'Your mail provider documents the include to use.' },
    ses
      ? { id: 'email-dkim', label: 'DKIM', name: `<token>._domainkey.${domain}`, type: 'CNAME', value: '<token>.dkim.amazonses.com',
        match: { kind: 'manual' }, note: 'Add the three CNAME records SES shows for this domain (Verified identities, DKIM). Cairn cannot read the tokens.' }
      : { id: 'email-dkim', label: 'DKIM', name: `<selector>._domainkey.${domain}`, type: 'TXT', value: 'The DKIM record your mail provider gives you',
        match: { kind: 'manual' }, note: 'Your mail provider shows the selector and value.' },
    { id: 'email-dmarc', label: 'DMARC', name: `_dmarc.${domain}`, type: 'TXT', value: `v=DMARC1; p=none; rua=mailto:dmarc@${domain}`, match: { kind: 'txt-prefix', value: 'v=DMARC1' } },
  ];
  const mailFrom = normalizeHost(env.SES_MAIL_FROM_DOMAIN);
  const region = sesRegion(cfg.host) || String(env.AWS_REGION || env.SES_REGION || '').trim() || null;
  if (ses && mailFrom && region) {
    out.push(
      { id: 'email-mailfrom-mx', label: 'MAIL FROM (MX)', name: mailFrom, type: 'MX', value: `10 feedback-smtp.${region}.amazonses.com`, match: { kind: 'mx', value: `feedback-smtp.${region}.amazonses.com` } },
      { id: 'email-mailfrom-spf', label: 'MAIL FROM (SPF)', name: mailFrom, type: 'TXT', value: 'v=spf1 include:amazonses.com ~all', match: { kind: 'txt-contains', value: 'include:amazonses.com' } },
    );
  } else if (ses) {
    out.push({ id: 'email-mailfrom', label: 'MAIL FROM (optional)', name: `mail.${domain}`, type: 'MX', value: `10 feedback-smtp.${region || '<region>'}.amazonses.com`,
      match: { kind: 'manual' }, note: 'Only if you set a custom MAIL FROM domain in SES. Also add TXT "v=spf1 include:amazonses.com ~all" at the same name.' });
  }
  return out;
}

export const emailProvider: DnsRequirementProvider = {
  id: 'email',
  label: 'Email sending',
  order: 30,
  async records() {
    const ds = await getDb();
    const repo = ds.getRepository(SmtpConfig);
    const cfg = (await repo.findOne({ where: { isDefault: true } })) || (await repo.find({ take: 1 }))[0] || null;
    return emailRecords(cfg);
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
  for (const p of [appsProvider, platformProvider, emailProvider, backupsProvider]) {
    if (!existing.includes(p.id)) registerDnsRequirementProvider(p);
  }
}
