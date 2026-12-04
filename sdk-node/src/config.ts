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
