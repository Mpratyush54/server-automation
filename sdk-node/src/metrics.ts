import { AxiosInstance } from 'axios';

// Minimal compatible interfaces — works with Express, Fastify, NestJS, raw http.IncomingMessage
export interface IncomingReq {
  path?: string;
  url?: string;
  method: string;
}

export interface OutgoingRes {
  statusCode: number;
  on(event: 'finish', listener: () => void): this;
}

export type NextFn = (err?: any) => void;

const ID_SEGMENT = [
  /^\d+$/, // numeric ids
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i, // uuid
];

/**
 * Normalize a URL path for metrics: strip the query string and replace whole numeric or
 * UUID segments with `:id`. `/users/42` becomes `/users/:id`; `/2fa` and `/v2` stay as they are.
 */
export function normalizePath(path: string): string {
  const clean = String(path || '/').replace(/[?#].*$/, '');
  return clean
    .split('/')
    .map((seg) => (seg && ID_SEGMENT.some((re) => re.test(seg)) ? ':id' : seg))
    .join('/')
    .replace(/\/+$/, '') || '/';
}

export interface ApiMetricEntry {
  route: string;
  method: string;
  statusCode: number;
  durationMs: number;
  memoryDeltaBytes: number;
  environment: string;
  timestamp: string;
}

/** Request totals since the previous heartbeat (only when requests are recorded). */
export interface RequestWindow {
  requestCount: number;
  avgResponseMs: number | null;
  p95ResponseMs: number | null;
  errors4xx: number;
  errors5xx: number;
}

/** Durations kept per heartbeat window for the p95; counts and averages use every request. */
const WINDOW_SAMPLE_CAP = 5000;

export class MetricsClient {
  private buffer: ApiMetricEntry[] = [];
  private tracking = false;
  private window = { count: 0, totalMs: 0, durations: [] as number[], errors4xx: 0, errors5xx: 0 };
  private flushInterval?: ReturnType<typeof setInterval>;
  private http?: AxiosInstance;
  private projectId?: string;
  private environment?: string;
  private sdkVersion = '1.0.0';

  configure(http: AxiosInstance, projectId: string, environment: string) {
    this.http = http;
    this.projectId = projectId;
    this.environment = environment;
    // Started lazily (not at import time) and unref'd so it never keeps the process alive.
    if (!this.flushInterval) {
      this.flushInterval = setInterval(() => this.flush(), 5000);
      (this.flushInterval as any).unref?.();
    }
  }

  // Express middleware — zero latency, attaches to res.on('finish')
  middleware() {
    return (req: IncomingReq, res: OutgoingRes, next: NextFn) => {
      const startTime = process.hrtime.bigint();
      const memBefore = process.memoryUsage().heapUsed;

      res.on('finish', () => {
        const durationNs = Number(process.hrtime.bigint() - startTime);
        const durationMs = Math.round(durationNs / 1_000_000);
        const memAfter = process.memoryUsage().heapUsed;
        const memDelta = memAfter - memBefore;
        const route = normalizePath(req.path || req.url || '/');

        this.record({
          route,
          method: req.method,
          statusCode: res.statusCode,
          durationMs,
          memoryDeltaBytes: memDelta,
          environment: this.environment || 'production',
          timestamp: new Date().toISOString(),
        });
      });

      next();
    };
  }

  record(entry: ApiMetricEntry) {
    this.tracking = true;
    const w = this.window;
    w.count++;
    w.totalMs += entry.durationMs;
    if (w.durations.length < WINDOW_SAMPLE_CAP) w.durations.push(entry.durationMs);
    if (entry.statusCode >= 500) w.errors5xx++;
    else if (entry.statusCode >= 400) w.errors4xx++;
    this.buffer.push(entry);
    if (this.buffer.length >= 100) this.flush();
  }

  /**
   * Request totals since the last call, then start a new window. null when this
   * process never recorded a request (no middleware), so the heartbeat leaves the
   * fields out instead of reporting zero traffic.
   */
  takeWindow(): RequestWindow | null {
    if (!this.tracking) return null;
    const w = this.window;
    this.window = { count: 0, totalMs: 0, durations: [], errors4xx: 0, errors5xx: 0 };
    if (w.count === 0) return { requestCount: 0, avgResponseMs: null, p95ResponseMs: null, errors4xx: 0, errors5xx: 0 };
    const sorted = w.durations.sort((a, b) => a - b);
    const p95 = sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)];
    return {
      requestCount: w.count,
      avgResponseMs: Math.round((w.totalMs / w.count) * 10) / 10,
      p95ResponseMs: p95,
      errors4xx: w.errors4xx,
      errors5xx: w.errors5xx,
    };
  }

  private async flush(): Promise<void> {
    if (this.buffer.length === 0 || !this.http || !this.projectId) return;
    const batch = this.buffer.splice(0);
    try {
      await this.http.post('/api/sdk/api-metrics', {
        projectId: this.projectId,
        metrics: batch,
      });
    } catch {
      // Re-queue up to 500 entries max to avoid memory bloat
      if (this.buffer.length < 500) this.buffer.unshift(...batch.slice(0, 50));
    }
  }

  stop(): void {
    if (this.flushInterval) clearInterval(this.flushInterval);
    this.flushInterval = undefined;
    this.flush();
  }
}

export const metricsClient = new MetricsClient();
