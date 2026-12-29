/**
 * What the browser SDKs report about themselves (`GET /api/projects/:id/browser-sdk/status`)
 * and the empty-state wording built from it, shared by the Heatmaps and Replays panels.
 */
export type HeatmapDiagnosis = 'sdk-not-reporting' | 'privacy-blocked' | 'consent-missing' | 'waiting-for-data' | 'domain-missing';

export interface BrowserSdkStatus {
  heatmaps: {
    diagnosis: HeatmapDiagnosis;
    reportedAt: string | null;
    consentGrantedAt: string | null;
    consentPendingAt: string | null;
  };
  replay: { sampleRate: number | null; onErrorSampleRate: number | null; reportedAt: string } | null;
  privacy: { analyticsDefault: boolean; replayDefault: boolean };
}

const KNOWN: HeatmapDiagnosis[] = ['sdk-not-reporting', 'privacy-blocked', 'consent-missing', 'waiting-for-data', 'domain-missing'];

/**
 * Which hint the empty Heatmaps panel shows. "Set heatmaps: true" only when the SDK has not
 * reported heatmaps on (or the status could not be loaded, e.g. an older API).
 */
export function heatmapEmptyHint(status: BrowserSdkStatus | null | undefined): HeatmapDiagnosis {
  const d = status?.heatmaps?.diagnosis;
  return d && KNOWN.includes(d) ? d : 'sdk-not-reporting';
}

/** "10%" for 0.1, "0.5%" for 0.005, "100%" for 1. */
export function percent(rate: number): string {
  return `${Math.round(Math.min(1, Math.max(0, rate)) * 1000) / 10}%`;
}

/**
 * "Recording 10% of sessions (sampleRate 0.1)" when the SDK reported its replay sample rate,
 * else null. Mentions the on-error buffer when it is on.
 */
export function replaySamplingNote(status: BrowserSdkStatus | null | undefined): string | null {
  const rate = status?.replay?.sampleRate;
  if (typeof rate !== 'number' || !Number.isFinite(rate)) return null;
  let note = `Recording ${percent(rate)} of sessions (sampleRate ${rate})`;
  const onError = status!.replay!.onErrorSampleRate;
  if (rate < 1 && typeof onError === 'number' && onError > 0) note += `, plus the moments before an error in ${percent(onError)} of the rest`;
  return `${note}.`;
}
