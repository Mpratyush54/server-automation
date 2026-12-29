// GENERATED FILE - do not edit.
// Source: platform/api/src/contracts (edit there, then run `node scripts/sync-contracts.mjs`).
import type { IsoDate } from './common';

/** One SDK heartbeat as stored in Mongo `metrics_raw` (GET /metrics, newest 100 first). */
export interface HeartbeatDto {
  registrationId?: string;
  projectId: string;
  environment?: string;
  cpuPct?: number | null;
  memoryMb?: number | null;
  heapMb?: number | null;
  uptimeS?: number | null;
  requestCount?: number | null;
  avgResponseMs?: number | null;
  p95ResponseMs?: number | null;
  errors4xx?: number | null;
  errors5xx?: number | null;
  dbHealth?: Record<string, string>;
  timestamp: IsoDate;
}

/**
 * GET /metrics/aggregated: averages over the newest SDK heartbeats (an object, not a list).
 * A value no heartbeat reported is null, never 0.
 */
export interface HeartbeatAggregateDto {
  cpuAvg: number | null;
  memoryAvg: number | null;
  /** 5xx responses as a percent of all responses, or null without request counts. */
  errorRate: number | null;
  /** Heartbeats the averages cover. */
  samples: number;
}

/** One route of GET /sdk/api-metrics (Node SDK middleware, grouped by route and method). */
export interface ApiRouteMetricDto {
  _id: { route: string; method: string };
  count: number;
  avgDuration: number;
  errors4xx: number;
  errors5xx: number;
  lastSeen: IsoDate;
  p50: number;
  p95: number;
  p99: number;
}

/** GET /sdk/api-metrics. */
export interface ApiMetricsDto {
  metrics: ApiRouteMetricDto[];
}

/** GET /sdk/registrations: services the SDKs registered (no IP address or variable names). */
export interface ServiceRegistrationDto {
  id: string;
  projectId: string;
  environmentId: string;
  hostname: string;
  serviceName: string;
  version: string;
  branch: string | null;
  commitSha: string | null;
  dbTypes: string[];
  status: string;
  /** Last register or heartbeat. */
  lastSeen: IsoDate | null;
  isActive: boolean;
  createdAt: IsoDate;
}
