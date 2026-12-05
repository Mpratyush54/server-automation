import type Redis from 'ioredis';

function parseSentinels(value: unknown): Array<{ host: string; port: number }> | undefined {
  if (!value) return undefined;
  if (Array.isArray(value)) {
    return value.map((s: any) => ({
      host: String(s.host ?? s[0]),
      port: Number(s.port ?? s[1] ?? 26379),
    })).filter((s) => s.host && Number.isFinite(s.port));
  }
  if (typeof value === 'string') {
    const out: Array<{ host: string; port: number }> = [];
    for (const part of value.split(',')) {
      const raw = part.trim();
      if (!raw) continue;
      const idx = raw.lastIndexOf(':');
      if (idx > 0 && /^\d+$/.test(raw.slice(idx + 1))) {
        out.push({ host: raw.slice(0, idx), port: parseInt(raw.slice(idx + 1), 10) });
      } else {
        out.push({ host: raw, port: 26379 });
      }
    }
    return out.length ? out : undefined;
  }
  return undefined;
}

/** Pub/sub commands whose channel (or pattern) arguments must carry the project prefix. */
const CHANNEL_COMMANDS = [
  'publish', 'subscribe', 'unsubscribe', 'psubscribe', 'punsubscribe',
  'spublish', 'ssubscribe', 'sunsubscribe',
] as const;
/** Commands whose arguments after the first are payloads, not channels. */
const FIRST_ARG_ONLY = new Set(['publish', 'spublish']);

/**
 * ioredis applies `keyPrefix` to every argument the Redis command table marks as a key.
 * Redis 7 marks the sharded channels of SPUBLISH/SSUBSCRIBE/SUNSUBSCRIBE as keys, so ioredis
 * may already prefix those; prefixing them here too would send `prefix + prefix + channel`.
 */
function ioredisPrefixesArgs(command: string): boolean {
  try {
    const commands = require('@ioredis/commands');
    if (!commands.exists(command)) return false;
    return commands.getKeyIndexes(command, ['a', 'b']).length > 0;
  } catch {
    return false;
  }
}

function addPrefix(prefix: string, name: unknown): unknown {
  if (typeof name === 'string') return name.startsWith(prefix) ? name : prefix + name;
  if (Buffer.isBuffer(name)) {
    const p = Buffer.from(prefix);
    return name.subarray(0, p.length).equals(p) ? name : Buffer.concat([p, name]);
  }
  if (Array.isArray(name)) return name.map((n) => addPrefix(prefix, n));
  return name; // callbacks and anything else pass through untouched
}

function stripPrefix(prefix: string, name: unknown): unknown {
  if (typeof name === 'string') return name.startsWith(prefix) ? name.slice(prefix.length) : name;
  if (Buffer.isBuffer(name)) {
    const p = Buffer.from(prefix);
    return name.subarray(0, p.length).equals(p) ? name.subarray(p.length) : name;
  }
  return name;
}

/**
 * The project ACL user may only use channels under its key prefix (`&prefix*`), but ioredis'
 * `keyPrefix` does not apply to channels. Patch a client instance so pub/sub channel names and
 * patterns are prefixed on the way out and stripped again on received messages; apps keep
 * using their own channel names. Clients from `duplicate()` (needed for subscriber
 * connections) are patched the same way. Names that already carry the prefix are left alone.
 */
export function withChannelPrefix<T extends Redis>(client: T, prefix?: string): T {
  if (!prefix || (client as any).__platformChannelPrefix) return client;
  const c = client as any;
  c.__platformChannelPrefix = prefix;
  for (const command of CHANNEL_COMMANDS) {
    const original = c[command];
    if (typeof original !== 'function') continue;
    // Sharded channels may already be prefixed by ioredis itself (see ioredisPrefixesArgs).
    if (c.options?.keyPrefix === prefix && ioredisPrefixesArgs(command)) continue;
    c[command] = function (this: any, ...args: unknown[]) {
      const out = FIRST_ARG_ONLY.has(command)
        ? [addPrefix(prefix, args[0]), ...args.slice(1)]
        : args.map((a) => addPrefix(prefix, a));
      return original.apply(this, out);
    };
  }
  const emit = c.emit;
  c.emit = function (this: any, event: string | symbol, ...args: unknown[]) {
    switch (event) {
      case 'message': case 'messageBuffer': case 'smessage': case 'smessageBuffer':
        args[0] = stripPrefix(prefix, args[0]);
        break;
      case 'pmessage': case 'pmessageBuffer':
        args[0] = stripPrefix(prefix, args[0]);
        args[1] = stripPrefix(prefix, args[1]);
        break;
      default:
    }
    return emit.call(this, event, ...args);
  };
  const duplicate = c.duplicate;
  if (typeof duplicate === 'function') {
    c.duplicate = function (this: any, ...args: unknown[]) {
      return withChannelPrefix(duplicate.apply(this, args), prefix);
    };
  }
  return client;
}

/** Reconnect + resend after a demoted master returns READONLY. */
export function redisReadonlyReconnect(err: Error): 2 | false {
  return /READONLY/.test(err?.message || '') ? 2 : false;
}

export class RedisManager {
  private redis: Redis | null = null;
  private connected = false;
  private retryCount = 0;
  private maxRetries = 5;
  private reconnectTimer?: ReturnType<typeof setTimeout>;
  private stopped = false;
  private config: any;
  private _mode: 'sentinel' | 'standalone';

  constructor(config: any = {}) {
    const sentinels = parseSentinels(
      config.sentinels ?? process.env.PLATFORM_REDIS_SENTINELS,
    );
    const masterName = config.masterName || config.name
      || process.env.PLATFORM_REDIS_SENTINEL_MASTER
      || (sentinels ? 'mymaster' : undefined);
    const base: any = {
      // Platform db-credentials return a per-project ACL user confined to keyPrefix.
      username: config.username || process.env.PLATFORM_REDIS_USERNAME || undefined,
      password: config.password || process.env.PLATFORM_REDIS_PASSWORD || undefined,
      keyPrefix: config.keyPrefix || process.env.PLATFORM_REDIS_KEY_PREFIX || undefined,
      db: config.db ?? (process.env.PLATFORM_REDIS_DB ? parseInt(process.env.PLATFORM_REDIS_DB, 10) : undefined),
      // ioredis' ready check sends INFO on every (re)connect. INFO is in @dangerous, which the
      // per-project ACL user does not have (+@all -@admin -@dangerous), so it logged
      // "NOPERM ... 'info'" on startup. In Sentinel mode the master role is verified through
      // Sentinel itself, and a demoted master is handled by reconnectOnError (READONLY).
      enableReadyCheck: false,
    };
    if (sentinels?.length) {
      this._mode = 'sentinel';
      this.config = {
        ...base,
        sentinels,
        name: masterName || 'mymaster',
        sentinelUsername: config.sentinelUsername || process.env.PLATFORM_REDIS_SENTINEL_USERNAME || undefined,
        sentinelPassword: config.sentinelPassword || process.env.PLATFORM_REDIS_SENTINEL_PASSWORD || undefined,
        role: 'master',
        reconnectOnError: redisReadonlyReconnect,
      };
    } else {
      this._mode = 'standalone';
      this.config = {
        host: config.host || process.env.PLATFORM_REDIS_HOST || 'localhost',
        port: config.port || parseInt(process.env.PLATFORM_REDIS_PORT || '6379', 10),
        ...base,
      };
    }
  }

  async connect(): Promise<void> {
    this.stopped = false;
    this.clearReconnectTimer();
    // Dispose any client left over from a previous (failed) attempt before creating a new one.
    this.disposeClient();
    // Loaded lazily so OpenTelemetry's ioredis instrumentation (started first) can patch it.
    const ioredis = require('ioredis');
    const RedisCtor = (ioredis.default ?? ioredis) as typeof Redis;
    const client = withChannelPrefix(new RedisCtor({ ...this.config, lazyConnect: true }), this.config.keyPrefix);
    // Without a listener ioredis re-emits connection failures as "Unhandled error event".
    client.on('error', (err: Error) => {
      if (this.redis === client) this.connected = false;
      console.error('[platform] Redis error:', err.message);
    });
    // ioredis reconnects on its own after an established connection drops (Redis restart /
    // Sentinel failover); without this the manager kept reporting "disconnected" after recovery.
    client.on('ready', () => {
      if (this.redis === client && !this.connected) {
        this.connected = true;
        this.retryCount = 0;
        console.log('[platform] Redis reconnected');
      }
    });
    this.redis = client;
    try {
      await client.connect();
      this.connected = true;
      this.retryCount = 0;
      console.log('[platform] Redis connected');
    } catch (err: any) {
      console.error('[platform] Redis connection failed:', err.message);
      this.connected = false;
      this.disposeClient();
      this.scheduleReconnect();
    }
  }

  async get(key: string): Promise<string | null> {
    if (!this.redis) return null;
    return this.redis.get(key);
  }

  async set(key: string, value: string, ttl?: number): Promise<void> {
    if (!this.redis) return;
    if (ttl) await this.redis.setex(key, ttl, value);
    else await this.redis.set(key, value);
  }

  async del(key: string): Promise<void> {
    if (!this.redis) return;
    await this.redis.del(key);
  }

  private disposeClient(): void {
    const old = this.redis;
    this.redis = null;
    if (old) {
      try { old.disconnect(); } catch {}
    }
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = undefined;
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.retryCount >= this.maxRetries) return;
    const delay = Math.min(1000 * Math.pow(2, this.retryCount), 30000);
    this.retryCount++;
    this.clearReconnectTimer();
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      this.connect().catch(() => {});
    }, delay);
    (this.reconnectTimer as any).unref?.();
  }

  async disconnect(): Promise<void> {
    this.stopped = true;
    this.clearReconnectTimer();
    if (this.redis) {
      const client = this.redis;
      this.redis = null;
      try { await client.quit(); } catch { client.disconnect(); }
      this.connected = false;
      console.log('[platform] Redis disconnected');
    }
  }

  /**
   * The underlying ioredis client (null before `connect()`). Keys are confined to the project
   * prefix by ioredis' `keyPrefix`; pub/sub channel names are prefixed by the SDK, so
   * `client.publish('events', ...)` and `client.duplicate().subscribe('events')` just work.
   */
  get client(): Redis | null { return this.redis; }

  get isConnected(): boolean { return this.connected; }
  get mode(): 'sentinel' | 'standalone' { return this._mode; }
  get health(): { connected: boolean; mode?: 'sentinel' | 'standalone' } {
    return { connected: this.connected, mode: this._mode };
  }
}
