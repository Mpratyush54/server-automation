/**
 * What the browser SDKs report about their own configuration (table browser_sdk_status, one
 * row per project), and the diagnosis the portal shows next to an empty Heatmaps panel.
 *
 * The SDKs send, once per browser session:
 *   POST /api/sdk/heatmap/status  { heatmaps: { enabled: true, consent: 'granted'|'pending'|'denied' } }
 *   POST /api/sdk/replay/status   { replay: { sampleRate, onErrorSampleRate } }
 * Nothing about the visitor, the session or the page is sent or stored. Writes are throttled
 * in SQL (a row is rewritten at most once a minute per state), so busy sites cost one cheap
 * statement per session that is mostly a no-op.
 */
import type { DataSource } from 'typeorm';

type Queryable = Pick<DataSource, 'query'>;

export type HeatmapConsentReport = 'granted' | 'pending' | 'denied';

export interface BrowserSdkStatus {
  heatmapsReportedAt: Date | null;
  heatmapsGrantedAt: Date | null;
  heatmapsPendingAt: Date | null;
  replaySampleRate: number | null;
  replayOnErrorRate: number | null;
  replayReportedAt: Date | null;
}

/** `{ heatmaps: { enabled: true, consent } }` -> the consent state, or null when malformed. */
export function parseHeatmapStatus(body: unknown): HeatmapConsentReport | null {
  const h = (body as any)?.heatmaps;
  if (!h || typeof h !== 'object' || h.enabled !== true) return null;
  return h.consent === 'granted' || h.consent === 'pending' || h.consent === 'denied' ? h.consent : null;
}

const rate = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1 ? v : null);

/** `{ replay: { sampleRate, onErrorSampleRate } }` -> rates in 0..1, or null when malformed. */
export function parseReplayStatus(body: unknown): { sampleRate: number; onErrorSampleRate: number | null } | null {
  const r = (body as any)?.replay;
  if (!r || typeof r !== 'object') return null;
  const sampleRate = rate(r.sampleRate);
  if (sampleRate === null) return null;
  return { sampleRate, onErrorSampleRate: r.onErrorSampleRate === undefined ? null : rate(r.onErrorSampleRate) };
}

export async function recordHeatmapStatus(db: Queryable, projectId: string, consent: HeatmapConsentReport): Promise<void> {
  const granted = consent === 'granted';
  await db.query(
    `INSERT INTO browser_sdk_status AS s (project_id, heatmaps_reported_at, heatmaps_granted_at, heatmaps_pending_at)
     VALUES ($1, now(), CASE WHEN $2 THEN now() END, CASE WHEN $2 THEN NULL ELSE now() END)
     ON CONFLICT (project_id) DO UPDATE SET
       heatmaps_reported_at = now(),
       heatmaps_granted_at = COALESCE(EXCLUDED.heatmaps_granted_at, s.heatmaps_granted_at),
       heatmaps_pending_at = COALESCE(EXCLUDED.heatmaps_pending_at, s.heatmaps_pending_at)
     WHERE (EXCLUDED.heatmaps_granted_at IS NOT NULL AND (s.heatmaps_granted_at IS NULL OR s.heatmaps_granted_at < now() - interval '1 minute'))
        OR (EXCLUDED.heatmaps_pending_at IS NOT NULL AND (s.heatmaps_pending_at IS NULL OR s.heatmaps_pending_at < now() - interval '1 minute'))`,
    [projectId, granted],
  );
}

export async function recordReplayStatus(db: Queryable, projectId: string, r: { sampleRate: number; onErrorSampleRate: number | null }): Promise<void> {
  await db.query(
    `INSERT INTO browser_sdk_status AS s (project_id, replay_sample_rate, replay_on_error_rate, replay_reported_at)
     VALUES ($1, $2, $3, now())
     ON CONFLICT (project_id) DO UPDATE SET
       replay_sample_rate = EXCLUDED.replay_sample_rate,
       replay_on_error_rate = EXCLUDED.replay_on_error_rate,
       replay_reported_at = now()
     WHERE s.replay_reported_at IS NULL OR s.replay_reported_at < now() - interval '1 minute'
        OR s.replay_sample_rate IS DISTINCT FROM EXCLUDED.replay_sample_rate
        OR s.replay_on_error_rate IS DISTINCT FROM EXCLUDED.replay_on_error_rate`,
    [projectId, r.sampleRate, r.onErrorSampleRate],
  );
}

const date = (v: unknown): Date | null => (v ? new Date(v as any) : null);
const num = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));

export async function getBrowserSdkStatus(db: Queryable, projectId: string): Promise<BrowserSdkStatus | null> {
  const rows: any[] = await db.query(
    `SELECT heatmaps_reported_at, heatmaps_granted_at, heatmaps_pending_at, replay_sample_rate, replay_on_error_rate, replay_reported_at
       FROM browser_sdk_status WHERE project_id = $1`,
    [projectId],
  );
  const r = rows?.[0];
  if (!r) return null;
  return {
    heatmapsReportedAt: date(r.heatmaps_reported_at),
    heatmapsGrantedAt: date(r.heatmaps_granted_at),
    heatmapsPendingAt: date(r.heatmaps_pending_at),
    // real columns: round away float noise (0.1 comes back as 0.100000001)
    replaySampleRate: num(r.replay_sample_rate) === null ? null : Math.round(Number(r.replay_sample_rate) * 10000) / 10000,
    replayOnErrorRate: num(r.replay_on_error_rate) === null ? null : Math.round(Number(r.replay_on_error_rate) * 10000) / 10000,
    replayReportedAt: date(r.replay_reported_at),
  };
}

/**
 * Why the Heatmaps panel is empty, as a code the portal turns into a sentence:
 *  - `sdk-not-reporting`  no browser SDK has said heatmaps are on (in 30 days): set `heatmaps: true`;
 *  - `privacy-blocked`    the project's "Allow analytics by default" privacy setting is off, so
 *                         the API discards heatmap events from visitors without a recorded consent;
 *  - `consent-missing`    the SDK is configured but visitors have not given consent (lately);
 *  - `waiting-for-data`   a visitor gave consent recently: counts arrive within minutes;
 *  - `domain-missing`     like `sdk-not-reporting`, and the project has no app domain (environment
 *                         or project domain, or TELEMETRY_ALLOWED_ORIGINS), so no browser ingest
 *                         token is issued. Older SDKs only start heatmaps with that token.
 */
export type HeatmapDiagnosis = 'sdk-not-reporting' | 'privacy-blocked' | 'consent-missing' | 'waiting-for-data' | 'domain-missing';

const DAY = 86_400_000;

export function diagnoseHeatmaps(
  status: BrowserSdkStatus | null,
  opts: { analyticsDefault: boolean; now?: number; hasBrowserOrigin?: boolean },
): HeatmapDiagnosis {
  const now = opts.now ?? Date.now();
  const recent = (d: Date | null, ms: number) => !!d && now - d.getTime() <= ms;
  if (!status || !recent(status.heatmapsReportedAt, 30 * DAY)) return opts.hasBrowserOrigin === false ? 'domain-missing' : 'sdk-not-reporting';
  if (!opts.analyticsDefault) return 'privacy-blocked';
  if (recent(status.heatmapsGrantedAt, DAY)) return 'waiting-for-data';
  return 'consent-missing';
}

/**
 * Does the project have a browser origin for the RUM ingest token: an environment or project
 * domain (placeholder example.com hosts do not count), or TELEMETRY_ALLOWED_ORIGINS
 * (see allowedBrowserOrigins in telemetry-sdk-config.ts)?
 */
export async function projectHasBrowserOrigin(db: Queryable, projectId: string): Promise<boolean> {
  const rows: any[] = await db.query(
    `SELECT (
       EXISTS (SELECT 1 FROM environments WHERE project_id = $1 AND COALESCE(domain, '') <> '' AND domain !~* 'example\\.com$')
       OR EXISTS (SELECT 1 FROM projects WHERE id = $1 AND COALESCE(domain, '') <> '' AND domain !~* 'example\\.com$')
       OR EXISTS (SELECT 1 FROM project_configs WHERE project_id = $1 AND key = 'TELEMETRY_ALLOWED_ORIGINS' AND COALESCE(value, '') <> '')
     ) AS has_origin`,
    [projectId],
  );
  return rows?.[0]?.has_origin === true;
}
