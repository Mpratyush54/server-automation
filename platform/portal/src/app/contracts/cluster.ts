// GENERATED FILE - do not edit.
// Source: platform/api/src/contracts (edit there, then run `node scripts/sync-contracts.mjs`).
import type { IsoDate } from './common';

export type CapacityLevel = 'ok' | 'high' | 'full';

/** Requested as a share of allocatable, 0-100+ (whole numbers). */
export interface CapacityPercent { cpu: number; memory: number; cpuLimits: number; memoryLimits: number }

/** CPU/memory as text plus raw numbers (cores, bytes). */
export interface CapacityAmountDto { cpu: string; memory: string; cpuCores: number; memoryBytes: number }

export interface PendingPodDto {
  namespace: string;
  name: string;
  /** The scheduler's message, e.g. "0/1 nodes are available: 1 Insufficient cpu." */
  message: string;
  /** Resources the scheduler named as short. */
  short: Array<'cpu' | 'memory' | 'pods'>;
  since: string | null;
}

export interface CapacityNodeDto {
  name: string;
  ready: boolean;
  schedulable: boolean;
  pods: number;
  podLimit: number | null;
  allocatable: CapacityAmountDto;
  requested: CapacityAmountDto;
  limits: CapacityAmountDto;
  percent: CapacityPercent;
}

/** GET /cluster/capacity for people who are not administrators: shares and counts only. */
export interface ClusterCapacitySummaryDto {
  detail: false;
  level: CapacityLevel;
  percent: CapacityPercent;
  /** Number of nodes. */
  nodes: number;
  pendingCount: number;
}

/** GET /cluster/capacity for administrators and DevOps: every node and the waiting pods. */
export interface ClusterCapacityDetailDto {
  detail: true;
  level: CapacityLevel;
  percent: CapacityPercent;
  pendingCount: number;
  total: { allocatable: CapacityAmountDto; requested: CapacityAmountDto; limits: CapacityAmountDto; free: CapacityAmountDto };
  nodes: CapacityNodeDto[];
  pending: PendingPodDto[];
}

export type ClusterCapacityDto = ClusterCapacitySummaryDto | ClusterCapacityDetailDto;

// ---------------------------------------------------------------------------
// "Records to add" (GET /dns/records, POST /dns/records/check)

export type RequiredRecordType = 'A' | 'AAAA' | 'CNAME' | 'TXT' | 'MX' | 'CHECK';
export type DnsRecordStatus = 'ok' | 'missing' | 'wrong' | 'unknown' | 'manual' | 'unreachable' | 'error';

/** Where hosts should point: the ingress's public addresses and/or a hostname (load balancer). */
export interface IngressTargetsDto { ips: string[]; hostnames: string[] }

export interface CheckedDnsRecordDto {
  id: string;
  label?: string;
  name: string;
  type: RequiredRecordType;
  value: string;
  note?: string;
  status: DnsRecordStatus;
  found: string[];
  expected: string[];
  checkNote?: string;
}

export interface DnsChecklistSectionDto { id: string; label: string; records: CheckedDnsRecordDto[]; error?: string }

export interface DnsChecklistDto {
  checkedAt: IsoDate;
  /** False when DNS checks are turned off or public DNS was unreachable (rows still listed). */
  dnsChecked: boolean;
  note?: string;
  targets: IngressTargetsDto;
  sections: DnsChecklistSectionDto[];
}

// ---------------------------------------------------------------------------
// Host DNS check (domain save, certificates)

export type HostCheckStatus = 'ok' | 'missing' | 'wrong' | 'unknown' | 'unreachable';

export interface HostCheckRowDto {
  host: string;
  expected: string[];
  found: string[];
  status: HostCheckStatus;
  label?: string;
}

export interface DnsCheckReportDto {
  /** False when the check did not run (turned off, or public DNS unreachable). */
  checked: boolean;
  skippedReason?: string;
  /** True when every row is OK, or the check was skipped. */
  ok: boolean;
  checkedAt: IsoDate;
  expected: IngressTargetsDto;
  rows: HostCheckRowDto[];
}

// ---------------------------------------------------------------------------
// Bootstrap status (GET /bootstrap/status)

export interface BootstrapServices {
  'platform-api': string;
  'platform-portal': string;
  postgresql: string;
  mongodb: string;
  redis: string;
  /** Left out with external object storage (no bundled MinIO). */
  minio?: string;
  argocd: string;
  grafana: string;
  prometheus: string;
  loki: string;
  portainer: string;
  'cert-manager': string;
  'ingress-nginx': string;
}

export interface BootstrapStatusDto {
  platformName: string | null;
  status: 'healthy' | 'degraded';
  postgres: string;
  mongodb: string;
  k8s: 'connected' | 'disconnected';
  objectStorage: 'external' | 'bundled';
  /** Running pods per platform namespace. */
  podCounts: Record<string, number>;
  /** Each built-in service: 'running', 'degraded', 'offline', 'unknown'... */
  services: BootstrapServices;
  /** Ready / total pods per built-in service. */
  servicePods: Record<string, { ready: number; total: number }>;
  integrations: {
    github: boolean;
    gitlab: boolean;
    clickup: boolean;
    smtp: boolean;
    argocd: boolean;
    minio: boolean;
    grafana: boolean;
  };
}
