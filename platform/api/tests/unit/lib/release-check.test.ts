import { compareVersions, isNewer, parseVersion, promotedRelease, setReleaseFetcherForTests, stableTag } from '../../../src/lib/release-check';

afterEach(() => { setReleaseFetcherForTests(null); delete process.env.PLATFORM_UPDATE_CHECK; });

it('compares versions numerically', () => {
  expect(isNewer('2.0.6', 'v2.0.10')).toBe(true);
  expect(isNewer('v2.0.6', 'v2.0.6')).toBe(false);
  expect(isNewer('2.1.0', 'v2.0.9')).toBe(false);
  expect(isNewer('2.0.6', 'v2.1.0-rc.1')).toBe(false);
  expect(isNewer('latest', 'v2.0.7')).toBe(false);
  expect(compareVersions(parseVersion('1.0.0-rc.1')!, parseVersion('1.0.0')!)).toBeLessThan(0);
  expect(stableTag('2.0.7')).toBe('v2.0.7');
  expect(stableTag('2.0.7-rc.1')).toBeNull();
  expect(stableTag('v2.0.7; rm')).toBeNull();
});

it('returns the promoted release and caches it', async () => {
  const fetcher = jest.fn(async () => ({ tag_name: 'v2.0.7', name: 'v2.0.7', html_url: 'https://github.com/Mpratyush54/server-automation/releases/tag/v2.0.7', published_at: '2026-12-05T00:00:00Z' }));
  setReleaseFetcherForTests(fetcher);
  const r = await promotedRelease(1000);
  expect(r).toEqual({ tag: 'v2.0.7', name: 'v2.0.7', url: 'https://github.com/Mpratyush54/server-automation/releases/tag/v2.0.7', publishedAt: '2026-12-05T00:00:00Z' });
  await promotedRelease(2000);
  expect(fetcher).toHaveBeenCalledTimes(1);
});

it('ignores drafts, pre-releases and foreign links', async () => {
  setReleaseFetcherForTests(async () => ({ tag_name: 'v2.1.0-rc.1', prerelease: true }));
  expect(await promotedRelease()).toBeNull();
  setReleaseFetcherForTests(async () => ({ tag_name: 'v2.0.8', html_url: 'https://evil.example/x' }));
  expect((await promotedRelease())!.url).toBe('https://github.com/Mpratyush54/server-automation/releases/tag/v2.0.8');
});

it('answers null with no outbound internet access, and when turned off', async () => {
  const fetcher = jest.fn(async () => { throw new Error('ENOTFOUND api.github.com'); });
  setReleaseFetcherForTests(fetcher);
  expect(await promotedRelease(0)).toBeNull();
  expect(await promotedRelease(60_000)).toBeNull();
  expect(fetcher).toHaveBeenCalledTimes(1); // failure cached for a while
  process.env.PLATFORM_UPDATE_CHECK = 'off';
  setReleaseFetcherForTests(async () => ({ tag_name: 'v9.0.0' }));
  expect(await promotedRelease()).toBeNull();
});
