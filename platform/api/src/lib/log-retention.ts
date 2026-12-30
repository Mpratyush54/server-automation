/**
 * Per-project log retention for Cairn's own log store (MongoDB `logs`, #47).
 *
 * The Privacy page's `logs` retention used to reach only Loki; the Mongo collection
 * kept every log for a fixed 30-day TTL. An hourly leader job now deletes each
 * project's logs older than its `logs` retention (override, else the cluster default,
 * 30 days) in bounded batches. The TTL index stays as a backstop at the longest
 * retention a project can choose (365 days).
 *
 * Databases created by older releases have the TTL index at 30 days. Mongo refuses
 * to create the same index with other options, so the job changes it in place with
 * collMod (no drop and rebuild, logs stay protected by the TTL throughout), then
 * creates any index the schema declares that is missing.
 */
import mongoose from 'mongoose';
import type { DataSource } from 'typeorm';
import { getDb } from '../config/database';
import { connectMongo } from '../config/mongoose';
import { LOG_TTL_SECONDS, LogModel } from '../schemas/Log';
import { clampRetentionDays, defaultRetentionDays } from './privacy-settings';
import { registerLeaderJob } from './scheduler';

export const LOG_RETENTION_JOB = 'log-retention';
const DAY_MS = 86_400_000;
const TTL_KEY = { timestamp: -1 } as const;

export const logRetentionSettings = (env: NodeJS.ProcessEnv = process.env) => ({
  batchSize: clampInt(env.LOG_RETENTION_BATCH, 5_000, 100, 50_000),
  /** Per scope and run; the rest is picked up by the next hourly run. */
  maxBatches: clampInt(env.LOG_RETENTION_MAX_BATCHES, 20, 1, 1_000),
});

function clampInt(raw: unknown, def: number, min: number, max: number): number {
  const n = Number(raw);
  return Number.isInteger(n) && n >= min && n <= max ? n : def;
}

type Query = Pick<DataSource, 'query'>;

/** What the job needs from the Mongo `logs` collection (a fake in tests). */
export interface LogCollection {
  indexes(): Promise<Array<{ name?: string; key: Record<string, unknown>; expireAfterSeconds?: number }>>;
  find(filter: object, options: { projection: object; limit: number }): { toArray(): Promise<Array<{ _id: unknown }>> };
  deleteMany(filter: object): Promise<{ deletedCount?: number }>;
}

export interface LogRetentionDeps {
  db: Query;
  collection: LogCollection;
  /** db.command on the Mongo database (collMod). */
  command: (cmd: Record<string, unknown>) => Promise<unknown>;
  /** Creates the schema's indexes that are missing (LogModel.createIndexes). */
  createIndexes: () => Promise<unknown>;
}

/** Projects with a `logs` retention override, in days. */
export async function logRetentionOverrides(db: Query): Promise<Record<string, number>> {
  const rows: { project_id: string; days: string }[] = await db.query(
    `SELECT project_id, retention_days->>'logs' AS days FROM telemetry_privacy_settings
      WHERE jsonb_typeof(retention_days->'logs') = 'number'`,
  );
  const fallback = defaultRetentionDays().logs;
  const out: Record<string, number> = {};
  for (const r of rows) out[String(r.project_id)] = clampRetentionDays(r.days, fallback);
  return out;
}

const isTtlKey = (key: Record<string, unknown>) => {
  const fields = Object.keys(key || {});
  return fields.length === 1 && fields[0] === 'timestamp' && Number(key.timestamp) === -1;
};

/**
 * Bring the TTL index to LOG_TTL_SECONDS. Returns what it did. A missing collection
 * (fresh install, no logs yet) is left to createIndexes.
 */
export async function ensureLogTtl(deps: Pick<LogRetentionDeps, 'collection' | 'command' | 'createIndexes'>): Promise<'updated' | 'unchanged' | 'missing'> {
  let result: 'updated' | 'unchanged' | 'missing' = 'missing';
  let indexes: Awaited<ReturnType<LogCollection['indexes']>> = [];
  try {
    indexes = await deps.collection.indexes();
  } catch (err: any) {
    if (err?.codeName !== 'NamespaceNotFound' && err?.code !== 26) throw err;
  }
  const ttl = indexes.find((i) => isTtlKey(i.key) && i.expireAfterSeconds !== undefined);
  if (ttl) {
    result = 'unchanged';
    if (Number(ttl.expireAfterSeconds) !== LOG_TTL_SECONDS) {
      await deps.command({ collMod: 'logs', index: { keyPattern: TTL_KEY, expireAfterSeconds: LOG_TTL_SECONDS } });
      result = 'updated';
    }
  }
  await deps.createIndexes();
  return result;
}

/** Delete matching logs in batches of `batchSize` ids (at most `maxBatches` per call). */
export async function deleteLogsInBatches(collection: LogCollection, filter: object, batchSize: number, maxBatches: number): Promise<number> {
  let total = 0;
  for (let i = 0; i < maxBatches; i++) {
    const ids = (await collection.find(filter, { projection: { _id: 1 }, limit: batchSize }).toArray()).map((d) => d._id);
    if (!ids.length) break;
    const res = await collection.deleteMany({ _id: { $in: ids } });
    total += Number(res?.deletedCount || 0);
    if (ids.length < batchSize) break;
  }
  return total;
}

/** Filters per scope: each project with an override, then every other project at the default. */
export function logRetentionScopes(overrides: Record<string, number>, defaultDays: number, now: Date): object[] {
  const before = (days: number) => ({ $lt: new Date(now.getTime() - days * DAY_MS) });
  const out: object[] = Object.entries(overrides).map(([projectId, days]) => ({ projectId, timestamp: before(days) }));
  out.push({ projectId: { $nin: Object.keys(overrides) }, timestamp: before(defaultDays) });
  return out;
}

async function defaultDeps(): Promise<LogRetentionDeps> {
  await connectMongo();
  const mongoDb = mongoose.connection.db;
  if (!mongoDb) throw new Error('MongoDB is not connected');
  return {
    db: await getDb(),
    collection: LogModel.collection as unknown as LogCollection,
    command: (cmd) => mongoDb.command(cmd),
    createIndexes: () => LogModel.createIndexes(),
  };
}

export async function runLogRetention(
  now: Date = new Date(),
  deps?: LogRetentionDeps,
  settings = logRetentionSettings(),
): Promise<{ deleted: number; ttl: 'updated' | 'unchanged' | 'missing' }> {
  const d = deps || (await defaultDeps());
  const ttl = await ensureLogTtl(d);
  if (ttl === 'updated') console.log(`[log-retention] logs TTL index set to ${LOG_TTL_SECONDS / 86_400} days`);
  const overrides = await logRetentionOverrides(d.db);
  let deleted = 0;
  for (const filter of logRetentionScopes(overrides, defaultRetentionDays().logs, now)) {
    deleted += await deleteLogsInBatches(d.collection, filter, settings.batchSize, settings.maxBatches);
  }
  if (deleted) console.log(`[log-retention] deleted ${deleted} log(s) past project retention`);
  return { deleted, ttl };
}

export function startLogRetention(): void {
  registerLeaderJob({
    name: LOG_RETENTION_JOB,
    intervalMs: 60 * 60_000,
    initialDelayMs: 9 * 60_000,
    run: async () => { await runLogRetention(); },
  });
}
