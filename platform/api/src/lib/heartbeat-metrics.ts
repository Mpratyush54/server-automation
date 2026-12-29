/** Heartbeat fields stored in metrics_raw (POST /api/sdk/heartbeat). */

/** A finite, non-negative number from the SDK, else null (never a made-up value). */
function metricValue(v: unknown): number | null {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
  return Number.isFinite(n) && n >= 0 ? n : null;
}

/**
 * The resource and request numbers of one heartbeat. A value the SDK did not
 * send is stored as null so the portal shows "—" instead of a guess.
 */
export function heartbeatMetrics(body: Record<string, any>) {
  return {
    cpuPct: metricValue(body.cpuPct),
    memoryMb: metricValue(body.memoryMb),
    heapMb: metricValue(body.heapMb),
    uptimeS: metricValue(body.uptimeS),
    requestCount: metricValue(body.requestCount),
    avgResponseMs: metricValue(body.avgResponseMs),
    p95ResponseMs: metricValue(body.p95ResponseMs),
    errors4xx: metricValue(body.errors4xx),
    errors5xx: metricValue(body.errors5xx),
  };
}
