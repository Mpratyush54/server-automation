import { BrowserSdkStatus, heatmapEmptyHint, percent, replaySamplingNote } from './sdk-status';

function status(p: Partial<BrowserSdkStatus> = {}, diagnosis: BrowserSdkStatus['heatmaps']['diagnosis'] = 'sdk-not-reporting'): BrowserSdkStatus {
  return {
    heatmaps: { diagnosis, reportedAt: null, consentGrantedAt: null, consentPendingAt: null },
    replay: null,
    privacy: { analyticsDefault: true, replayDefault: false },
    ...p,
  };
}

describe('browser SDK status hints', () => {
  it('shows "set heatmaps: true" only when the SDK has not reported heatmaps on', () => {
    expect(heatmapEmptyHint(null)).toBe('sdk-not-reporting');
    expect(heatmapEmptyHint(status())).toBe('sdk-not-reporting');
    expect(heatmapEmptyHint(status({}, 'consent-missing'))).toBe('consent-missing');
    expect(heatmapEmptyHint(status({}, 'privacy-blocked'))).toBe('privacy-blocked');
    expect(heatmapEmptyHint(status({}, 'waiting-for-data'))).toBe('waiting-for-data');
    expect(heatmapEmptyHint({ heatmaps: { diagnosis: 'something-new' } } as any)).toBe('sdk-not-reporting');
    expect(heatmapEmptyHint(status({}, 'domain-missing'))).toBe('domain-missing');
  });

  it('formats the replay sample rate the SDK reported', () => {
    expect(percent(0.1)).toBe('10%');
    expect(percent(0.005)).toBe('0.5%');
    expect(percent(1)).toBe('100%');
    expect(replaySamplingNote(status())).toBeNull();
    expect(replaySamplingNote(status({ replay: { sampleRate: 0.1, onErrorSampleRate: 0, reportedAt: '' } }))).toBe('Recording 10% of sessions (sampleRate 0.1).');
    expect(replaySamplingNote(status({ replay: { sampleRate: 0.1, onErrorSampleRate: 1, reportedAt: '' } })))
      .toBe('Recording 10% of sessions (sampleRate 0.1), plus the moments before an error in 100% of the rest.');
    expect(replaySamplingNote(status({ replay: { sampleRate: 1, onErrorSampleRate: 1, reportedAt: '' } }))).toBe('Recording 100% of sessions (sampleRate 1).');
  });
});
