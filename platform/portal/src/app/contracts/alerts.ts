// GENERATED FILE - do not edit.
// Source: platform/api/src/contracts (edit there, then run `node scripts/sync-contracts.mjs`).
import type { IsoDate } from './common';

/** A legacy rule's condition as the portal saves it (stored as sent, so other keys may appear). */
export interface AlertRuleConfig {
  metric?: string;
  operator?: string;
  threshold?: number;
  [key: string]: unknown;
}

/** GET /alerts: legacy alert rules (`alerts` table). */
export interface AlertDto {
  id: string;
  projectId: string;
  type: string;
  severity: string;
  config: AlertRuleConfig;
  slackWebhook: string | null;
  isEnabled: boolean;
  createdAt: IsoDate;
}

export type IncidentStatus = 'firing' | 'acknowledged' | 'resolved';

/** GET /alerting/incidents and GET /projects/:projectId/alerting/incidents. */
export interface AlertIncidentDto {
  id: string;
  projectId: string;
  dedupeKey: string;
  source: string;
  severity: string;
  status: IncidentStatus;
  title: string;
  body: string | null;
  url: string | null;
  environment: string | null;
  labels: Record<string, string>;
  policyId: string | null;
  /** Silence that suppressed the notification (null = notified). */
  silencedBy: string | null;
  escalationStep: number;
  nextEscalationAt: IsoDate | null;
  notifiedAt: IsoDate | null;
  eventCount: number;
  firstSeenAt: IsoDate;
  lastSeenAt: IsoDate;
  acknowledgedAt: IsoDate | null;
  acknowledgedBy: string | null;
  resolvedAt: IsoDate | null;
  resolvedBy: string | null;
  resolvedTitle: string | null;
  timeline: { at: string; type: string; detail?: string }[];
  createdAt: IsoDate;
}
