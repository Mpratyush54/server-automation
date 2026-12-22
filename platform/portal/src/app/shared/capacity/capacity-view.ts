/**
 * Cluster capacity views (GET /api/cluster/capacity), pure and unit tested in capacity-view.spec.ts.
 *
 * Kubernetes places pods by their CPU/memory requests, so "reserved" (requested ÷ allocatable) is
 * what decides whether the next pod fits, not how busy the server looks.
 */

export type CapacityTone = 'ok' | 'warn' | 'down';

export interface CapacityBar {
  label: string;
  percent: number;
  /** Width for the bar, capped at 100. */
  width: number;
  tone: CapacityTone;
  /** "77% reserved", plus limits when they go past the server. */
  text: string;
}

/** Same thresholds as the API (lib/cluster-capacity.ts HIGH_PERCENT / FULL_PERCENT). */
export function percentTone(percent: number): CapacityTone {
  return percent >= 90 ? 'down' : percent >= 75 ? 'warn' : 'ok';
}

export function capacityBars(c: any): CapacityBar[] {
  const p = c?.percent;
  if (!p) return [];
  const bar = (label: string, percent: number, limits: number): CapacityBar => ({
    label,
    percent,
    width: Math.max(0, Math.min(100, percent)),
    tone: percentTone(percent),
    text: `${percent}% reserved${limits > 100 ? ` · limits add up to ${limits}%` : ''}`,
  });
  return [bar('CPU', Number(p.cpu) || 0, Number(p.cpuLimits) || 0), bar('Memory', Number(p.memory) || 0, Number(p.memoryLimits) || 0)];
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** One plain sentence about the cluster, or null when there is nothing to say. */
export function capacityHeadline(c: any): { tone: CapacityTone; text: string } | null {
  if (!c?.percent) return null;
  const pending = Number(c.pendingCount ?? c.pending?.length ?? 0);
  const cpu = Number(c.percent.cpu) || 0;
  const memory = Number(c.percent.memory) || 0;
  const top = cpu >= memory ? { name: 'CPU', value: cpu } : { name: 'memory', value: memory };
  if (pending) {
    return { tone: 'down', text: `${plural(pending, 'pod is', 'pods are')} waiting for room on the server. ${top.value}% of ${top.name} is reserved.` };
  }
  if (c.level === 'full') return { tone: 'down', text: `The server is nearly full: ${top.value}% of ${top.name} is reserved. New pods may not start.` };
  if (c.level === 'high') return { tone: 'warn', text: `The server is getting full: ${top.value}% of ${top.name} is reserved.` };
  return null;
}

/** Dashboard "needs attention" entry when pods wait or the server is nearly full. */
export function capacityAttention(c: any): { tone: 'warn' | 'down'; text: string; action: string; link: string; query: Record<string, string> } | null {
  const h = capacityHeadline(c);
  if (!h || h.tone === 'ok') return null;
  return { tone: h.tone, text: h.text, action: 'See capacity', link: '/settings', query: { tab: 'capacity' } };
}

/** "Won't fit" line from a validate endpoint's `capacity`, or null. */
export function fitWarning(result: any): string | null {
  const capacity = result?.capacity;
  if (!capacity || capacity.fits !== false) return null;
  return capacity.message || "Won't fit in the free CPU and memory on the server.";
}
