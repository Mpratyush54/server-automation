import { hostOpsOff, opStateWord, setupStep } from './backup-setup.component';

describe('backup setup steps', () => {
  it('goes destination, key, schedule, done', () => {
    expect(setupStep(null)).toBe('destination');
    expect(setupStep({ storage: { mode: 'local' }, settings: null })).toBe('destination');
    expect(setupStep({ storage: { mode: 'external' }, settings: null })).toBe('key');
    expect(setupStep({ storage: { mode: 'external' }, settings: { recipient: 'age1x', scheduleAt: '' } })).toBe('schedule');
    expect(setupStep({ storage: { mode: 'external' }, settings: { recipient: 'age1x', scheduleAt: '02:15' } })).toBe('done');
  });

  it('uses short status words', () => {
    expect(opStateWord('succeeded')).toBe('Done');
    expect(opStateWord('failed')).toBe('Failed');
    expect(opStateWord('running')).toBe('Running');
    expect(opStateWord('pending')).toBe('Starting');
  });

  it('treats portal host operations as off unless the API says they are on', () => {
    expect(hostOpsOff(null)).toBe(false); // not loaded yet: show nothing
    expect(hostOpsOff({})).toBe(true); // an older API: no buttons that cannot work
    expect(hostOpsOff({ hostOperations: { enabled: false } })).toBe(true);
    expect(hostOpsOff({ hostOperations: { enabled: true } })).toBe(false);
  });
});
