import { AxiosInstance } from 'axios';

export class ConfigClient {
  private cache: Map<string, any> = new Map();
  /** Values the SDK learned itself (e.g. issued database credentials); remote config wins. */
  private fallbacks: Map<string, any> = new Map();
  private http?: AxiosInstance;
  private projectName?: string;
  private environmentName?: string;
  private refreshInterval?: ReturnType<typeof setInterval>;

  constructor(private httpInstance: AxiosInstance) {
    this.http = httpInstance;
  }

  configure(projectName: string, environmentName: string) {
    this.projectName = projectName;
    this.environmentName = environmentName;
  }

  async loadAll(): Promise<void> {
    if (!this.http || !this.projectName) return;
    try {
      const { data } = await this.http.get('/api/sdk/config', {
        params: { projectId: this.projectName, environmentId: this.environmentName },
      });
      
      this.cache.clear();
      for (const [key, value] of Object.entries(data)) {
        this.cache.set(key, value);
      }
    } catch (err: any) {
      console.error('[platform] Failed to fetch config values (silent):', err.message);
    }
  }

  startBackgroundRefresh(): void {
    if (this.refreshInterval) clearInterval(this.refreshInterval);
    this.refreshInterval = setInterval(() => this.loadAll(), 30000);
    (this.refreshInterval as any).unref?.();
  }

  stopBackgroundRefresh(): void {
    if (this.refreshInterval) clearInterval(this.refreshInterval);
    this.refreshInterval = undefined;
  }

  /**
   * Remember values to serve when the remote config does not have the key. They survive
   * background refreshes; a key served by `/api/sdk/config` always takes precedence.
   */
  setFallbacks(values: Record<string, unknown>): void {
    for (const [key, value] of Object.entries(values)) {
      if (value === undefined || value === null) continue;
      this.fallbacks.set(key, value);
    }
  }

  /**
   * Names of Cairn variables the process environment sets with a different value.
   * `platform.config(KEY)` returns Cairn's live value. `process.env.KEY` comes from the container:
   * the cairn-env Secret as it was when the container started, unless a source that wins over it
   * sets the name (a Deployment `env` entry, a later envFrom Secret or ConfigMap). Names only;
   * values are compared here and never returned.
   */
  envConflicts(env: Record<string, string | undefined> = process.env): string[] {
    const out: string[] = [];
    for (const [key, value] of this.cache) {
      if (typeof value !== 'string' || key.startsWith('PLATFORM_')) continue;
      const fromEnv = env[key];
      if (fromEnv !== undefined && fromEnv !== value) out.push(key);
    }
    return out.sort();
  }

  /** Log one warning listing envConflicts() (names only). Returns the names. */
  warnEnvConflicts(env: Record<string, string | undefined> = process.env, log: (msg: string) => void = console.warn): string[] {
    const keys = this.envConflicts(env);
    if (keys.length) {
      log(`[platform] ${keys.length === 1 ? 'This Cairn variable is' : 'These Cairn variables are'} also set in the process environment with a different value: ${keys.join(', ')}. `
        + `platform.config() returns the Cairn value; process.env returns the container's. Another source in the container wins over cairn-env, or the pod started before the last change. Remove the name from that source, or restart the pod.`);
    }
    return keys;
  }

  get(key: string, defaultValue?: any): any {
    const source = this.cache.has(key) ? this.cache : this.fallbacks.has(key) ? this.fallbacks : null;
    if (source) {
      const val = source.get(key);
      if (val === 'true') return true;
      if (val === 'false') return false;
      return val;
    }
    return defaultValue !== undefined ? defaultValue : null;
  }
}
export default ConfigClient;
