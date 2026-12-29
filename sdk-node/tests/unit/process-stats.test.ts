import { ProcessSampler } from '../../src/process-stats';
import { MetricsClient } from '../../src/metrics';

const MB = 1024 * 1024;

describe('ProcessSampler', () => {
  it('reports real process memory and CPU from process.cpuUsage deltas', () => {
    let t = 0n;
    let cpu = { user: 0, system: 0 };
    const sampler = new ProcessSampler({
      now: () => t,
      cpuUsage: () => cpu,
      memoryUsage: () => ({ rss: 200 * MB, heapUsed: 64.25 * MB }),
    });
    // First sample has no baseline yet.
    expect(sampler.sample()).toEqual({ memoryMb: 200, heapMb: 64.3, cpuPct: null });
    // 10 s later the process used 2.5 s of CPU (user + system) = 25% of one core.
    t = 10_000_000_000n;
    cpu = { user: 2_000_000, system: 500_000 };
    expect(sampler.sample().cpuPct).toBe(25);
  });

  it('reads this process by default, not the whole node', () => {
    const s = new ProcessSampler().sample();
    expect(s.memoryMb).toBeGreaterThan(0);
    expect(s.heapMb).toBeGreaterThan(0);
    expect(s.memoryMb).toBeCloseTo(process.memoryUsage().rss / MB, -2);
  });
});

describe('MetricsClient request window', () => {
  const entry = (statusCode: number, durationMs: number) => ({
    route: '/x', method: 'GET', statusCode, durationMs, memoryDeltaBytes: 0, environment: 'production', timestamp: new Date().toISOString(),
  });

  it('is null when the middleware never recorded a request', () => {
    expect(new MetricsClient().takeWindow()).toBeNull();
  });

  it('counts requests, latency and errors since the last heartbeat, then resets', () => {
    const m = new MetricsClient();
    for (let i = 1; i <= 20; i++) m.record(entry(200, i * 10));
    m.record(entry(404, 10));
    m.record(entry(503, 10));
    const w = m.takeWindow()!;
    expect(w.requestCount).toBe(22);
    expect(w.errors4xx).toBe(1);
    expect(w.errors5xx).toBe(1);
    expect(w.avgResponseMs).toBeCloseTo((10 * 210 + 20) / 22, 1);
    expect(w.p95ResponseMs).toBe(190);
    // A quiet interval reports zero requests, not missing data.
    expect(m.takeWindow()).toEqual({ requestCount: 0, avgResponseMs: null, p95ResponseMs: null, errors4xx: 0, errors5xx: 0 });
    m.stop();
  });
});
