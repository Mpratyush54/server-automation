// GENERATED FILE - do not edit.
// Source: platform/api/src/contracts (edit there, then run `node scripts/sync-contracts.mjs`).
import type { IsoDate } from './common';

/** One application log line (Mongo `logs`). */
export interface LogEntryDto {
  projectId: string;
  environment?: string;
  branch?: string;
  commitSha?: string;
  hostname?: string;
  /** Service that wrote the log (SDK `serviceName`). */
  serviceName?: string;
  /** As the SDK sent it: often upper case (`ERROR`). */
  level: string;
  message: string;
  fields?: Record<string, unknown>;
  timestamp: IsoDate;
  userId?: string;
  sessionId?: string;
}

/** GET /logs/search. */
export interface LogSearchDto {
  logs: LogEntryDto[];
  total: number;
}

/** GET /audit-logs: newest first; the next page cursor is the X-Next-Cursor header. */
export interface AuditLogDto {
  id: string;
  userId: string | null;
  action: string;
  targetType: string | null;
  targetId: string | null;
  metadata: Record<string, unknown> | null;
  ipAddress: string | null;
  performedAt: IsoDate;
}
