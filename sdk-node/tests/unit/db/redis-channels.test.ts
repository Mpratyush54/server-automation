/**
 * Pub/sub channels are prefixed with the project key prefix (the ACL grants `&prefix*` only;
 * ioredis' keyPrefix does not cover channels) and stripped again on received messages.
 */
const mockInstances: any[] = [];
jest.mock('ioredis', () => {
  const { EventEmitter } = require('events');
  class MockRedis extends EventEmitter {
    opts: any;
    options: any;
    constructor(opts: any) { super(); this.opts = opts; this.options = opts; mockInstances.push(this); }
    connect = jest.fn(async () => undefined);
    disconnect = jest.fn();
    quit = jest.fn(async () => 'OK');
    duplicate() { return new MockRedis({ ...this.options }); }
  }
  for (const cmd of ['publish', 'subscribe', 'unsubscribe', 'psubscribe', 'punsubscribe', 'spublish', 'ssubscribe', 'sunsubscribe']) {
    (MockRedis.prototype as any)[cmd] = jest.fn(async function () { return 1; });
  }
  return { __esModule: true, default: MockRedis };
});

// Pretend the installed ioredis command table does not mark sharded channels as keys.
let mockShardedAreKeys = false;
jest.mock('@ioredis/commands', () => ({
  exists: () => true,
  getKeyIndexes: (cmd: string) => (mockShardedAreKeys && cmd.startsWith('s') ? [0] : []),
}), { virtual: true });

import { RedisManager, withChannelPrefix } from '../../../src/db/redis';

const PREFIX = 'plat:p1:production:';

async function connected(): Promise<{ m: RedisManager; client: any }> {
  const m = new RedisManager({ host: 'redis', username: 'u', password: 'p', keyPrefix: PREFIX });
  await m.connect();
  return { m, client: m.client as any };
}

describe('Redis channel prefixing', () => {
  let logSpy: jest.SpyInstance;
  beforeEach(() => {
    mockInstances.length = 0;
    mockShardedAreKeys = false;
    logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
  });
  afterEach(() => logSpy.mockRestore());

  const proto = () => Object.getPrototypeOf(mockInstances[0]);
  const lastArgs = (cmd: string) => {
    const calls = proto()[cmd].mock.calls;
    return calls[calls.length - 1];
  };

  it('exposes the client and prefixes publish channels only (not the payload)', async () => {
    const { m, client } = await connected();
    expect(client).toBe(mockInstances[0]);
    await client.publish('events', 'events-payload');
    expect(lastArgs('publish')).toEqual([`${PREFIX}events`, 'events-payload']);
    await client.spublish('shard', 'msg');
    expect(lastArgs('spublish')).toEqual([`${PREFIX}shard`, 'msg']);
    await m.disconnect();
  });

  it('prefixes every channel of subscribe/unsubscribe and sharded variants, keeping callbacks', async () => {
    const { m, client } = await connected();
    const cb = jest.fn();
    await client.subscribe('a', 'b', cb);
    expect(lastArgs('subscribe')).toEqual([`${PREFIX}a`, `${PREFIX}b`, cb]);
    await client.unsubscribe(['a', 'b']);
    expect(lastArgs('unsubscribe')).toEqual([[`${PREFIX}a`, `${PREFIX}b`]]);
    await client.unsubscribe();
    expect(lastArgs('unsubscribe')).toEqual([]);
    await client.ssubscribe('s1');
    expect(lastArgs('ssubscribe')).toEqual([`${PREFIX}s1`]);
    await client.sunsubscribe('s1');
    expect(lastArgs('sunsubscribe')).toEqual([`${PREFIX}s1`]);
    await m.disconnect();
  });

  it('prefixes psubscribe/punsubscribe patterns', async () => {
    const { m, client } = await connected();
    await client.psubscribe('news.*');
    expect(lastArgs('psubscribe')).toEqual([`${PREFIX}news.*`]);
    await client.punsubscribe('news.*');
    expect(lastArgs('punsubscribe')).toEqual([`${PREFIX}news.*`]);
    await m.disconnect();
  });

  it('does not double-prefix names that already carry the prefix (strings and Buffers)', async () => {
    const { m, client } = await connected();
    await client.publish(`${PREFIX}events`, 'x');
    expect(lastArgs('publish')).toEqual([`${PREFIX}events`, 'x']);
    await client.subscribe(Buffer.from(`${PREFIX}b`), Buffer.from('c'));
    const [b1, b2] = lastArgs('subscribe');
    expect(b1.toString()).toBe(`${PREFIX}b`);
    expect(b2.toString()).toBe(`${PREFIX}c`);
    await m.disconnect();
  });

  it('strips the prefix from received message, pmessage and smessage events', async () => {
    const { m, client } = await connected();
    const onMessage = jest.fn();
    const onPmessage = jest.fn();
    const onSmessage = jest.fn();
    const onBuffer = jest.fn();
    client.on('message', onMessage);
    client.on('pmessage', onPmessage);
    client.on('smessage', onSmessage);
    client.on('messageBuffer', onBuffer);
    client.emit('message', `${PREFIX}events`, 'hello');
    client.emit('pmessage', `${PREFIX}news.*`, `${PREFIX}news.today`, 'hi');
    client.emit('smessage', `${PREFIX}shard`, 'm');
    client.emit('messageBuffer', Buffer.from(`${PREFIX}events`), Buffer.from('hello'));
    expect(onMessage).toHaveBeenCalledWith('events', 'hello');
    expect(onPmessage).toHaveBeenCalledWith('news.*', 'news.today', 'hi');
    expect(onSmessage).toHaveBeenCalledWith('shard', 'm');
    expect(onBuffer.mock.calls[0][0].toString()).toBe('events');
    expect(onBuffer.mock.calls[0][1].toString()).toBe('hello');
    await m.disconnect();
  });

  it('patches clients from duplicate() so subscriber connections are prefixed too', async () => {
    const { m, client } = await connected();
    const sub = client.duplicate();
    expect(sub).not.toBe(client);
    await sub.subscribe('events');
    expect(lastArgs('subscribe')).toEqual([`${PREFIX}events`]);
    const onMessage = jest.fn();
    sub.on('message', onMessage);
    sub.emit('message', `${PREFIX}events`, 'x');
    expect(onMessage).toHaveBeenCalledWith('events', 'x');
    await m.disconnect();
  });

  it('leaves sharded channels to ioredis when its keyPrefix already covers them', async () => {
    mockShardedAreKeys = true;
    const { m, client } = await connected();
    await client.spublish('shard', 'msg');
    expect(lastArgs('spublish')).toEqual(['shard', 'msg']);
    await client.publish('events', 'x');
    expect(lastArgs('publish')).toEqual([`${PREFIX}events`, 'x']);
    await m.disconnect();
  });

  it('does nothing without a key prefix and is idempotent', async () => {
    const m = new RedisManager({ host: 'redis' });
    await m.connect();
    const client = m.client as any;
    await client.publish('events', 'x');
    expect(lastArgs('publish')).toEqual(['events', 'x']);
    withChannelPrefix(client, PREFIX);
    withChannelPrefix(client, PREFIX);
    await client.publish('events', 'x');
    expect(lastArgs('publish')).toEqual([`${PREFIX}events`, 'x']);
    await m.disconnect();
  });
});
