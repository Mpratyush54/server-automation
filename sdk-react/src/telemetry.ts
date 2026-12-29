import axios, { AxiosInstance } from 'axios';
import type { PlatformConfig } from './context';
import { ApiMetricsBatcher, ApiMetricsBatcherOptions, normalizeApiRoute, sendWithKeepalive } from './api-metrics';

/** Headers for every Platform SDK API call. */
export function platformHeaders(config: PlatformConfig): Record<string, string> {
  return config.token ? { Authorization: `Bearer ${config.token}` } : {};
}

/** Dedicated client for SDK telemetry; has no interceptors so it can never meter itself. */
export function createTelemetryClient(config: PlatformConfig): AxiosInstance {
  return axios.create({ baseURL: config.apiBase, headers: platformHeaders(config) });
}

function isSdkRoute(url: string | undefined): boolean {
  return !!url && /(^|\/)api\/sdk\//.test(url);
}

export interface AttachMetricsOptions {
  /** Flush after this many ms (default 5000). */
  flushMs?: number;
  /** Flush as soon as this many metrics are queued (default 20). */
  maxBatch?: number;
  /** Window-like object for the `pagehide` flush (tests). Defaults to the global window. */
  win?: ApiMetricsBatcherOptions['win'];
}

/** Low-cardinality, credential-free route for a metered request. */
export function metricRoute(url: string | undefined): string {
  return redactSensitive(normalizeApiRoute(url || ''));
}

/**
 * Meter every request made through `api`, posting metrics in batches with
 * `telemetry` (a different instance). Returns a function that removes the
 * interceptors and sends anything still queued.
 */
export function attachMetrics(
  api: AxiosInstance,
  telemetry: AxiosInstance,
  config: PlatformConfig,
  options: AttachMetricsOptions = {},
): () => void {
  const environment = config.environment || 'production';
  const metricsUrl = `${(config.apiBase || '').replace(/\/+$/, '')}/api/sdk/api-metrics`;
  const batcher = new ApiMetricsBatcher({
    projectId: config.projectId,
    flushMs: options.flushMs,
    maxBatch: options.maxBatch,
    win: options.win,
    send: (body, unloading) => {
      // sendBeacon cannot carry the Bearer token, so use a keepalive fetch on page unload.
      if (unloading && sendWithKeepalive(metricsUrl, config.token, body)) return;
      telemetry.post('/api/sdk/api-metrics', body).catch(() => {});
    },
  });

  const record = (url: string | undefined, method: string | undefined, statusCode: number, start: number | undefined) => {
    batcher.add({
      route: metricRoute(url),
      method: (method || 'get').toUpperCase(),
      statusCode,
      durationMs: Date.now() - (start || Date.now()),
      environment,
      timestamp: new Date().toISOString(),
    });
  };

  const reqId = api.interceptors.request.use((cfg) => {
    (cfg as any).__startTime = Date.now();
    return cfg;
  });

  const resId = api.interceptors.response.use(
    (res) => {
      if (!isSdkRoute(res.config.url)) {
        record(res.config.url, res.config.method, res.status, (res.config as any).__startTime);
      }
      return res;
    },
    (err) => {
      if (err.config && !isSdkRoute(err.config.url)) {
        record(err.config.url, err.config.method, err.response?.status || 0, (err.config as any).__startTime);
      }
      return Promise.reject(err);
    },
  );

  return () => {
    api.interceptors.request.eject(reqId);
    api.interceptors.response.eject(resId);
    batcher.stop();
  };
}

const REDACTIONS: Array<[RegExp, string]> = [
  [/(authorization\s*[:=]\s*)(bearer|basic)?\s*[^\s,;"'}]+/gi, '$1[REDACTED]'],
  [/\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]+/gi, '$1 [REDACTED]'],
  [/\b(sdk_(?:live|test)_|plat_agent_)[A-Za-z0-9._-]+/g, '$1[REDACTED]'],
  [/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, '[REDACTED_JWT]'],
  [/((?:set-)?cookie\s*[:=]\s*)[^\n]+/gi, '$1[REDACTED]'],
  [
    /(["']?\b(?:password|passwd|pwd|secret|token|api[_-]?key|access[_-]?token|refresh[_-]?token|session(?:id)?)\b["']?\s*[:=]\s*["']?)[^\s"',;&}]+/gi,
    '$1[REDACTED]',
  ],
];

/** Strip credentials (Authorization/Bearer values, SDK tokens, JWTs, cookies, password-like fields). */
export function redactSensitive(text: string): string {
  let out = text;
  for (const [pattern, replacement] of REDACTIONS) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

/**
 * Elements that hold secrets or payment data (password / credit-card / one-time-code
 * fields and anything marked `data-platform-mask`). Used by `maskSensitiveInputs`
 * and by RUM click tracking.
 */
export const SENSITIVE_INPUT_SELECTOR = [
  'input[type="password"]',
  'input[autocomplete^="cc-"]',
  'input[autocomplete="one-time-code"]',
  'input[autocomplete="current-password"]',
  'input[autocomplete="new-password"]',
  '[data-platform-mask]',
].join(',');

/**
 * Blank out sensitive form fields in a (cloned) document before it is rendered
 * to a screenshot: password inputs, credit-card/one-time-code autocomplete
 * fields, and anything marked `data-platform-mask`.
 */
export function maskSensitiveInputs(doc: Pick<Document, 'querySelectorAll'>): number {
  const nodes = doc.querySelectorAll(SENSITIVE_INPUT_SELECTOR);
  nodes.forEach((node: any) => {
    if ('value' in node) {
      node.value = '';
      node.setAttribute?.('value', '');
    } else {
      node.textContent = '••••';
    }
  });
  return nodes.length;
}
