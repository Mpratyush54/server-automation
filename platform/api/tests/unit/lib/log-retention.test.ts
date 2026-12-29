/** Per-project log retention on Cairn's Mongo log store (#47). */
jest.mock('../../../src/config/database', () => ({ getDb: async () => { throw new Error('use the injected db'); } }));
jest.mock('../../../src/config/mongoose', () => ({ connectMongo: async () => { throw new Error('use the injected collection'); } }));

import {
  deleteLogsInBatches, ensureLogTtl, logRetentionScopes, runLogRetention, LogCollection,
} from '../../../src/lib/log-retention';
import { LOG_TTL_SECONDS, LogModel } from '../../../src/schemas/Log';

const NOW = new Date('2026-06-01T00:00:00Z');
const DAY = 86_400_000;
const P1 = 'aaaaaaaa-0000-4000-8000-000000000001';
const P2 = 'aaaaaaaa-0000-4000-8000-000000000002';

/** In-memory `logs` collection that understands the filters the job sends. */
function fakeCollection(docs: Array<{ _id: number; projectId: string; timestamp: Date }>, indexes: any[] = []) {
  const finds: Array<{ filter: any; limit: number }> = [];
  const matches = (d: any, f: any): boolean => {
    if (f._id?.$in) return f._id.$in.includes(d._id);
    if (typeof f.projectId === 'string' && d.projectId !== f.projectId) return false;
    if (f.projectId?.$nin && f.projectId.$nin.includes(d.projectId)) return false;
    return !(f.timestamp?.$lt) || d.timestamp < f.timestamp.$lt;
  };
  const collection: LogCollection = {
    indexes: async () => indexes,
    find: (filter: any, options: any) => {
      finds.push({ filter, limit: options.limit });
      return { toArray: async () => docs.filter((d) => matches(d, filter)).slice(0, options.limit).map((d) => ({ _id: d._id })) };
    },
    deleteMany: async (filter: any) => {
      const before = docs.length;
      for (let i = docs.length - 1; i >= 0; i--) if (matches(docs[i], filter)) docs.splice(i, 1);
      return { deletedCount: before - docs.length };
    },
  };
  return { collection, docs, finds };
}

const db = (rows: any[]) => ({ query: jest.fn(async () => rows) });
const ttlIndex = (seconds: number) => ({ name: 'timestamp_-1', key: { timestamp: -1 }, expireAfterSeconds: seconds });

describe('log retention', () => {
  const env = process.env.TELEMETRY_RETENTION_DAYS;
  beforeEach(() => { delete process.env.TELEMETRY_RETENTION_DAYS; });
  afterAll(() => { if (env === undefined) delete process.env.TELEMETRY_RETENTION_DAYS; else process.env.TELEMETRY_RETENTION_DAYS = env; });

  it('the schema TTL is the longest retention a project can choose, with a projectId+timestamp index', () => {
    expect(LOG_TTL_SECONDS).toBe(365 * 86_400);
    const idx = LogModel.schema.indexes();
    expect(idx).toContainEqual([{ timestamp: -1 }, expect.objectContaining({ expireAfterSeconds: LOG_TTL_SECONDS })]);
    expect(idx.map(([k]) => k)).toContainEqual({ projectId: 1, timestamp: 1 });
  });

  it('deletes each project past its own retention and the rest at the 30-day default', async () => {
    const at = (days: number) => new Date(NOW.getTime() - days * DAY);
    const { collection, docs } = fakeCollection([
      { _id: 1, projectId: P1, timestamp: at(8) },   // P1 keeps 7 days: deleted
      { _id: 2, projectId: P1, timestamp: at(6) },   // kept
      { _id: 3, projectId: P2, timestamp: at(100) }, // P2 keeps 365 days: kept
      { _id: 4, projectId: 'other', timestamp: at(31) }, // default 30: deleted
      { _id: 5, projectId: 'other', timestamp: at(29) }, // kept
    ], [ttlIndex(LOG_TTL_SECONDS)]);
    const res = await runLogRetention(NOW, {
      db: db([{ project_id: P1, days: '7' }, { project_id: P2, days: '365' }]) as any,
      collection, command: jest.fn(), createIndexes: jest.fn(),
    }, { batchSize: 100, maxBatches: 5 });
    expect(res).toEqual({ deleted: 2, ttl: 'unchanged' });
    expect(docs.map((d) => d._id)).toEqual([2, 3, 5]);
  });

  it('scopes: overrides by project, everyone else excluded from them at the default', () => {
    const scopes = logRetentionScopes({ [P1]: 7 }, 30, NOW) as any[];
    expect(scopes).toEqual([
      { projectId: P1, timestamp: { $lt: new Date(NOW.getTime() - 7 * DAY) } },
      { projectId: { $nin: [P1] }, timestamp: { $lt: new Date(NOW.getTime() - 30 * DAY) } },
    ]);
  });

  it('deletes in bounded batches and stops at maxBatches', async () => {
    const docs = Array.from({ length: 25 }, (_, i) => ({ _id: i, projectId: P1, timestamp: new Date(0) }));
    const { collection, finds } = fakeCollection(docs);
    expect(await deleteLogsInBatches(collection, { projectId: P1 }, 10, 2)).toBe(20);
    expect(finds).toHaveLength(2);
    expect(finds.every((f) => f.limit === 10)).toBe(true);
    expect(await deleteLogsInBatches(collection, { projectId: P1 }, 10, 5)).toBe(5);
  });

  it('upgrades the 30-day TTL of older installs in place with collMod (no drop)', async () => {
    const command = jest.fn().mockResolvedValue({ ok: 1 });
    const createIndexes = jest.fn().mockResolvedValue(undefined);
    const { collection } = fakeCollection([], [{ key: { _id: 1 }, name: '_id_' }, ttlIndex(2_592_000)]);
    expect(await ensureLogTtl({ collection, command, createIndexes })).toBe('updated');
    expect(command).toHaveBeenCalledWith({ collMod: 'logs', index: { keyPattern: { timestamp: -1 }, expireAfterSeconds: LOG_TTL_SECONDS } });
    expect(command.mock.calls[0][0]).not.toHaveProperty('drop');
    // collMod first, so creating the schema's indexes no longer conflicts.
    expect(command.mock.invocationCallOrder[0]).toBeLessThan(createIndexes.mock.invocationCallOrder[0]);
  });

  it('leaves a current TTL alone and handles a fresh install without a logs collection', async () => {
    const command = jest.fn();
    const createIndexes = jest.fn();
    expect(await ensureLogTtl({ collection: fakeCollection([], [ttlIndex(LOG_TTL_SECONDS)]).collection, command, createIndexes })).toBe('unchanged');
    const missing = fakeCollection([]).collection;
    missing.indexes = async () => { throw Object.assign(new Error('ns does not exist'), { code: 26, codeName: 'NamespaceNotFound' }); };
    expect(await ensureLogTtl({ collection: missing, command, createIndexes })).toBe('missing');
    expect(command).not.toHaveBeenCalled();
    expect(createIndexes).toHaveBeenCalledTimes(2);
  });

  it('follows the cluster default (TELEMETRY_RETENTION_DAYS) for projects without an override', async () => {
    process.env.TELEMETRY_RETENTION_DAYS = '14';
    const { collection, docs } = fakeCollection([
      { _id: 1, projectId: 'other', timestamp: new Date(NOW.getTime() - 15 * DAY) },
      { _id: 2, projectId: 'other', timestamp: new Date(NOW.getTime() - 13 * DAY) },
    ], [ttlIndex(LOG_TTL_SECONDS)]);
    await runLogRetention(NOW, { db: db([]) as any, collection, command: jest.fn(), createIndexes: jest.fn() }, { batchSize: 100, maxBatches: 5 });
    expect(docs.map((d) => d._id)).toEqual([2]);
  });
});
