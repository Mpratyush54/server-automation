// GENERATED FILE - do not edit.
// Source: platform/api/src/contracts (edit there, then run `node scripts/sync-contracts.mjs`).
import type { IsoDate } from './common';
import type { DeploymentDto } from './deployments';

export type StackType = 'nodejs' | 'angular' | 'python' | 'static';
export type EnvironmentName = 'preview' | 'staging' | 'production' | 'development' | (string & {});

export interface AutoscalingSettingsDto {
  enabled: boolean;
  minReplicas: number;
  maxReplicas: number;
  targetCpuPercent?: number;
  targetMemoryPercent?: number;
  targetRps?: number;
}

export interface ContainerResourcesDto {
  requests: { cpu: string; memory: string };
  limits: { cpu: string; memory: string };
}

/** One row of the `environments` table (inside project responses). */
export interface EnvironmentDto {
  id: string;
  name: EnvironmentName;
  namespace: string;
  domain: string;
  customDomain: string | null;
  projectId: string;
  isActive: boolean;
  autoscaling: AutoscalingSettingsDto | null;
  resources: ContainerResourcesDto | null;
  buildOnPush: boolean;
  buildBranch: string | null;
  sourceImage: string | null;
  deployFolder: string | null;
  createdAt: IsoDate;
}

/** The `projects` columns every project response carries. */
export interface ProjectDto {
  id: string;
  name: string;
  stack: StackType;
  description: string | null;
  repositoryUrl: string | null;
  defaultBranch: string | null;
  gitRevision: string | null;
  domain: string | null;
  clickupListId: string | null;
  createdById: string | null;
  isActive: boolean;
  deletedAt: IsoDate | null;
  createdAt: IsoDate;
  updatedAt: IsoDate;
}

/** Display name of the person who started a deployment (no e-mail). */
export interface DeployerDto {
  id: string;
  name: string;
}

/** A deployment on GET /projects: pushes that started nothing are left out. */
export interface ListedDeploymentDto extends DeploymentDto {
  deployedBy: DeployerDto | null;
}

/** GET /projects: one row per project the caller may see. */
export interface ProjectListItemDto extends ProjectDto {
  environments: EnvironmentDto[];
  deployments: ListedDeploymentDto[];
  /** Present (true) while the project is being deleted. */
  deleting?: boolean;
}

/** GET /projects/:id. Deployments are every row, unfiltered and without names. */
export interface ProjectDetailDto extends ProjectDto {
  environments: EnvironmentDto[];
  deployments: DeploymentDto[];
  /** Namespace baseline status per environment (lib/namespace-baseline.ts). */
  namespaceBaselines: Array<Record<string, unknown>>;
}

export type ProjectAccessRole = 'viewer' | 'developer' | 'devops' | 'owner';

/** GET /projects/:id/members. */
export interface ProjectMemberDto {
  id: string;
  projectId: string;
  userId: string;
  role: ProjectAccessRole;
  grantedById: string | null;
  createdAt: IsoDate;
  user: { id: string; name: string; email: string; username: string | null; platformRole: string } | null;
}

export type SdkTokenKind = 'server' | 'browser';

/** GET /projects/:projectId/tokens: masked tokens. */
export interface SdkTokenDto {
  id: string;
  name: string;
  /** Masked: the first 14 and last 4 characters. */
  token: string;
  kind: SdkTokenKind;
  status: string;
  /** Platform-managed cairn-sdk token of one environment. */
  environmentId: string | null;
  managed: boolean;
  createdAt: IsoDate;
}

/** POST /projects/:projectId/tokens (201): the only response with the full token. */
export interface CreatedSdkTokenDto {
  id: string;
  name: string;
  token: string;
  kind: SdkTokenKind;
  status: string;
  createdAt: IsoDate;
}
