import {
  assembleEnvMetrics,
  bandwidthAvailable,
  bytesToGb,
  coreSecondsToHours,
  dayWindow,
  memoryByteSecondsToGbHours,
  memoryBytesToGbHours,
  metricsFromPromVectors,
  periodTotals,
  previousUtcDay,
  promRegex,
  sumRollupMetrics,
  usageQueries,
  utcDay,
} from '../../../src/lib/usage-metrics';

describe('usage-metrics rollup math', () => {
  it('converts core-seconds and memory bytes into billing units', () => {
    expect(coreSecondsToHours(7200)).toBe(2);
    expect(memoryBytesToGbHours(2 * 1024 ** 3, 24)).toBe(48);
    expect(bytesToGb(5 * 1024 ** 3)).toBe(5);
  });

  it('builds PromQL scoped to the given namespaces and hosts', () => {
    const q = usageQueries(['shop-prod-abc', 'shop-stg-def'], ['shop-prod-abc.example.com']);
    expect(q.cpu).toContain('namespace=~"shop-prod-abc|shop-stg-def"');
    expect(q.cpu).toContain('container_cpu_usage_seconds_total');
    expect(q.memory).toContain('container_memory_working_set_bytes');
    expect(q.pvc).toContain('kubelet_volume_stats_used_bytes');
    expect(q.ingress).toContain('nginx_ingress_controller_bytes_sent_sum{');
    expect(q.ingress).toContain('shop-prod-abc\\.example\\.com');
  });

  it('samples namespace memory every 5 minutes instead of adding per-pod day averages', () => {
    const q = usageQueries(['ns-a'], []);
    // Namespace total first, then a 5-minute subquery summed over the day.
    expect(q.memory).toBe(
      'sum_over_time((sum by (namespace) (container_memory_working_set_bytes{container!="",namespace=~"ns-a"}))[1d:300s]) * 300',
    );
    expect(q.memory).not.toContain('avg_over_time');
    // CPU stays a per-series increase: a replaced pod only counts while it ran.
    expect(q.cpu).toBe('sum by (namespace) (increase(container_cpu_usage_seconds_total{container!="",namespace=~"ns-a"}[1d]))');
    expect(usageQueries(['ns-a'], [], '6h').memory).toContain('[6h:300s]');
  });

  it('does not overcount memory on a deploy day', () => {
    // A 1 GiB pod ran 0:00-12:00, its 1 GiB replacement 12:00-24:00. The old
    // per-series averages added up to 2 GiB x 24 h = 48 GB-hours. Sampling the
    // namespace total every 5 minutes gives 1 GiB for 288 steps.
    const steps = 86_400 / 300;
    const byteSeconds = steps * 1024 ** 3 * 300;
    expect(memoryByteSecondsToGbHours(byteSeconds)).toBe(24);
  });

  it('escapes regex metacharacters in label matchers', () => {
    expect(promRegex(['a.b', 'c|d'])).toBe('a\\.b|c\\|d');
  });

  it('aggregates fixed Prometheus vectors within 5% of expected core-hours', () => {
    // 1.5 cores average over a day ≈ 1.5 * 86400 core-seconds.
    const cpuSeconds = 1.5 * 86_400;
    const { byNamespace, byHost } = metricsFromPromVectors({
      cpuByNs: new Map([['ns-a', cpuSeconds], ['ns-b', 3600]]),
      // 4 GiB for a whole day, as byte-seconds.
      memoryByteSecondsByNs: new Map([['ns-a', 4 * 1024 ** 3 * 86_400], ['ns-b', 1024 ** 3 * 3600]]),
      pvcBytesByNs: new Map([['ns-a', 10 * 1024 ** 3]]),
      ingressBytesByHost: new Map([['a.example.com', 2 * 1024 ** 3]]),
    });
    const a = byNamespace.get('ns-a')!;
    expect(a.cpuCoreHours).toBeCloseTo(36, 5); // 1.5 * 24
    expect(a.memoryGbHours).toBeCloseTo(96, 5); // 4 GiB * 24 h
    expect(a.pvcStorageGb).toBeCloseTo(10, 5);
    expect(byHost.get('a.example.com')).toBeCloseTo(2, 5);

    // Acceptance: within 5% of a hand-computed Prometheus-equivalent.
    const expectedCpu = cpuSeconds / 3600;
    expect(Math.abs(a.cpuCoreHours - expectedCpu) / expectedCpu).toBeLessThan(0.05);
  });

  it('assembles per-environment metrics and sums rollups', () => {
    const { byNamespace, byHost } = metricsFromPromVectors({
      cpuByNs: new Map([['ns-a', 3600]]),
      memoryByteSecondsByNs: new Map([['ns-a', 1024 ** 3 * 86_400]]),
      pvcBytesByNs: new Map([['ns-a', 1024 ** 3]]),
      ingressBytesByHost: new Map([['a.example.com', 1024 ** 3]]),
    });
    const m = assembleEnvMetrics({
      namespace: 'ns-a',
      host: 'a.example.com',
      byNamespace,
      byHost,
      objectStorageGb: 3,
      buildMinutes: 12,
    });
    expect(m).toMatchObject({
      cpuCoreHours: 1,
      memoryGbHours: 24,
      pvcStorageGb: 1,
      objectStorageGb: 3,
      ingressBandwidthGb: 1,
      buildMinutes: 12,
    });

    const summed = sumRollupMetrics([m, m], { storageMode: 'max' });
    expect(summed.cpuCoreHours).toBe(2);
    expect(summed.pvcStorageGb).toBe(1);
    expect(summed.objectStorageGb).toBe(3);
    expect(summed.ingressBandwidthGb).toBe(2);
  });

  it('sums environments per day before taking the storage peak', () => {
    const m = (pvc: number, cpu = 1) => ({ cpuCoreHours: cpu, memoryGbHours: 0, pvcStorageGb: pvc, objectStorageGb: 0, ingressBandwidthGb: 0, buildMinutes: 0 });
    const totals = periodTotals([
      { day: '2026-03-01', metrics: m(4) }, // production
      { day: '2026-03-01', metrics: m(3) }, // staging
      { day: '2026-03-02', metrics: m(5) },
    ]);
    // Largest day is 4 + 3 = 7 GB, not the largest single row (5 GB).
    expect(totals.pvcStorageGb).toBe(7);
    expect(totals.cpuCoreHours).toBe(3);
  });

  it('reports bandwidth only with the monitoring stack', () => {
    expect(bandwidthAvailable({})).toBe(false);
    expect(bandwidthAvailable({ PLATFORM_MONITORING: '' })).toBe(false);
    expect(bandwidthAvailable({ PLATFORM_MONITORING: 'enabled' })).toBe(true);
    expect(bandwidthAvailable({ PLATFORM_OBSERVABILITY: 'enabled' })).toBe(true);
  });

  it('computes UTC day windows', () => {
    expect(utcDay(new Date('2026-03-15T12:00:00Z'))).toBe('2026-03-15');
    expect(previousUtcDay(new Date('2026-03-15T00:30:00Z'))).toBe('2026-03-14');
    const w = dayWindow('2026-03-15');
    expect(w.end - w.start).toBe(86_400);
    expect(w.hours).toBe(24);
  });
});
