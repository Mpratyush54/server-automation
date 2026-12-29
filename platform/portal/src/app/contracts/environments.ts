// GENERATED FILE - do not edit.
// Source: platform/api/src/contracts (edit there, then run `node scripts/sync-contracts.mjs`).
import type { IsoDate } from './common';
import type { AutoscalingSettingsDto } from './projects';
import type { DnsCheckReportDto } from './cluster';

/** One container of a pod (init containers too). */
export interface ContainerSummaryDto {
  name: string;
  init: boolean;
  image: string | null;
  ready: boolean;
  restartCount: number;
  state: 'running' | 'waiting' | 'terminated' | 'unknown';
  reason?: string | null;
  message?: string | null;
  exitCode?: number | null;
  startedAt?: IsoDate | null;
  finishedAt?: IsoDate | null;
  lastTermination: { reason: string | null; exitCode: number | null; finishedAt: IsoDate | null } | null;
  /** Plain explanation of a fatal waiting reason (image pull, crash loop), or null. */
  problem: string | null;
}

export interface PodSummaryDto {
  name: string;
  phase: string;
  reason: string | null;
  message: string | null;
  /** Plain explanation when the pod waits for a node (FailedScheduling). */
  problem: string | null;
  ready: boolean;
  restarts: number;
  node: string | null;
  owner: { kind: string; name: string } | null;
  createdAt: IsoDate | null;
  startedAt: IsoDate | null;
  deleting: boolean;
  containers: ContainerSummaryDto[];
  initContainers: ContainerSummaryDto[];
}

/** GET /projects/:projectId/environments/:environmentId/pods. */
export interface EnvironmentPodsDto {
  namespace: string;
  deployed: boolean;
  pods: PodSummaryDto[];
}

export interface EnvironmentEventDto {
  type: string;
  reason: string | null;
  message: string | null;
  object: { kind: string | null; name: string | null };
  count: number;
  firstSeen: IsoDate | null;
  lastSeen: IsoDate | null;
}

/** GET /projects/:projectId/environments/:environmentId/events (newest first). */
export interface EnvironmentEventsDto {
  namespace: string;
  deployed: boolean;
  events: EnvironmentEventDto[];
  truncated?: boolean;
}

/** GET /projects/:projectId/environments/:environmentId/pods/:pod/logs. */
export interface ContainerLogsDto {
  namespace: string;
  pod: string;
  container: string;
  previous: boolean;
  containers: string[];
  logs: string;
  truncated: boolean;
}

/** `status` of a Kubernetes HorizontalPodAutoscaler (autoscaling/v2), passed through as read. */
export interface HpaStatusDto {
  currentReplicas?: number;
  desiredReplicas?: number;
  lastScaleTime?: IsoDate;
  conditions?: Array<{ type: string; status: string; reason?: string; message?: string; lastTransitionTime?: IsoDate }>;
  currentMetrics?: Array<{
    type: string;
    resource?: { name: string; current: { averageUtilization?: number; averageValue?: string } };
    external?: { metric: { name: string }; current: { averageValue?: string; value?: string } };
    [key: string]: unknown;
  }>;
  [key: string]: unknown;
}

export interface AutoscalingWorkloadDto {
  name: string;
  currentReplicas: number;
  readyReplicas: number;
  /** The HorizontalPodAutoscaler's status (Kubernetes autoscaling/v2), or null when none targets this workload. */
  hpa: HpaStatusDto | null;
}

/** GET and PUT /projects/:projectId/environments/:environmentId/autoscaling. */
export interface EnvironmentAutoscalingDto {
  namespace: string;
  deployed: boolean;
  settings: AutoscalingSettingsDto;
  /** KEDA requests-per-second and scale-to-zero support in this cluster. */
  capabilities: { rps: boolean; scaleToZero: boolean };
  workloads: AutoscalingWorkloadDto[];
}

/** PUT /projects/:projectId/environments/:environmentId/domain (200). */
export interface EnvironmentDomainDto {
  id: string;
  customDomain: string | null;
  /** The host the environment now answers on. */
  domain: string;
  ingress: 'unchanged' | 'updated' | 'next-deploy' | 'error';
  dns?: DnsCheckReportDto;
}

export type CertificateState = 'ready' | 'pending' | 'failed' | 'none';

export interface CertificateRowDto {
  host: string;
  state: CertificateState;
  certificate?: string;
  reason?: string;
  message?: string;
  challenge?: { type?: string; state?: string; reason?: string };
  notAfter?: string;
  dns: DnsCheckReportDto['rows'][number] | null;
}

/** GET /projects/:projectId/environments/:environmentId/certificates. */
export interface EnvironmentCertificatesDto {
  host: string | null;
  customDomain: string | null;
  certificates: CertificateRowDto[];
  dnsNote?: string;
  readError?: string;
}
