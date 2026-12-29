import mongoose, { Schema, Document } from 'mongoose';

export interface ILog extends Document {
  projectId: string;
  environment: string;
  branch: string;
  commitSha: string;
  hostname: string;
  /** Service that wrote the log (SDK `serviceName`). */
  serviceName?: string;
  level: string;
  message: string;
  fields: Record<string, any>;
  timestamp: Date;
  /** Optional subject for GDPR delete (#47). */
  userId?: string;
  sessionId?: string;
}

const LogSchema = new Schema<ILog>({
  projectId: { type: String, required: true, index: true },
  environment: String,
  branch: String,
  commitSha: String,
  hostname: String,
  serviceName: String,
  level: { type: String, required: true },
  message: { type: String, required: true },
  fields: { type: Schema.Types.Mixed },
  timestamp: { type: Date, default: Date.now },
  userId: { type: String, index: true },
  sessionId: { type: String, index: true },
}, { collection: 'logs' });

/**
 * Backstop TTL at the longest retention a project can choose (365 days). The
 * log-retention leader job deletes each project's logs past its own `logs`
 * retention (default 30 days); lib/log-retention also moves the TTL of databases
 * created by older releases (30 days) with collMod.
 */
export const LOG_TTL_SECONDS = 365 * 86_400;
LogSchema.index({ timestamp: -1 }, { expireAfterSeconds: LOG_TTL_SECONDS });
LogSchema.index({ projectId: 1, environment: 1, timestamp: -1 });
/** Per-project retention deletes (projectId + timestamp range). */
LogSchema.index({ projectId: 1, timestamp: 1 });
LogSchema.index({ projectId: 1, serviceName: 1, timestamp: -1 });
LogSchema.index({ projectId: 1, userId: 1 });
LogSchema.index({ projectId: 1, sessionId: 1 });
export const LogModel = mongoose.model<ILog>('Log', LogSchema);
