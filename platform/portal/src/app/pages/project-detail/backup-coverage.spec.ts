import { coverageView, ProjectBackupCoverage } from './backup-coverage';

describe('project backup coverage view', () => {
  const now = Date.parse('2026-12-29T12:00:00Z');
  const base: ProjectBackupCoverage = {
    nightlyScheduled: true, lastRunAt: '2026-12-29T02:20:00Z', lastRunSucceeded: true, lastSuccessAt: '2026-12-29T02:20:00Z',
    offsite: true, pointInTime: { from: '2026-12-01T00:00:00Z', to: '2026-12-29T11:00:00Z' },
  };

  it('says the databases are included when nightly backups run', () => {
    expect(coverageView(base, now)).toEqual({
      off: false, included: true, lastRunAt: base.lastRunAt, lastRunFailed: false, lastSuccessAt: base.lastSuccessAt,
      stale: null, localOnly: false, pointInTime: base.pointInTime,
    });
  });

  it('reports nightly backups that are not set up, but keeps point-in-time recovery', () => {
    const v = coverageView({ ...base, nightlyScheduled: false }, now);
    expect(v.off).toBeTrue();
    expect(v.included).toBeFalse();
    expect(v.lastRunAt).toBeNull();
    expect(v.pointInTime).toEqual(base.pointInTime);
    expect(coverageView({ ...base, nightlyScheduled: null, lastRunAt: null, lastRunSucceeded: null, lastSuccessAt: null }, now).off).toBeTrue();
  });

  it('flags a failed last run and a nightly job that stopped', () => {
    const v = coverageView({ ...base, lastRunSucceeded: false, lastSuccessAt: '2026-12-24T02:20:00Z' }, now);
    expect(v.lastRunFailed).toBeTrue();
    expect(v.stale).toBe('No backup in the last 5 days.');
  });

  it('shows the last run on older servers that published no settings', () => {
    const v = coverageView({ ...base, nightlyScheduled: null, offsite: false, pointInTime: null }, now);
    expect(v.off).toBeFalse();
    expect(v.included).toBeFalse();
    expect(v.lastRunAt).toBe(base.lastRunAt);
    expect(v.localOnly).toBeTrue();
    expect(v.pointInTime).toBeNull();
  });
});
