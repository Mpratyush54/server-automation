// GENERATED FILE - do not edit.
// Source: platform/api/src/contracts (edit there, then run `node scripts/sync-contracts.mjs`).
/** Latest result of a backup or restore-test run (platformctl status ConfigMap). */
export interface BackupStatus {
  id: string;
  success: boolean;
  finishedAt: string;
  durationSeconds: number;
  bytes: number;
  lastSuccessTimestamp: number;
}

export type BackupMode = 'external' | 'local' | 'unset';

export interface BackupTarget {
  /** The endpoint as configured, scheme included (`http://` stays visible). */
  endpoint: string;
  endpointHost: string;
  bucket: string;
  prefix: string;
  region: string;
}

export interface BackupStorage {
  mode: BackupMode;
  /** True unless an off-site target is configured: backups live only on this server. */
  localOnly: boolean;
  target: BackupTarget | null;
}

export type ArchiveState = 'ok' | 'failing' | 'not-configured' | 'unknown';

export interface PostgresRecovery {
  engine: 'cnpg' | 'bitnami';
  archiving: ArchiveState;
  lastArchivedWalAt: string | null;
  lastFailedWalAt: string | null;
  lastBaseBackupAt: string | null;
  /** Earliest and latest point PostgreSQL can be recovered to. */
  recoveryWindow: { from: string | null; to: string | null };
}

export interface BackupItem { operation: string; status: BackupStatus | null; localOnly?: boolean }

export interface BackupHistoryEntry {
  id: string;
  success: boolean;
  finishedAt: string;
  durationSeconds: number;
  bytes: number;
}

/** GET /settings/backups. */
export interface BackupOverview {
  items: BackupItem[];
  storage: BackupStorage;
  postgres: PostgresRecovery | null;
  lastFullBackupAt: string | null;
  /** Whether the nightly job is set up; null when platformctl published no settings (older installs). */
  nightlyScheduled: boolean | null;
  /** Recent backup runs, newest first. Empty for ConfigMaps written before history existed. */
  history: BackupHistoryEntry[];
}

/** GET /projects/:projectId/backups/coverage: what a project member may see (no bucket, key or size). */
export interface ProjectBackupCoverage {
  /** True when the nightly job is set up, false when it is off, null when unknown (older installs). */
  nightlyScheduled: boolean | null;
  lastRunAt: string | null;
  lastRunSucceeded: boolean | null;
  lastSuccessAt: string | null;
  /** Backups are copied off this server. */
  offsite: boolean;
  /** PostgreSQL point-in-time recovery window, only while change-log archiving works. */
  pointInTime: { from: string; to: string | null } | null;
}
