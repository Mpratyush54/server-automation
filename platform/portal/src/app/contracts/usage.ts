// GENERATED FILE - do not edit.
// Source: platform/api/src/contracts (edit there, then run `node scripts/sync-contracts.mjs`).
/** Usage per day, project or fleet (lib/usage-metrics.ts). */
export interface UsageMetrics {
  cpuCoreHours: number;
  memoryGbHours: number;
  pvcStorageGb: number;
  objectStorageGb: number;
  ingressBandwidthGb: number;
  buildMinutes: number;
}

export interface UsagePrices {
  perCoreHour: number;
  perGbHourMemory: number;
  perGbMonthStorage: number;
  perGbBandwidth: number;
  perBuildMinute: number;
  /** Fixed monthly server cost allocated by usage share when > 0. */
  monthlyServerCost: number;
  currency: string;
}

export interface CostBreakdown {
  cpu: number;
  memory: number;
  storage: number;
  bandwidth: number;
  build: number;
  /** Share of monthlyServerCost for this row (0 when not allocated yet). */
  serverShare: number;
  total: number;
}

export type QuotaMetric = 'cpuCoreHours' | 'memoryGbHours' | 'storageGb' | 'bandwidthGb' | 'buildMinutes';

/** GET /projects/:projectId/usage/quota (null = no limit). */
export interface UsageQuotaDto {
  projectId: string;
  cpuCoreHours: number | null;
  memoryGbHours: number | null;
  storageGb: number | null;
  bandwidthGb: number | null;
  buildMinutes: number | null;
  resourceQuota: Record<string, string> | null;
  alertsEnabled: boolean;
}

export interface QuotaBarDto { used: number; limit: number | null; percent: number | null }

export interface UsageDayDto { day: string; metrics: UsageMetrics; cost: CostBreakdown }

/** GET /projects/:projectId/usage. */
export interface ProjectUsageDto {
  projectId: string;
  from: string;
  to: string;
  currency: string;
  prices: UsagePrices;
  /** False without the monitoring stack: bandwidth is not measured. */
  bandwidthAvailable: boolean;
  daily: UsageDayDto[];
  totals: UsageMetrics;
  cost: CostBreakdown;
  environments: Array<{
    day: string;
    environmentId: string | null;
    environmentName: string | null;
    namespace: string | null;
    metrics: UsageMetrics;
    cost: CostBreakdown;
  }>;
  quota: UsageQuotaDto;
  quotaBars: Record<QuotaMetric, QuotaBarDto>;
}

/** GET /usage (administrators and DevOps). */
export interface FleetUsageDto {
  from: string;
  to: string;
  currency: string;
  prices: UsagePrices;
  bandwidthAvailable: boolean;
  projects: Array<{ projectId: string; projectName: string; metrics: UsageMetrics; cost: CostBreakdown; days: number }>;
  totals: UsageMetrics;
  cost: CostBreakdown;
}
