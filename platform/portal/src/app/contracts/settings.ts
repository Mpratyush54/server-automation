// GENERATED FILE - do not edit.
// Source: platform/api/src/contracts (edit there, then run `node scripts/sync-contracts.mjs`).
import type { IsoDate } from './common';

/** A stored secret is never returned: only whether it is set and a short hint. */
export interface MaskedSecret { set: boolean; hint: string }

/** GET /settings/integrations. */
export interface IntegrationSettingsDto {
  githubLoginEnabled: boolean;
  githubClientId: string;
  githubClientSecret: MaskedSecret;
  githubToken: MaskedSecret;
  githubOrg: string;
  gitlabLoginEnabled: boolean;
  gitlabUrl: string;
  gitlabClientId: string;
  gitlabClientSecret: MaskedSecret;
  gitlabToken: MaskedSecret;
  gitlabGroup: string;
  clickupToken: MaskedSecret;
  clickupListId: string;
  webhookSecret: MaskedSecret;
  envFallback: { githubOAuth: boolean; gitlabOAuth: boolean };
  providers: {
    github: { enabled: boolean; configured: boolean };
    gitlab: { enabled: boolean; configured: boolean; url: string };
  };
  resolved: { githubOAuth: boolean; gitlabOAuth: boolean; githubToken: boolean; gitlabToken: boolean };
  callbackUrls: { github: string; gitlab: string };
}

export type EmailTlsMode = 'starttls' | 'tls' | 'none';
export type EmailProvider = 'custom' | 'ses' | 'sendgrid' | 'mailgun';

export interface EmailPresetDto {
  id: string;
  label: string;
  host: string;
  port: number;
  tlsMode: EmailTlsMode;
  usernameHint?: string;
  /** Needs a region (SES). */
  region?: boolean;
}

/** The active mail settings without the password. */
export interface PublicEmailConfigDto {
  source: 'env' | 'database';
  provider: EmailProvider;
  host: string | null;
  port: number | null;
  tlsMode: EmailTlsMode;
  username: string | null;
  hasPassword: boolean;
  fromEmail: string;
  fromName: string | null;
  replyTo: string | null;
}

/** One DNS record mail needs (SPF, DKIM, DMARC...). */
export interface EmailDnsRowDto {
  id: string;
  label?: string;
  name: string;
  type: 'A' | 'AAAA' | 'CNAME' | 'TXT' | 'MX' | 'CHECK';
  value: string;
  note?: string;
  purpose: string;
  source: 'email';
  optional?: boolean;
}

/** GET /settings/email. */
export interface EmailSettingsDto {
  configured: boolean;
  source: 'env' | 'database' | 'none';
  /** False when SMTP_* environment variables override the saved settings. */
  editable: boolean;
  envMode: 'override' | 'seed';
  /** Names of the SMTP_* variables that are set (never their values). */
  envVars: string[];
  config: PublicEmailConfigDto | null;
  /** The last send, or null when nothing was sent yet. */
  status: { lastSendAt: IsoDate; ok: boolean; error: string | null } | null;
  presets: EmailPresetDto[];
  dnsRecords: EmailDnsRowDto[];
}
