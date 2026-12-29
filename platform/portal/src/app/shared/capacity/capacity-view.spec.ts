import { capacityAttention, capacityBars, capacityHeadline, fitWarning, percentTone } from './capacity-view';

describe('capacity views', () => {
  // The install from the report: one 4-core node, 77% CPU reserved, limits at 408%.
  const full = { level: 'high', percent: { cpu: 77, memory: 38, cpuLimits: 408, memoryLimits: 75 }, pendingCount: 0 };

  it('shows reserved shares as bars and mentions limits past the server', () => {
    const bars = capacityBars(full);
    expect(bars.map((b) => [b.label, b.width, b.tone])).toEqual([['CPU', 77, 'warn'], ['Memory', 38, 'ok']]);
    expect(bars[0].text).toBe('77% reserved · limits add up to 408%');
    expect(bars[1].text).toBe('38% reserved');
    expect(capacityBars({ percent: { cpu: 130, memory: 0, cpuLimits: 0, memoryLimits: 0 } })[0].width).toBe(100);
    expect(capacityBars(null)).toEqual([]);
    expect(percentTone(90)).toBe('down');
  });

  it('says when the server is filling up or pods wait', () => {
    expect(capacityHeadline(full)).toEqual({ tone: 'warn', text: 'The server is getting full: 77% of CPU is reserved.' });
    expect(capacityHeadline({ ...full, level: 'full', pendingCount: 3 })?.text).toBe('3 pods are waiting for room on the server. 77% of CPU is reserved.');
    // The API always sends pendingCount; without it the pending list is counted.
    expect(capacityHeadline({ level: 'full', percent: full.percent, pending: [{ name: 'a' }] })?.text).toContain('1 pod is waiting');
    expect(capacityHeadline({ ...full, level: 'ok' })).toBeNull();
  });

  it('adds a dashboard attention item linking to Settings > Capacity', () => {
    expect(capacityAttention({ ...full, level: 'full', pendingCount: 1 })).toEqual(jasmine.objectContaining({ tone: 'down', link: '/settings', query: { tab: 'capacity' } }));
    expect(capacityAttention({ ...full, level: 'ok' })).toBeNull();
  });

  it('reads the fit warning of a validate answer', () => {
    expect(fitWarning({ capacity: { fits: false, message: "Won't fit: needs 2 CPU more, 1 CPU free." } })).toBe("Won't fit: needs 2 CPU more, 1 CPU free.");
    expect(fitWarning({ capacity: { fits: true, message: null } })).toBeNull();
    expect(fitWarning({ capacity: null })).toBeNull();
    expect(fitWarning({})).toBeNull();
  });
});
