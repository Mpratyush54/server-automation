import { opStateWord, setupStep } from './backup-setup.component';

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
});
