/**
 * DNS records for outgoing e-mail. This is the one source of e-mail records: the Settings >
 * Email page shows them, and they are registered with lib/dns-requirements.ts as the "email"
 * provider so Settings > DNS records lists and checks them too.
 *
 * - SPF (TXT on the sender's domain): authorises the mail service to send for it.
 * - DKIM: for SES, three CNAMEs that only the SES console can show (Verified identities ->
 *   your domain -> DKIM); for other services, from their dashboard. Cairn cannot check these.
 * - Custom MAIL FROM (SES): MX + SPF TXT on a subdomain, so SPF aligns with the From domain for
 *   DMARC. SES_MAIL_FROM_DOMAIN names it (then both rows are checked); otherwise mail.<domain>
 *   is suggested as optional.
 * - DMARC (optional): a monitoring policy to start with.
 */
import { DnsRequirementProvider, RequiredRecord, registerDnsRequirementProvider } from './dns-requirements';
import { ResolvedEmailConfig, resolveEmailConfig } from './email-config';

/** A checklist row plus the words the Settings > Email page shows. */
export type EmailDnsRecord = RequiredRecord & {
  /** Why the record is needed, in one short sentence. */
  purpose: string;
  source: 'email';
  /** Recommended but not required for mail to work. */
  optional?: boolean;
};

const SPF_INCLUDES: { match: RegExp; include: string; label: string }[] = [
  { match: /amazonaws\.com$/i, include: 'amazonses.com', label: 'Amazon SES' },
  { match: /sendgrid\.net$/i, include: 'sendgrid.net', label: 'SendGrid' },
  { match: /mailgun\.org$/i, include: 'mailgun.org', label: 'Mailgun' },
  { match: /postmarkapp\.com$/i, include: 'spf.mtasv.net', label: 'Postmark' },
  { match: /gmail\.com$|google\.com$/i, include: '_spf.google.com', label: 'Google Workspace' },
  { match: /office365\.com$|outlook\.com$/i, include: 'spf.protection.outlook.com', label: 'Microsoft 365' },
];

/** SES region from an SMTP host such as email-smtp.eu-west-1.amazonaws.com (FIPS hosts too). */
export function sesRegion(host: string | null | undefined): string | null {
  const m = /^email-smtp(?:-fips)?\.([a-z0-9-]+)\.amazonaws\.com$/i.exec(String(host || '').trim());
  return m ? m[1].toLowerCase() : null;
}

function configRegion(cfg: Pick<ResolvedEmailConfig, 'provider' | 'host'>): string | null {
  if (cfg.provider === 'ses') return sesRegion(cfg.host) || String(cfg.host || '').trim() || 'us-east-1'; // legacy rows keep the region in host
  return sesRegion(cfg.host);
}

function hostName(v: string | null | undefined): string | null {
  const h = String(v || '').trim().toLowerCase().replace(/^[a-z]+:\/\//, '').replace(/[/:].*$/, '').replace(/\.$/, '');
  return h || null;
}

/** Records the current mail settings need. Empty when e-mail is not set up. */
export function emailDnsRecords(
  cfg: Pick<ResolvedEmailConfig, 'provider' | 'host' | 'fromEmail'> | null,
  env: NodeJS.ProcessEnv = process.env,
): EmailDnsRecord[] {
  if (!cfg?.fromEmail) return [];
  const domain = hostName(String(cfg.fromEmail).split('@')[1]);
  if (!domain) return [];
  const region = configRegion(cfg);
  const host = region ? `email-smtp.${region}.amazonaws.com` : String(cfg.host || '');
  const known = SPF_INCLUDES.find((s) => s.match.test(host));
  const records: EmailDnsRecord[] = [];

  records.push({
    id: 'email-spf',
    label: 'SPF',
    type: 'TXT',
    name: domain,
    value: known ? `v=spf1 include:${known.include} ~all` : 'v=spf1 a mx ~all',
    match: known ? { kind: 'txt-contains', value: `include:${known.include}` } : { kind: 'txt-prefix', value: 'v=spf1' },
    purpose: `SPF: lets ${known ? known.label : 'your mail server'} send as ${domain}.`,
    source: 'email',
    note: known
      ? 'If the domain already has an SPF record, add the include to it. A domain must have only one SPF record.'
      : 'Add your mail server\'s include or IP (ip4:...) to the domain\'s single SPF record.',
  });

  if (region) {
    records.push({
      id: 'email-dkim',
      label: 'DKIM',
      type: 'CNAME',
      name: `<token>._domainkey.${domain}`,
      value: '<token>.dkim.amazonses.com',
      match: { kind: 'manual' },
      purpose: 'DKIM: signs mail so receivers trust it.',
      source: 'email',
      note: 'SES gives you three DKIM CNAME records. Copy them from the SES console: Verified identities > your domain > DKIM.',
    });
    const mailFrom = hostName(env.SES_MAIL_FROM_DOMAIN);
    const mfName = mailFrom || `mail.${domain}`;
    const feedback = `feedback-smtp.${region}.amazonses.com`;
    records.push({
      id: 'email-mailfrom-mx',
      label: 'MAIL FROM (MX)',
      type: 'MX',
      name: mfName,
      value: `10 ${feedback}`,
      match: mailFrom ? { kind: 'mx', value: feedback } : { kind: 'manual' },
      purpose: 'Custom MAIL FROM: bounces go to SES and SPF aligns with your domain.',
      source: 'email',
      ...(mailFrom ? {} : { optional: true, note: `Set ${mfName} as the custom MAIL FROM domain for the identity in the SES console first.` }),
    });
    records.push({
      id: 'email-mailfrom-spf',
      label: 'MAIL FROM (SPF)',
      type: 'TXT',
      name: mfName,
      value: 'v=spf1 include:amazonses.com ~all',
      match: mailFrom ? { kind: 'txt-contains', value: 'include:amazonses.com' } : { kind: 'manual' },
      purpose: 'SPF for the custom MAIL FROM domain.',
      source: 'email',
      ...(mailFrom ? {} : { optional: true }),
    });
  } else {
    records.push({
      id: 'email-dkim',
      label: 'DKIM',
      type: 'TXT',
      name: `<selector>._domainkey.${domain}`,
      value: '<from your mail service>',
      match: { kind: 'manual' },
      purpose: 'DKIM: signs mail so receivers trust it.',
      source: 'email',
      note: `Copy the DKIM record${known ? ` from ${known.label}` : ' from your mail service'}. Some services use CNAME records instead.`,
    });
  }

  records.push({
    id: 'email-dmarc',
    label: 'DMARC',
    type: 'TXT',
    name: `_dmarc.${domain}`,
    value: `v=DMARC1; p=none; rua=mailto:postmaster@${domain}`,
    match: { kind: 'txt-prefix', value: 'v=DMARC1' },
    purpose: 'DMARC: tells receivers what to do with mail that fails SPF and DKIM. Start with p=none.',
    source: 'email',
    optional: true,
  });

  return records;
}

/** The rows without the check rule, as the Settings > Email page receives them. */
export function emailDnsRows(cfg: Parameters<typeof emailDnsRecords>[0]): Omit<EmailDnsRecord, 'match'>[] {
  return emailDnsRecords(cfg).map(({ match: _match, ...row }) => row);
}

/** "Email sending" on the Records to add checklist, from the effective e-mail settings (env or database). */
export const emailDnsProvider: DnsRequirementProvider = {
  id: 'email',
  label: 'Email sending',
  order: 30,
  async records() {
    return emailDnsRecords(await resolveEmailConfig());
  },
};

registerDnsRequirementProvider(emailDnsProvider);
