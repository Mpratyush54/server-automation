import type { HeartbeatAggregateDto } from '../contracts/metrics';

/**
 * Resources card on a project's Monitoring tab: averages over the newest SDK
 * heartbeats. A value no heartbeat reported is null, never 0 or a guess.
 */

/** Heartbeats the Resources card averages (newest first). */
export const HEARTBEAT_SAMPLE = 20;

export interface HeartbeatRow {
  cpuPct?: number | null;
  memoryMb?: number | null;
  requestCount?: number | null;
  errors5xx?: number | null;
}

/** The GET /metrics/aggregated body (src/contracts/metrics.ts). */
export type HeartbeatAggregate = HeartbeatAggregateDto;

const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

function average(values: unknown[]): number | null {
  const nums = values.filter(isNum);
  return nums.length ? nums.reduce((a, b) => a + b, 0) / nums.length : null;
}

export function aggregateHeartbeats(rows: HeartbeatRow[]): HeartbeatAggregate {
  let requests = 0;
  let errors = 0;
  for (const r of rows) {
    // Only heartbeats that report both counts: a 5xx count alone has no denominator.
    if (isNum(r.requestCount) && isNum(r.errors5xx)) {
      requests += r.requestCount;
      errors += r.errors5xx;
    }
  }
  return {
    cpuAvg: average(rows.map((r) => r.cpuPct)),
    memoryAvg: average(rows.map((r) => r.memoryMb)),
    errorRate: requests > 0 ? (errors / requests) * 100 : null,
    samples: rows.length,
  };
}
