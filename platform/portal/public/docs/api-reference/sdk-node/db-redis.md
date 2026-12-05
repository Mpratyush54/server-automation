# Redis — RedisManager

Manages an **ioredis** connection to Redis. Automatically connected when `'redis'` is included in the `databases` array during `PlatformClient.init()`.

---

## Import

```typescript
import { RedisManager } from '@mpratyush54/sdk-node';

// Access via client:
// client.db.redis
```

---

## Constructor

```typescript
const redis = new RedisManager(config?: RedisConfig);
```

### `RedisConfig`

| Field | Environment variable | Default |
|---|---|---|
| `host` | `PLATFORM_REDIS_HOST` | `localhost` |
| `port` | `PLATFORM_REDIS_PORT` | `6379` |
| `password` | `PLATFORM_REDIS_PASSWORD` | (none) |
| `username` | `PLATFORM_REDIS_USERNAME` | (none) |
| `keyPrefix` | `PLATFORM_REDIS_KEY_PREFIX` | (none) |
| `sentinels` | `PLATFORM_REDIS_SENTINELS` (`host:port,host:port`) | (none) |
| `masterName` | `PLATFORM_REDIS_SENTINEL_MASTER` | `mymaster` |
| `sentinelUsername` | `PLATFORM_REDIS_SENTINEL_USERNAME` | (none) |
| `sentinelPassword` | `PLATFORM_REDIS_SENTINEL_PASSWORD` | (none) |

### Sentinel (ha profile)

When `sentinels` is set (an array of `{ host, port }` or a `host:port,...` string), the manager
asks Sentinel for the current master instead of using `host`/`port`. On Cairn's `ha`
profile `/api/sdk/db-credentials` returns these fields, so `PlatformClient.init()` uses Sentinel
automatically. After a failover ioredis reconnects to the new master by itself, and a command
rejected by a demoted master (`READONLY`) is retried on the new one; no restart is needed.
`redis.mode` is `'sentinel'` or `'standalone'`.

---

## Methods

### `connect()`

```typescript
await redis.connect(): Promise<void>
```

Creates an ioredis client with `lazyConnect: true` and calls `connect()`. On failure, schedules automatic reconnection with exponential backoff (up to 5 retries, max 30 s delay).

### `get(key)`

```typescript
await redis.get(key: string): Promise<string | null>
```

Returns the string value for `key`, or `null` if the key does not exist.

### `set(key, value, ttl?)`

```typescript
await redis.set(key: string, value: string, ttl?: number): Promise<void>
```

Sets `key` to `value`. If `ttl` is provided, uses `SETEX` with the TTL in seconds; otherwise uses plain `SET`.

### `del(key)`

```typescript
await redis.del(key: string): Promise<void>
```

Deletes `key`.

### `client`

```typescript
redis.client: Redis | null
```

The underlying ioredis client (`null` before `connect()`), for commands the manager does not wrap.

### Pub/sub channels

Cairn's per-project Redis user may only use keys **and channels** that start with the project
prefix (`plat:<project>:<env>:`). ioredis' `keyPrefix` covers keys but not channels, so the SDK
adds the prefix to channel names and patterns for `publish`, `subscribe`, `unsubscribe`,
`psubscribe`, `punsubscribe`, `spublish`, `ssubscribe` and `sunsubscribe`, and removes it again
from received `message`, `pmessage` and `smessage` events. Use your own channel names. A name that
already starts with the prefix is not prefixed twice. Clients from `client.duplicate()` (use one
for subscribing) behave the same way.

```typescript
const pub = client.db.redis!.client!;
const sub = pub.duplicate();
await sub.subscribe('orders');
sub.on('message', (channel, msg) => console.log(channel, msg)); // channel === 'orders'
await pub.publish('orders', 'created:42');
```

### Streams, consumer groups and scripts

The project user may only touch keys under the prefix (`~plat:<project>:<env>:*`). ioredis
applies `keyPrefix` from the Redis command table, which declares no keys for container commands
such as `XGROUP` and `XINFO`, so ioredis alone sends `XGROUP CREATE orders ...` unprefixed and
Redis refuses it with `NOPERM`. The SDK prefixes the keys of these commands itself, in client
methods, `client.call(...)`, pipelines and `MULTI`:

| Commands | Keys prefixed |
|---|---|
| `XADD`, `XACK`, `XPENDING`, `XCLAIM`, `XAUTOCLAIM`, `XDEL`, `XLEN`, `XRANGE`, `XREVRANGE`, `XTRIM`, `XSETID` | the stream |
| `XREAD`, `XREADGROUP` | every stream after `STREAMS` (not the IDs) |
| `XGROUP CREATE` / `CREATECONSUMER` / `DELCONSUMER` / `DESTROY` / `SETID` | the stream (not the group or consumer name) |
| `XINFO STREAM` / `GROUPS` / `CONSUMERS` | the stream |
| `LMOVE`, `BLMOVE` | source and destination lists |
| `EVAL`, `EVALSHA`, `EVAL_RO`, `EVALSHA_RO`, `FCALL`, `FCALL_RO` | the `numkeys` keys (`KEYS[...]`), not `ARGV` |

`XREAD` and `XREADGROUP` replies name the streams without the prefix, so the names you get back
are the ones you passed. A key that already starts with the prefix is never prefixed again, so an
app that added the prefix by hand keeps working. Group and consumer names are not keys and need no
prefix.

```typescript
const r = client.db.redis!.client!;
await r.xgroup('CREATE', 'orders', 'workers', '$', 'MKSTREAM');
await r.xadd('orders', '*', 'id', '42');
const batch = await r.xreadgroup('GROUP', 'workers', 'w1', 'COUNT', 10, 'STREAMS', 'orders', '>');
// batch[0][0] === 'orders'
```

Lua scripts must reach keys through `KEYS`: a key name built inside the script from `ARGV` is not
prefixed and the ACL refuses it. `SCAN` and `KEYS` return full (prefixed) names, as with any
ioredis `keyPrefix`.

### Ready check

The client is created with `enableReadyCheck: false`. ioredis' ready check sends `INFO`, which is
in `@dangerous` and not granted to the project user; with the check on, every connect logged
`NOPERM ... 'info'`. Nothing in your app needs to change. In Sentinel mode the master is found
through Sentinel and a demoted master is handled by retrying on `READONLY`.

### `disconnect()`

```typescript
await redis.disconnect(): Promise<void>
```

Closes the Redis connection via `client.quit()`.

---

## Properties

| Property | Type | Description |
|---|---|---|
| `redis.isConnected` | `boolean` | Whether the client is connected |
| `redis.health` | `{ connected, mode }` | Health-check summary |
| `redis.mode` | `'sentinel' \| 'standalone'` | How the master is found |
| `redis.client` | `Redis \| null` | The ioredis client, with channel and stream-key prefixing |

---

## Auto-connect via `PlatformClient`

When `databases: ['redis']` is passed to `init()`, credentials are fetched automatically from the Cairn API (`GET /api/sdk/db-credentials`), and the manager is available at `client.db.redis` immediately after `init()` resolves.

---

## Full Example

```typescript
import { PlatformClient } from '@mpratyush54/sdk-node';

const client = new PlatformClient();

async function main() {
  await client.init({
    projectName: 'my-service',
    platformUrl: 'https://platform.example.com',
    databases: ['redis'],
  });

  const redis = client.db.redis!;

  // Set with 1-hour TTL
  await redis.set('session:abc123', JSON.stringify({ userId: 42 }), 3600);

  // Get
  const raw = await redis.get('session:abc123');
  const session = raw ? JSON.parse(raw) : null;
  console.log('Session:', session);

  // Delete
  await redis.del('session:abc123');

  await client.shutdown();
}

main();
```

---

## Error Handling

- Connection failure is **non-blocking** — `isConnected` remains `false`.
- Exponential backoff reconnection is attempted automatically (5 retries max).
- `get()` returns `null` if not connected (instead of throwing).
- `set()` and `del()` silently no-op if not connected.
