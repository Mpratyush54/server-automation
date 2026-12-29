import {
  BrowserSdkStatus,
  diagnoseHeatmaps,
  getBrowserSdkStatus,
  parseHeatmapStatus,
  parseReplayStatus,
  recordHeatmapStatus,
  recordReplayStatus,
} from '../../../src/lib/browser-sdk-status';

const NOW = Date.parse('2026-12-06T12:00:00Z');
const ago = (ms: number) => new Date(NOW - ms);
const MIN = 60_000;
const DAY = 86_400_000;

function status(p: Partial<BrowserSdkStatus> = {}): BrowserSdkStatus {
  return {
    heatmapsReportedAt: null, heatmapsGrantedAt: null, heatmapsPendingAt: null,
    replaySampleRate: null, replayOnErrorRate: null, replayReportedAt: null, ...p,
  };
}

describe('diagnoseHeatmaps (empty Heatmaps panel)', () => {
  it('says the app domain is missing when no SDK reports and the project has no browser origin', () => {
    expect(diagnoseHeatmaps(null, { analyticsDefault: true, now: NOW, hasBrowserOrigin: false })).toBe('domain-missing');
    expect(diagnoseHeatmaps(null, { analyticsDefault: true, now: NOW, hasBrowserOrigin: true })).toBe('sdk-not-reporting');
    const reporting = status({ heatmapsReportedAt: ago(MIN), heatmapsGrantedAt: ago(MIN) });
    expect(diagnoseHeatmaps(reporting, { analyticsDefault: true, now: NOW, hasBrowserOrigin: false })).toBe('waiting-for-data');
  });

  it('asks to set heatmaps: true only when no SDK has reported heatmaps on', () => {
    expect(diagnoseHeatmaps(null, { analyticsDefault: true, now: NOW })).toBe('sdk-not-reporting');
    expect(diagnoseHeatmaps(status({ replayReportedAt: ago(MIN) }), { analyticsDefault: true, now: NOW })).toBe('sdk-not-reporting');
    expect(diagnoseHeatmaps(status({ heatmapsReportedAt: ago(31 * DAY), heatmapsPendingAt: ago(31 * DAY) }), { analyticsDefault: true, now: NOW }))
      .toBe('sdk-not-reporting');
  });

  it('names the project privacy setting when analytics are off by default', () => {
    const s = status({ heatmapsReportedAt: ago(MIN), heatmapsGrantedAt: ago(MIN) });
    expect(diagnoseHeatmaps(s, { analyticsDefault: false, now: NOW })).toBe('privacy-blocked');
  });

  it('says consent is missing when the SDK reports heatmaps on but no recent visitor consented', () => {
    expect(diagnoseHeatmaps(status({ heatmapsReportedAt: ago(MIN), heatmapsPendingAt: ago(MIN) }), { analyticsDefault: true, now: NOW }))
      .toBe('consent-missing');
    expect(diagnoseHeatmaps(status({ heatmapsReportedAt: ago(MIN), heatmapsGrantedAt: ago(3 * DAY), heatmapsPendingAt: ago(MIN) }), { analyticsDefault: true, now: NOW }))
      .toBe('consent-missing');
  });

  it('says data is on its way right after a visitor consented', () => {
    expect(diagnoseHeatmaps(status({ heatmapsReportedAt: ago(MIN), heatmapsGrantedAt: ago(MIN) }), { analyticsDefault: true, now: NOW }))
      .toBe('waiting-for-data');
  });
});

describe('status report parsing', () => {
  it('accepts only the documented heatmap shape', () => {
    expect(parseHeatmapStatus({ heatmaps: { enabled: true, consent: 'pending' } })).toBe('pending');
    expect(parseHeatmapStatus({ heatmaps: { enabled: true, consent: 'granted' } })).toBe('granted');
    expect(parseHeatmapStatus({ heatmaps: { enabled: true, consent: 'denied' } })).toBe('denied');
    expect(parseHeatmapStatus({ heatmaps: { enabled: false, consent: 'granted' } })).toBeNull();
    expect(parseHeatmapStatus({ heatmaps: { enabled: true, consent: 'maybe' } })).toBeNull();
    expect(parseHeatmapStatus(null)).toBeNull();
  });

  it('accepts replay rates in 0..1 only', () => {
    expect(parseReplayStatus({ replay: { sampleRate: 0.1, onErrorSampleRate: 1 } })).toEqual({ sampleRate: 0.1, onErrorSampleRate: 1 });
    expect(parseReplayStatus({ replay: { sampleRate: 1 } })).toEqual({ sampleRate: 1, onErrorSampleRate: null });
    expect(parseReplayStatus({ replay: { sampleRate: 2 } })).toBeNull();
    expect(parseReplayStatus({ replay: { sampleRate: '0.5' } })).toBeNull();
    expect(parseReplayStatus({})).toBeNull();
  });
});

describe('storage', () => {
  it('upserts per project with a throttle in SQL and reads the row back', async () => {
    const calls: Array<{ sql: string; params: unknown[] }> = [];
    const db: { query: jest.Mock } = {
      query: jest.fn(async (sql: string, params: unknown[]): Promise<any> => {
        calls.push({ sql, params });
        if (sql.startsWith('SELECT')) {
          return [{ heatmaps_reported_at: '2026-12-06T11:59:00Z', heatmaps_granted_at: null, heatmaps_pending_at: '2026-12-06T11:59:00Z',
            replay_sample_rate: 0.10000000149011612, replay_on_error_rate: 1, replay_reported_at: '2026-12-06T11:00:00Z' }];
        }
        return [];
      }),
    };
    await recordHeatmapStatus(db, 'p1', 'pending');
    expect(calls[0].sql).toContain('INSERT INTO browser_sdk_status');
    expect(calls[0].sql).toContain("interval '1 minute'");
    expect(calls[0].params).toEqual(['p1', false]);
    await recordReplayStatus(db, 'p1', { sampleRate: 0.1, onErrorSampleRate: 1 });
    expect(calls[1].params).toEqual(['p1', 0.1, 1]);
    const s = await getBrowserSdkStatus(db, 'p1');
    expect(s!.replaySampleRate).toBe(0.1);
    expect(s!.heatmapsPendingAt!.toISOString()).toBe('2026-12-06T11:59:00.000Z');
    expect(s!.heatmapsGrantedAt).toBeNull();
    db.query.mockResolvedValueOnce([]);
    expect(await getBrowserSdkStatus(db, 'p2')).toBeNull();
  });
});
