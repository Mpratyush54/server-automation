/**
 * Real resource numbers for the heartbeat, measured for this process only.
 *
 * - memoryMb: resident set size (process.memoryUsage().rss)
 * - heapMb: V8 heap in use (process.memoryUsage().heapUsed)
 * - cpuPct: CPU time this process used since the previous sample, as a
 *   percent of one core (process.cpuUsage() deltas). It can pass 100 when
 *   worker threads run in parallel. null until there are two samples.
 *
 * os.cpus() is not used: it reports the whole node, not the container.
 */
export interface ProcessStats {
  memoryMb: number;
  heapMb: number;
  cpuPct: number | null;
}

export interface ProcessSamplerDeps {
  now?: () => bigint;
  cpuUsage?: () => NodeJS.CpuUsage;
  memoryUsage?: () => { rss: number; heapUsed: number };
}

const MB = 1024 * 1024;
const round1 = (n: number) => Math.round(n * 10) / 10;

export class ProcessSampler {
  private last: { usage: NodeJS.CpuUsage; at: bigint } | null = null;
  private readonly now: () => bigint;
  private readonly cpuUsage: () => NodeJS.CpuUsage;
  private readonly memoryUsage: () => { rss: number; heapUsed: number };

  constructor(deps: ProcessSamplerDeps = {}) {
    this.now = deps.now ?? (() => process.hrtime.bigint());
    this.cpuUsage = deps.cpuUsage ?? (() => process.cpuUsage());
    this.memoryUsage = deps.memoryUsage ?? (() => process.memoryUsage());
  }

  /** Take a sample. The CPU figure covers the time since the previous call. */
  sample(): ProcessStats {
    const mem = this.memoryUsage();
    const at = this.now();
    const usage = this.cpuUsage();
    let cpuPct: number | null = null;
    if (this.last) {
      const elapsedUs = Number(at - this.last.at) / 1000;
      const usedUs = (usage.user - this.last.usage.user) + (usage.system - this.last.usage.system);
      if (elapsedUs > 0 && usedUs >= 0) cpuPct = round1((usedUs / elapsedUs) * 100);
    }
    this.last = { usage, at };
    return { memoryMb: round1(mem.rss / MB), heapMb: round1(mem.heapUsed / MB), cpuPct };
  }
}
