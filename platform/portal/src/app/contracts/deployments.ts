// GENERATED FILE - do not edit.
// Source: platform/api/src/contracts (edit there, then run `node scripts/sync-contracts.mjs`).
import type { IsoDate } from './common';

export type DeploymentStatus =
  | 'pending' | 'building' | 'deploying' | 'deployed' | 'failed' | 'rolled_back' | 'terminated' | 'expired';

/**
 * Run details kept on a deployment row (jsonb). The keys below are the ones the API writes;
 * others may appear (the column is free-form).
 */
export interface DeploymentMetadata {
  /** Who started it through the API: absent for a person in the portal. */
  trigger?: 'portal' | 'ci' | 'assistant';
  /** Name of the token or assistant behind `trigger`. */
  triggeredVia?: string;
  /** Deploy folder in the repository. */
  gitPath?: string;
  pullFromGit?: boolean;
  domain?: string;
  operationId?: string;
  error?: string;
  failureReasons?: string[];
  failureSummary?: string | null;
  /** A push that started nothing (hidden from lists unless asked for). */
  neverRan?: boolean;
  skipped?: boolean;
  skippedReason?: string;
  /** Namespace baseline warnings found while deploying. */
  namespaceWarnings?: string[];
  secretWarnings?: string[];
  rollbackFrom?: string;
  rollbackTarget?: string;
  rollbackReason?: string;
  previewNamespace?: string;
  previewResourceName?: string;
  replicas?: number;
  lastRestartAt?: string;
  [key: string]: unknown;
}

/** One row of the `deployments` table as the API sends it (GET /deployments/:projectId and others). */
export interface DeploymentDto {
  id: string;
  projectId: string;
  environmentId: string | null;
  version: string;
  branch: string;
  commitSha: string;
  imageTag: string;
  status: DeploymentStatus;
  /** Who started it (a user id). The name is only on GET /projects rows (`deployedBy`). */
  deployedById: string | null;
  clickupTaskId: string | null;
  previewUrl: string | null;
  metadata: DeploymentMetadata | null;
  deployedAt: IsoDate | null;
  terminatedAt: IsoDate | null;
  createdAt: IsoDate;
}

/** POST /deploy (201): the new deployment plus the background operation running it. */
export interface DeployResponse extends DeploymentDto {
  operationId: string;
}

/** POST /rollback (201). */
export interface RollbackResponse {
  newDeployment: DeploymentDto;
  operationId: string;
}

/** POST /deployments/:id/restart. */
export interface RestartResponse {
  message: string;
  deployment: DeploymentDto;
}
