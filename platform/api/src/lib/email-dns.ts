/**
 * DNS records for outgoing e-mail, registered with lib/dns-requirements.ts.
 *
 * - SPF (TXT on the sender's domain): authorises the mail service to send for it.
 * - DKIM: for SES, three CNAMEs that only the SES console can show (Verified identities ->
 *   your domain -> DKIM); for other services, from their dashboard.
 * - Custom MAIL FROM (SES, optional): MX + SPF TXT on a subdomain such as mail.<domain>, so
 *   SPF aligns with the From domain for DMARC.
 * - DMARC (optional): a monitoring policy to start with.
 */
import { registerDnsRequirementProvider, DnsRecordRequirement } from './dns-requirements';
import { ResolvedEmailConfig, resolveEmailConfig, sesRegionOf } from './email-config';

const SPF_INCLUDES: { match: RegExp; include: string; label: string }[] = [
  { match: /amazonaws\.com$/i, include: 'amazonses.com', label: 'Amazon SES' },
  { match: /sendgrid\.net$/i, include: 'sendgrid.net', label: 'SendGrid' },
  { match: /mailgun\.org$/i, include: 'mailgun.org', label: 'Mailgun' },
  { match: /postmarkapp\.com$/i, include: 'spf.mtasv.net', label: 'Postmark' },
  { match: /gmail\.com$|google\.com$/i, include: '_spf.google.com', label: 'Google Workspace' },
  { match: /office365\.com$|outlook\.com$/i, include: 'spf.protection.outlook.com', label: 'Microsoft 365' },
];

function sesRegion(cfg: ResolvedEmailConfig): string | null {
  if (cfg.provider === 'ses') return cfg.host || 'us-east-1'; // legacy rows keep the region in host
  return sesRegionOf(cfg.host);
}

/** Records the current mail settings need. Empty when e-mail is not set up. */
export function emailDnsRecords(cfg: ResolvedEmailConfig | null): DnsRecordRequirement[] {
  if (!cfg?.fromEmail) return [];
  const domain = cfg.fromEmail.split('@')[1]?.toLowerCase();
  if (!domain) return [];
  const region = sesRegion(cfg);
  const host = region ? `email-smtp.${region}.amazonaws.com` : String(cfg.host || '');
  const known = SPF_INCLUDES.find((s) => s.match.test(host));
  const records: DnsRecordRequirement[] = [];

  records.push({
    type: 'TXT',
    name: domain,
    value: known ? `v=spf1 include:${known.include} ~all` : 'v=spf1 a mx ~all',
    purpose: `SPF: lets ${known ? known.label : 'your mail server'} send as ${domain}.`,
    source: 'email',
    note: known
      ? 'If the domain already has an SPF record, add the include to it. A domain must have only one SPF record.'
      : 'Add your mail server\'s include or IP (ip4:...) to the domain\'s single SPF record.',
  });

  if (region) {
    records.push({
      type: 'CNAME',
      name: `<token>._domainkey.${domain}`,
      value: '<token>.dkim.amazonses.com',
      purpose: 'DKIM: signs mail so receivers trust it.',
      source: 'email',
      note: 'SES gives you three DKIM CNAME records. Copy them from the SES console: Verified identities > your domain > DKIM.',
    });
    records.push({
      type: 'MX',
      name: `mail.${domain}`,
      value: `10 feedback-smtp.${region}.amazonses.com`,
      purpose: 'Custom MAIL FROM: bounces go to SES and SPF aligns with your domain.',
      source: 'email',
      optional: true,
      note: `Set mail.${domain} as the custom MAIL FROM domain for the identity in the SES console first.`,
    });
    records.push({
      type: 'TXT',
      name: `mail.${domain}`,
      value: 'v=spf1 include:amazonses.com ~all',
      purpose: 'SPF for the custom MAIL FROM domain.',
      source: 'email',
      optional: true,
    });
  } else {
    records.push({
      type: 'TXT',
      name: `<selector>._domainkey.${domain}`,
      value: '<from your mail service>',
      purpose: 'DKIM: signs mail so receivers trust it.',
      source: 'email',
      note: `Copy the DKIM record${known ? ` from ${known.label}` : ' from your mail service'}. Some services use CNAME records instead.`,
    });
  }

  records.push({
    type: 'TXT',
    name: `_dmarc.${domain}`,
    value: `v=DMARC1; p=none; rua=mailto:postmaster@${domain}`,
    purpose: 'DMARC: tells receivers what to do with mail that fails SPF and DKIM. Start with p=none.',
    source: 'email',
    optional: true,
  });

  return records;
}

registerDnsRequirementProvider('email', async () => emailDnsRecords(await resolveEmailConfig()));
