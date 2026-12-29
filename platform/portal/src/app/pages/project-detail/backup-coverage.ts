import { backupStaleText } from '../dashboard/dashboard-model';

/** GET /projects/:projectId/backups/coverage: no bucket, endpoint, keys or sizes. */
export interface ProjectBackupCoverage {
  nightlyScheduled: boolean | null;
  lastRunAt: string | null;
  lastRunSucceeded: boolean | null;
  lastSuccessAt: string | null;
  offsite: boolean;
  pointInTime: { from: string; to: string | null } | null;
}

/** What the project's Backups card says about Cairn's own backups. */
export interface CoverageView {
  /** Nightly backups are off (or never set up and nothing has run). */
  off: boolean;
  /** Nightly backups are on: the project's databases are in them. */
  included: boolean;
  lastRunAt: string | null;
  lastRunFailed: boolean;
  lastSuccessAt: string | null;
  /** "No backup in the last N days." when the nightly job stopped. */
  stale: string | null;
  localOnly: boolean;
  pointInTime: { from: string; to: string | null } | null;
}

export function coverageView(c: ProjectBackupCoverage, now = Date.now()): CoverageView {
  const off = c.nightlyScheduled === false || (c.nightlyScheduled === null && !c.lastRunAt);
  return {
    off,
    included: c.nightlyScheduled === true,
    lastRunAt: off ? null : c.lastRunAt,
    lastRunFailed: !off && c.lastRunSucceeded === false,
    lastSuccessAt: c.lastSuccessAt,
    stale: backupStaleText(c.nightlyScheduled, c.lastSuccessAt, now),
    localOnly: !off && !c.offsite,
    pointInTime: c.pointInTime?.from ? c.pointInTime : null,
  };
}
