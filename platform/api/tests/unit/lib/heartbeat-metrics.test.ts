import { heartbeatMetrics } from '../../../src/lib/heartbeat-metrics';

describe('heartbeat metrics', () => {
  it('stores the numbers the SDK sent, including 0', () => {
    expect(heartbeatMetrics({ cpuPct: 0, memoryMb: 182.4, heapMb: 61.2, uptimeS: 30, requestCount: 12, avgResponseMs: 8.5, p95ResponseMs: 21, errors4xx: 1, errors5xx: 0 }))
      .toEqual({ cpuPct: 0, memoryMb: 182.4, heapMb: 61.2, uptimeS: 30, requestCount: 12, avgResponseMs: 8.5, p95ResponseMs: 21, errors4xx: 1, errors5xx: 0 });
  });

  it('stores null for values the SDK did not send, never a made-up number', () => {
    const m = heartbeatMetrics({});
    expect(Object.values(m).every((v) => v === null)).toBe(true);
    // The same input always gives the same document.
    expect(heartbeatMetrics({})).toEqual(m);
  });

  it('rejects values that are not finite, non-negative numbers', () => {
    expect(heartbeatMetrics({ cpuPct: 'abc', memoryMb: -5, heapMb: Infinity, requestCount: '7' })).toMatchObject({
      cpuPct: null, memoryMb: null, heapMb: null, requestCount: 7,
    });
  });
});
