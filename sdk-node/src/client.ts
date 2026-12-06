import { ErrorEvent } from './error-event';
import { traceContext } from './telemetry-context';
import { randomUUID } from 'crypto';
import axios, { AxiosInstance } from 'axios';
import os from 'os';
import { RegistrationClient } from './registration';
import { HeartbeatClient } from './heartbeat';
import { logger, LoggerClient } from './logger';
import { ConfigClient } from './config';
import { StorageClient } from './storage';
import { PostgresManager } from './db/postgres';
import { MongoManager } from './db/mongo';
import { RedisManager } from './db/redis';
import { MetricsClient, metricsClient } from './metrics';
import { Telemetry, telemetryAllowed } from './telemetry';
import { captureConsole as _captureConsole } from './console-capture';
import { createWinstonTransport, createPinoTransport } from './transports';

export interface PlatformOptions {
  projectName: string;
  environmentName?: string;
  /** Default: PLATFORM_URL. */
  platformUrl?: string;
  version?: string;
  branch?: string;
  commitSha?: string;
  /** Ignored — K8s namespace is always assigned by the platform server */
  namespace?: string;
  hostname?: string;
  databases?: string[];
  sdkToken?: string;
  /** GitHub/GitLab repo URL — must match the project repositoryUrl on the server */
  repositoryUrl?: string;
  /** Path inside the repo for manifests (default: examples/sdk-demo/k8s) */
  gitPath?: string;
  /** Git revision / branch for ArgoCD (default: branch or main) */
  gitRevision?: string;
  /** Project domain used for ingress hosts */
  domain?: string;
  /** When true (default if repositoryUrl set), skip phantom :latest Deployment */
  gitops?: boolean;
  /** K8s Service name for ingress (default: projectName) */
  serviceName?: string;
  servicePort?: number;
}

/**
 * Maps the credentials returned by GET /api/sdk/db-credentials to the setting names the
 * platform saves them under (see docs/guides/databases.md). Failed types are skipped.
 */
export function credentialSettings(issued: Record<string, any>): Record<string, string> {
  const out: Record<string, string> = {};
  const put = (key: string, value: unknown) => {
    if (value !== undefined && value !== null && value !== '') out[key] = String(value);
  };
  const ok = (c: any) => c && typeof c === 'object' && c.status !== 'error';

  const pg = issued.postgres;
  if (ok(pg)) {
    put('POSTGRES_HOST', pg.host);
    put('POSTGRES_PORT', pg.port);
    put('POSTGRES_USER', pg.user);
    put('POSTGRES_PASSWORD', pg.password);
    put('POSTGRES_DB', pg.database);
  }
  const mongo = issued.mongo;
  if (ok(mongo)) {
    put('MONGO_URI', mongo.uri);
    put('MONGO_DB', mongo.database);
    put('MONGO_USER', mongo.user);
  }
  const redis = issued.redis;
  if (ok(redis)) {
    put('REDIS_HOST', redis.host);
    put('REDIS_PORT', redis.port);
    put('REDIS_USERNAME', redis.username);
    put('REDIS_PASSWORD', redis.password);
    put('REDIS_KEY_PREFIX', redis.keyPrefix);
    if (Array.isArray(redis.sentinels) && redis.sentinels.length) {
      put('REDIS_SENTINELS', redis.sentinels
        .map((s: any) => (typeof s === 'string' ? s : `${s.host}:${s.port}`)).join(','));
      put('REDIS_SENTINEL_MASTER', redis.masterName);
      put('REDIS_SENTINEL_USERNAME', redis.sentinelUsername);
      put('REDIS_SENTINEL_PASSWORD', redis.sentinelPassword);
    }
  }
  return out;
}

export class PlatformClient {
  private http: AxiosInstance;
  private options!: PlatformOptions;
  private initialized = false;
  private telemetry?: Telemetry;
  private heartbeatInterval?: ReturnType<typeof setInterval>;
  private cpuSampleInterval?: ReturnType<typeof setInterval>;
  private cpuPct = 0;

  registration: RegistrationClient;
  logger: LoggerClient = logger;
  metrics: MetricsClient = metricsClient;
  configClient: ConfigClient;
  storage: StorageClient;
  db: {
    postgres?: PostgresManager;
    mongo?: MongoManager;
    redis?: RedisManager;
  } = {};

  constructor() {
    this.http = axios.create({ timeout: 5000 });
    this.registration = new RegistrationClient(this.http);
    this.configClient = new ConfigClient(this.http);
    this.storage = new StorageClient(this.http);
  }

  async init(options: PlatformOptions): Promise<void> {
    this.options = {
      version: process.env.PLATFORM_RELEASE || options.version || process.env.APP_VERSION || process.env.OTEL_SERVICE_VERSION || options.commitSha || process.env.GIT_SHA,
      branch: 'main',
      hostname: os.hostname(),
      databases: [],
      sdkToken: process.env.PLATFORM_SDK_TOKEN,
      ...options,
    };
    // In a Cairn environment the deployment provides these as environment variables. Without
    // the fallback an app that passed only projectName ran as "development" in every
    // environment (and was handed that environment's databases) and had no API URL.
    this.options.environmentName = options.environmentName || process.env.PLATFORM_ENVIRONMENT || process.env.ENVIRONMENT_NAME || 'development';
    this.options.platformUrl = options.platformUrl || process.env.PLATFORM_URL || '';
    if (!this.options.sdkToken) this.options.sdkToken = process.env.PLATFORM_SDK_TOKEN;
    if (!this.options.databases) this.options.databases = [];
    this.http.defaults.baseURL = this.options.platformUrl;

    if (this.options.sdkToken) {
      this.http.defaults.headers.common['Authorization'] = `Bearer ${this.options.sdkToken}`;
    } else {
      console.warn('[platform] No SDK token configured (set sdkToken or PLATFORM_SDK_TOKEN); Platform API calls will be rejected.');
    }

    // Re-init safety: never leave a second set of timers running.
    if (this.heartbeatInterval) clearInterval(this.heartbeatInterval);
    if (this.cpuSampleInterval) clearInterval(this.cpuSampleInterval);

    // Configure context inside singletons
    this.logger.configure(
      this.http,
      this.options.projectName,
      this.options.environmentName!,
      this.options.projectName,
      this.options.branch,
      this.options.commitSha,
      this.options.hostname
    );

    this.configClient.configure(this.options.projectName, this.options.environmentName!);
    this.storage.configure(this.options.projectName);

    // Fetch configuration before loading application/framework/database modules.
    await this.telemetry?.shutdown();
    this.telemetry = undefined;
    await this.configClient.loadAll();
    // Once per init: Cairn variables the container environment also sets (names only).
    try { this.configClient.warnEnvConflicts(); } catch {}
    if (telemetryAllowed() && this.configClient.get('telemetry')?.enabled) {
      this.telemetry = new Telemetry(this.options, async () => {
        const { data } = await this.http.get('/api/sdk/config', {
          params: { projectId: this.options.projectName, environmentId: this.options.environmentName },
        });
        return data;
      });
      try {
        await this.telemetry.start(this.configClient.get('telemetry'));
      } catch {} // Observability must never prevent startup.
    }

    // Register Service
    let registrationData: any = null;
    try {
      registrationData = await this.registration.register({
        projectName: this.options.projectName,
        environmentName: this.options.environmentName!,
        serviceName: this.options.serviceName || this.options.projectName,
        version: this.options.version || '1.0.0',
        branch: this.options.branch,
        commitSha: this.options.commitSha,
        namespace: this.options.namespace,
        hostname: this.options.hostname,
        metadata: { sdkVersion: '1.0.0' },
        dbTypes: this.options.databases,
        repositoryUrl: this.options.repositoryUrl,
        gitPath: this.options.gitPath,
        gitRevision: this.options.gitRevision || this.options.branch,
        domain: this.options.domain,
        gitops: this.options.gitops,
        servicePort: this.options.servicePort,
      });
    } catch (err: any) {
      console.error('[platform] Registration failed (non-blocking):', err.message);
    }

    // Prefer UUID from register so portal API-latency queries match stored metrics
    const metricsProjectId = registrationData?.projectId || this.options.projectName;
    this.metrics.configure(this.http, metricsProjectId, this.options.environmentName!);

    // Preserve legacy config refresh independently of observability.
    this.configClient.startBackgroundRefresh();

    // Heartbeat sending dynamic statuses
    const heartbeat = new HeartbeatClient(this.http, this.options);
    const regId = registrationData?.id || null;
    this.heartbeatInterval = setInterval(async () => {
      const healthStatus: Record<string, any> = {};
      if (this.db.postgres) {
        healthStatus.postgres = {
          status: this.db.postgres.isConnected ? 'connected' : 'disconnected',
          activeCount: this.db.postgres.isConnected ? 2 : 0,
          idleCount: this.db.postgres.isConnected ? 8 : 0,
        };
      }
      if (this.db.mongo) {
        healthStatus.mongo = {
          status: this.db.mongo.isConnected ? 'connected' : 'disconnected',
          activeCount: this.db.mongo.isConnected ? 1 : 0,
          idleCount: this.db.mongo.isConnected ? 4 : 0,
        };
      }
      if (this.db.redis) {
        healthStatus.redis = {
          status: this.db.redis.isConnected ? 'connected' : 'disconnected',
          activeCount: 1,
          idleCount: 0,
        };
      }

      heartbeat.setDbHealth(Object.entries(healthStatus).map(([dbType, h]: any) => ({ dbType, ...h })));

      try {
        await this.http.post('/api/sdk/heartbeat', {
          registrationId: regId,
          projectId: this.options.projectName,
          serviceName: this.options.projectName,
          dbHealth: healthStatus,
          cpuPct: this.cpuPct,
          memoryMb: 128 + Math.random() * 32,
          heapMb: 90,
          uptimeS: Math.floor(process.uptime()),
          environment: this.options.environmentName!,
          timestamp: new Date().toISOString(),
        });
      } catch {}
    }, 15000);
    (this.heartbeatInterval as any).unref?.();

    // Real CPU sampling every 10 seconds
    this.cpuSampleInterval = setInterval(async () => {
      try {
        const before = os.cpus();
        await new Promise(r => setTimeout(r, 500));
        const after = os.cpus();
        let idle = 0, total = 0;
        after.forEach((cpu, i) => {
          const idleDiff = cpu.times.idle - before[i].times.idle;
          const totalDiff = Object.values(cpu.times).reduce((a, b) => a + b, 0)
            - Object.values(before[i].times).reduce((a, b) => a + b, 0);
          idle += idleDiff;
          total += totalDiff;
        });
        this.cpuPct = total > 0 ? Math.round((1 - idle / total) * 100) : 0;
      } catch {}
    }, 10000);
    (this.cpuSampleInterval as any).unref?.();

    // Setup DB manager pools (ensure/init via platform if missing)
    const issued: Record<string, any> = {};
    if (this.options.databases!.includes('postgres')) {
      try {
        const creds = await this.registration.getDbCredentials(
          this.options.projectName,
          ['postgres'],
          this.options.environmentName,
        );
        issued.postgres = creds.postgres;
        this.db.postgres = new PostgresManager(creds.postgres || {});
        await this.db.postgres.connect();
      } catch (err: any) {
        console.error('[platform] PostgreSQL setup failed:', err.message);
        if (!this.db.postgres) this.db.postgres = new PostgresManager({});
      }
    }

    if (this.options.databases!.includes('mongo')) {
      try {
        const creds = await this.registration.getDbCredentials(
          this.options.projectName,
          ['mongo'],
          this.options.environmentName,
        );
        issued.mongo = creds.mongo;
        this.db.mongo = new MongoManager(creds.mongo || {});
        await this.db.mongo.connect();
      } catch (err: any) {
        console.error('[platform] MongoDB setup failed:', err.message);
        if (!this.db.mongo) this.db.mongo = new MongoManager({});
      }
    }

    if (this.options.databases!.includes('redis')) {
      try {
        const creds = await this.registration.getDbCredentials(
          this.options.projectName,
          ['redis'],
          this.options.environmentName,
        );
        issued.redis = creds.redis;
        this.db.redis = new RedisManager(creds.redis || {});
        await this.db.redis.connect();
      } catch (err: any) {
        console.error('[platform] Redis setup failed:', err.message);
        if (!this.db.redis) this.db.redis = new RedisManager({});
      }
    }

    // The credentials request is what creates the databases and saves their settings
    // (MONGO_URI, POSTGRES_DB, ...), so the config loaded above predates them. Reload it, and
    // serve the issued credentials under the same keys when the server config does not have them.
    if (this.options.databases!.length) {
      await this.configClient.loadAll();
      this.configClient.setFallbacks(credentialSettings(issued));
    }

    this.initialized = true;
  }

  /** Explicit exception capture. Never installs process exit handlers. */
  async captureException(error: Error, context: Partial<ErrorEvent> = {}): Promise<void> {
    const frames = String(error.stack || '').split('\n').slice(1, 101).flatMap(line => {
      const m = /^\s*at (?:(.*?) \()?(.+?):(\d+):(\d+)\)?$/.exec(line);
      return m ? [{ file: m[2], function: m[1], line: Number(m[3]), column: Math.max(0, Number(m[4]) - 1) }] : [];
    });
    const event: ErrorEvent = { eventId: randomUUID(), type: error.name || 'Error', message: error.message || error.name || 'Error',
      frames, release: this.options?.version || 'unknown', environment: this.options?.environmentName || 'development',
      traceId: traceContext().trace_id, ...context };
    try { await this.http.post('/api/sdk/errors', event, { timeout: 5000 }); } catch { /* best effort */ }
  }

  // Synchronous config getter
  config(key: string, defaultValue?: any): any {
    return this.configClient.get(key, defaultValue);
  }

  async shutdown(): Promise<void> {
    if (this.heartbeatInterval) clearInterval(this.heartbeatInterval);
    if (this.cpuSampleInterval) clearInterval(this.cpuSampleInterval);
    await this.telemetry?.shutdown();
    this.metrics.stop();
    this.configClient.stopBackgroundRefresh();
    this.logger.stop();

    const shutdowns = [];
    if (this.db.postgres) shutdowns.push(this.db.postgres.disconnect());
    if (this.db.mongo) shutdowns.push(this.db.mongo.disconnect());
    if (this.db.redis) shutdowns.push(this.db.redis.disconnect());

    try {
      await this.registration.deregister(this.options.projectName, this.options.projectName);
    } catch {}

    await Promise.allSettled(shutdowns);
  }

  // Returns Express/Fastify/NestJS compatible middleware
  expressMiddleware() {
    return this.metrics.middleware();
  }

  // Capture all console.* calls and forward to Platform logger
  captureConsole() {
    _captureConsole(this.logger);
    return this;
  }

  // Get a Winston transport
  winstonTransport() {
    return createWinstonTransport(this.logger);
  }

  // Get a Pino transport stream
  pinoTransport() {
    return createPinoTransport(this.logger);
  }
}
export default PlatformClient;
