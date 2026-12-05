import { upgradeBannerText } from './upgrade-banner.component';
import { upgradeFailureAdvice } from '../pages/settings/upgrade-panel.component';

describe('upgrade banner', () => {
  it('shows an available release until hidden for that release', () => {
    const info = { updateAvailable: true, latest: { tag: 'v2.0.7' } };
    expect(upgradeBannerText(info, null)).toBe('Cairn v2.0.7 is available.');
    expect(upgradeBannerText(info, 'v2.0.7')).toBeNull();
    expect(upgradeBannerText(info, 'v2.0.6')).toBe('Cairn v2.0.7 is available.');
  });

  it('shows nothing when the release is unknown', () => {
    expect(upgradeBannerText({ updateAvailable: false, latest: null }, null)).toBeNull();
    expect(upgradeBannerText(null, null)).toBeNull();
  });

  it('shows a running upgrade even when hidden', () => {
    expect(upgradeBannerText({ active: { kind: 'upgrade', summary: 'Upgrade v2.0.6 to v2.0.7' }, latest: { tag: 'v2.0.7' } }, 'v2.0.7')).toBe('Upgrade v2.0.6 to v2.0.7…');
  });

  it('gives failure advice that matches what the CLI did', () => {
    expect(upgradeFailureAdvice('preflight refused upgrade: pod x is not Ready', 'v2.0.7')[0]).toContain('Nothing was changed');
    const irreversible = upgradeFailureAdvice('irreversible migration failed; restore requires --restore-failed-migration', 'v2.0.7');
    expect(irreversible.join(' ')).toContain('--restore-failed-migration');
    expect(upgradeFailureAdvice('health failed', 'v2.0.7')[0]).toContain('rolled back');
    expect(upgradeFailureAdvice('', 'v2.0.7').pop()).toContain('sudo platformctl upgrade --to v2.0.7');
  });
});
