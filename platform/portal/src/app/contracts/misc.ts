// GENERATED FILE - do not edit.
// Source: platform/api/src/contracts (edit there, then run `node scripts/sync-contracts.mjs`).
import type { IsoDate } from './common';

/** GET /cicd/gitlab-ci, /cicd/dockerfile, /cicd/helm and /cicd/kubernetes: one generated file. */
export interface TemplateContentDto {
  content: string;
}

export type ErrorIssueStatus = 'open' | 'resolved' | 'ignored';

/** One row of `error_issues` (raw SQL, so the keys are snake_case). */
export interface ErrorIssueDto {
  id: string;
  project_id: string;
  environment: string;
  fingerprint: string;
  fingerprint_aliases: string[];
  title: string;
  status: ErrorIssueStatus;
  assignee_id: string | null;
  first_seen: IsoDate;
  last_seen: IsoDate;
  /** bigint: node-postgres returns it as a string. */
  count: string | number;
  release_counts: Record<string, number>;
  latest_release: string;
  resolved_release: string | null;
  regression: boolean;
}

/** One stack frame (lines one-based, columns zero-based; innermost first). */
export interface ErrorFrameDto { file: string; line: number; column: number; function?: string }

/** A stored error event: the SDK's event (lib/error-event.ts, version 1) as validated at ingest. */
export interface ErrorEventPayloadDto {
  eventId?: string;
  type: string;
  message: string;
  frames: ErrorFrameDto[];
  release: string;
  environment: string;
  traceId?: string;
  userId?: string;
  sessionId?: string;
  replayId?: string;
  breadcrumbs?: Array<{ message: string; timestamp?: string; category?: string }>;
  /** Frames after source maps, as of ingest. */
  symbolicated?: ErrorFrameDto[];
}

export interface ErrorEventDto {
  id: string;
  received_at: IsoDate;
  payload: ErrorEventPayloadDto;
  /** Stack frames after source maps were applied (with the release's current maps). */
  symbolicated: ErrorFrameDto[];
}

/** GET /projects/:id/errors/:issueId. */
export interface ErrorIssueDetailDto {
  issue: ErrorIssueDto;
  events: ErrorEventDto[];
}

export type HeatmapDiagnosis = 'sdk-not-reporting' | 'privacy-blocked' | 'consent-missing' | 'waiting-for-data' | 'domain-missing';

/** GET /projects/:projectId/browser-sdk/status: what the browser SDKs last reported. */
export interface BrowserSdkStatus {
  heatmaps: {
    diagnosis: HeatmapDiagnosis;
    reportedAt: IsoDate | null;
    consentGrantedAt: IsoDate | null;
    consentPendingAt: IsoDate | null;
  };
  replay: { sampleRate: number | null; onErrorSampleRate: number | null; reportedAt: IsoDate } | null;
  privacy: { analyticsDefault: boolean; replayDefault: boolean };
}
