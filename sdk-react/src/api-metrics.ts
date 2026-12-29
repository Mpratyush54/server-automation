/**
 * Browser API metrics: route normalization and a small batcher that posts
 * `{ projectId, metrics: [...] }` to `POST /api/sdk/api-metrics`.
 *
 * NOTE: shared verbatim between sdk-react and sdk-angular.
 */

export interface ApiMetric {
  route: string;
  method: string;
  statusCode: number;
  durationMs: number;
  environment: string;
  timestamp: string;
}

export interface ApiMetricsBody {
  projectId: string;
  metrics: ApiMetric[];
}

export interface ApiMetricsBatcherOptions {
  projectId: string;
  /** Posts one batch. `unloading` is true when the page is going away. Must not throw. */
  send: (body: ApiMetricsBody, unloading: boolean) => void;
  /** Flush after this many ms (default 5000). */
  flushMs?: number;
  /** Flush as soon as this many metrics are queued (default 20). */
  maxBatch?: number;
  /** Window-like object for the `pagehide` flush. Defaults to the global window. */
  win?: { addEventListener?: Function; removeEventListener?: Function } | null;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

const ABSOLUTE = /^([a-z][a-z0-9+.-]*:)?\/\/[^/?#]*/i;
const ID_SEGMENT = [
  /^\d+$/, // numeric ids
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i, // uuid
  /^[0-9a-f]{24}$/i, // Mongo object ids
];

/**
 * Turn a request URL into a low-cardinality route: drop the origin, query and
 * hash, and replace whole numeric / uuid / object-id segments with `:id`.
 * `https://api.example.com/users/42?x=1` becomes `/users/:id`; `/2fa` stays `/2fa`.
 */
export function normalizeApiRoute(url: string): string {
  let path = String(url || '').trim().replace(ABSOLUTE, '');
  path = path.split(/[?#]/)[0] || '/';
  if (!path.startsWith('/')) path = '/' + path;
  return path
    .split('/')
    .map((seg) => (seg && ID_SEGMENT.some((re) => re.test(seg)) ? ':id' : seg))
    .join('/');
}

/** POST a batch with `fetch(..., { keepalive: true })` so it survives page unload. */
export function sendWithKeepalive(url: string, token: string | undefined, body: ApiMetricsBody): boolean {
  if (typeof fetch !== 'function') return false;
  try {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (token) headers.Authorization = `Bearer ${token}`;
    void fetch(url, { method: 'POST', headers, body: JSON.stringify(body), keepalive: true, credentials: 'omit' }).catch(() => {});
    return true;
  } catch {
    return false;
  }
}

/**
 * Queues metrics and posts them in batches: every `flushMs`, as soon as
 * `maxBatch` are queued, and once more on `pagehide`. Never throws.
 */
export class ApiMetricsBatcher {
  private queue: ApiMetric[] = [];
  private timer: unknown = null;
  private readonly flushMs: number;
  private readonly maxBatch: number;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (handle: unknown) => void;
  private readonly win: ApiMetricsBatcherOptions['win'];
  private readonly onPageHide = () => this.flush(true);

  constructor(private readonly opts: ApiMetricsBatcherOptions) {
    this.flushMs = opts.flushMs ?? 5000;
    this.maxBatch = Math.max(1, opts.maxBatch ?? 20);
    this.setTimer = opts.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = opts.clearTimer ?? ((h) => clearTimeout(h as any));
    this.win = opts.win !== undefined ? opts.win : typeof window !== 'undefined' ? (window as any) : null;
    try {
      this.win?.addEventListener?.('pagehide', this.onPageHide);
    } catch {
      /* no window */
    }
  }

  /** Metrics waiting to be sent. */
  get pending(): number {
    return this.queue.length;
  }

  add(metric: ApiMetric): void {
    this.queue.push(metric);
    if (this.queue.length >= this.maxBatch) this.flush();
    else if (!this.timer) this.timer = this.setTimer(() => this.flush(), this.flushMs);
  }

  flush(unloading = false): void {
    if (this.timer) {
      this.clearTimer(this.timer);
      this.timer = null;
    }
    if (!this.queue.length) return;
    const metrics = this.queue.splice(0, this.queue.length);
    try {
      this.opts.send({ projectId: this.opts.projectId, metrics }, unloading);
    } catch {
      /* telemetry must never break the app */
    }
  }

  /** Send what is queued and stop listening for `pagehide`. */
  stop(): void {
    this.flush();
    try {
      this.win?.removeEventListener?.('pagehide', this.onPageHide);
    } catch {
      /* no window */
    }
  }
}
