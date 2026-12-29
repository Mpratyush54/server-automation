import axios from 'axios';
import { scrubValue, type ScrubOptions } from './pii-scrub';
import { backendUrl, lokiScopeMode, observabilityEnabled } from './observability-config';
import { PROJECT_LABEL } from './observability-scope';

/**
 * Forward SDK logs (POST /sdk/logs, /logs/ingest) to Loki so they show in Observability.
 *
 * Streams use the labels the observability queries scope on: `platform_project_id`
 * (structured metadata instead when OBSERVABILITY_LOKI_SCOPE=metadata), `service_name`,
 * `deployment_environment` and `level`. Nothing per-request (host, commit, user) becomes a
 * label, to keep stream cardinality low. Each line keeps the log's own timestamp.
 */

/** Loki is reachable: the observability profile is installed or a Loki URL is set. */
function lokiConfigured(): boolean {
  return observabilityEnabled() || !!(process.env.OBSERVABILITY_LOKI_URL || process.env.LOKI_URL);
}

const label = (v: unknown, max = 128): string | undefined => {
  if (v === undefined || v === null || v === '') return undefined;
  return String(v).slice(0, max);
};

/** Nanosecond epoch string for a log timestamp (falls back to now when missing/invalid). */
export function lokiTimestampNs(ts: unknown): string {
  const d = ts instanceof Date ? ts : ts !== undefined && ts !== null && ts !== '' ? new Date(ts as any) : new Date();
  const ms = Number.isNaN(d.getTime()) ? Date.now() : d.getTime();
  return `${ms}000000`;
}

export async function forwardToLoki(logs: any[], scrubOpts?: ScrubOptions): Promise<void> {
  if (!logs.length || !lokiConfigured()) return;
  try {
    const metadataMode = lokiScopeMode() === 'metadata';
    // Lines grouped per label set, for this one push only.
    const byStream: Record<string, { stream: Record<string, string>; values: any[] }> = {};
    for (const log of logs) {
      const scrubbed = scrubOpts ? scrubValue(log, { ...scrubOpts, target: 'logs' }) : log;
      const projectId = label(scrubbed.projectId);
      const stream: Record<string, string> = {};
      if (projectId && !metadataMode) stream[PROJECT_LABEL] = projectId;
      const service = label(scrubbed.serviceName);
      if (service) stream.service_name = service;
      const env = label(scrubbed.environment, 64);
      if (env) stream.deployment_environment = env;
      stream.level = (label(scrubbed.level, 16) || 'INFO').toLowerCase();
      if (!stream.service_name) stream.service_name = 'sdk';

      const value: any[] = [lokiTimestampNs(scrubbed.timestamp), JSON.stringify(scrubbed)];
      if (projectId && metadataMode) value.push({ [PROJECT_LABEL]: projectId });

      const key = JSON.stringify(stream);
      (byStream[key] ??= { stream, values: [] }).values.push(value);
    }
    await axios.post(`${backendUrl('loki')}/loki/api/v1/push`, { streams: Object.values(byStream) }, { timeout: 3000 });
  } catch { /* best-effort forward */ }
}
