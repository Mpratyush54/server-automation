import { aggregateHeartbeats, HEARTBEAT_SAMPLE } from '../../../src/lib/heartbeat-aggregate';

describe('heartbeat aggregate (Resources card)', () => {
  it('computes the 5xx rate as total 5xx over total requests', () => {
    const agg = aggregateHeartbeats([
      { cpuPct: 10, memoryMb: 100, requestCount: 100, errors5xx: 1 },
      { cpuPct: 30, memoryMb: 300, requestCount: 300, errors5xx: 3 },
    ]);
    // 4 of 400 responses = 1%, not the average count of 2 shown as "2%".
    expect(agg.errorRate).toBeCloseTo(1, 10);
    expect(agg.cpuAvg).toBe(20);
    expect(agg.memoryAvg).toBe(200);
    expect(agg.samples).toBe(2);
  });

  it('returns null without request counts instead of 0%', () => {
    expect(aggregateHeartbeats([{ cpuPct: 5, errors5xx: 2 }]).errorRate).toBeNull();
    expect(aggregateHeartbeats([{ cpuPct: 5, requestCount: 0, errors5xx: 0 }]).errorRate).toBeNull();
  });

  it('skips heartbeats that did not report a value', () => {
    const agg = aggregateHeartbeats([
      { cpuPct: null, memoryMb: null, requestCount: null, errors5xx: null },
      { cpuPct: 8, memoryMb: 64, requestCount: 50, errors5xx: 0 },
    ]);
    expect(agg).toEqual({ cpuAvg: 8, memoryAvg: 64, errorRate: 0, samples: 2 });
  });

  it('has nulls and no samples when there are no heartbeats', () => {
    expect(aggregateHeartbeats([])).toEqual({ cpuAvg: null, memoryAvg: null, errorRate: null, samples: 0 });
  });

  it('averages the newest 20 heartbeats', () => {
    expect(HEARTBEAT_SAMPLE).toBe(20);
  });
});
