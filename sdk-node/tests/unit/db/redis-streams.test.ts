/**
 * Stream, list-move and script commands under the project key prefix. The project ACL user may
 * only touch keys under `plat:<project>:<env>:` (`~prefix*`), and ioredis' keyPrefix follows the
 * Redis command table, which declares no keys for container commands such as XGROUP and XINFO.
 * These tests use the installed ioredis (no server): its Command class applies keyPrefix exactly
 * as it does at runtime, then the SDK fills the gaps without prefixing anything twice.
 */
import Redis, { Command } from 'ioredis';
import { prefixCommandKeys, stripStreamNames, withChannelPrefix } from '../../../src/db/redis';

const PREFIX = 'plat:p1:production:';

/** What ioredis sends for `name args` with keyPrefix, after the SDK hook. */
function sent(name: string, ...args: Array<string | number | Buffer>): unknown[] {
  const cmd = new Command(name, args, { keyPrefix: PREFIX });
  prefixCommandKeys(PREFIX, cmd as any);
  return cmd.args.map((a: any) => (Buffer.isBuffer(a) ? a.toString() : a));
}

const p = (k: string) => `${PREFIX}${k}`;

describe('stream keys under the project prefix', () => {
  it('XADD, XREAD and XREADGROUP prefix every stream key, never the IDs', () => {
    expect(sent('xadd', 'orders', '*', 'f', 'v')).toEqual([p('orders'), '*', 'f', 'v']);
    expect(sent('xread', 'COUNT', 10, 'BLOCK', 0, 'STREAMS', 'orders', 'audit', '$', '0-0'))
      .toEqual(['COUNT', '10', 'BLOCK', '0', 'STREAMS', p('orders'), p('audit'), '$', '0-0']);
    expect(sent('xreadgroup', 'GROUP', 'workers', 'c1', 'COUNT', 5, 'NOACK', 'STREAMS', 'orders', '>'))
      .toEqual(['GROUP', 'workers', 'c1', 'COUNT', '5', 'NOACK', 'STREAMS', p('orders'), '>']);
  });

  it('XGROUP subcommands prefix the stream key (ioredis leaves it out) but not group or consumer names', () => {
    expect(sent('xgroup', 'CREATE', 'orders', 'workers', '$', 'MKSTREAM')).toEqual(['CREATE', p('orders'), 'workers', '$', 'MKSTREAM']);
    expect(sent('xgroup', 'CREATECONSUMER', 'orders', 'workers', 'c1')).toEqual(['CREATECONSUMER', p('orders'), 'workers', 'c1']);
    expect(sent('xgroup', 'DELCONSUMER', 'orders', 'workers', 'c1')).toEqual(['DELCONSUMER', p('orders'), 'workers', 'c1']);
    expect(sent('xgroup', 'DESTROY', 'orders', 'workers')).toEqual(['DESTROY', p('orders'), 'workers']);
    expect(sent('xgroup', 'setid', 'orders', 'workers', '0')).toEqual(['setid', p('orders'), 'workers', '0']);
    expect(sent('xgroup', 'HELP')).toEqual(['HELP']);
  });

  it('XACK, XPENDING, XCLAIM, XAUTOCLAIM and XINFO prefix the stream key once', () => {
    expect(sent('xack', 'orders', 'workers', '1-0', '2-0')).toEqual([p('orders'), 'workers', '1-0', '2-0']);
    expect(sent('xpending', 'orders', 'workers', '-', '+', 10)).toEqual([p('orders'), 'workers', '-', '+', '10']);
    expect(sent('xclaim', 'orders', 'workers', 'c2', 60000, '1-0')).toEqual([p('orders'), 'workers', 'c2', '60000', '1-0']);
    expect(sent('xautoclaim', 'orders', 'workers', 'c2', 60000, '0-0')).toEqual([p('orders'), 'workers', 'c2', '60000', '0-0']);
    expect(sent('xinfo', 'STREAM', 'orders')).toEqual(['STREAM', p('orders')]);
    expect(sent('xinfo', 'GROUPS', 'orders')).toEqual(['GROUPS', p('orders')]);
    expect(sent('xinfo', 'CONSUMERS', 'orders', 'workers')).toEqual(['CONSUMERS', p('orders'), 'workers']);
  });

  it('BLMOVE / LMOVE prefix both lists; EVAL / EVALSHA prefix KEYS but not ARGV', () => {
    expect(sent('blmove', 'jobs', 'busy', 'LEFT', 'RIGHT', 0)).toEqual([p('jobs'), p('busy'), 'LEFT', 'RIGHT', '0']);
    expect(sent('lmove', 'jobs', 'busy', 'LEFT', 'RIGHT')).toEqual([p('jobs'), p('busy'), 'LEFT', 'RIGHT']);
    expect(sent('eval', 'return 1', 2, 'a', 'b', 'argv1')).toEqual(['return 1', '2', p('a'), p('b'), 'argv1']);
    expect(sent('evalsha', 'abc123', 1, 'a', 'argv1')).toEqual(['abc123', '1', p('a'), 'argv1']);
    expect(sent('eval', 'return 1', 0, 'argv1')).toEqual(['return 1', '0', 'argv1']);
  });

  it('does not prefix a key that already carries the prefix, and runs once per command', () => {
    expect(sent('xgroup', 'CREATE', p('orders'), 'workers', '$')).toEqual(['CREATE', p('orders'), 'workers', '$']);
    const cmd = new Command('xgroup', ['CREATE', 'orders', 'workers', '$'], { keyPrefix: PREFIX });
    prefixCommandKeys(PREFIX, cmd as any);
    prefixCommandKeys(PREFIX, cmd as any); // offline queue / reconnect resend
    expect(cmd.args[1]).toBe(p('orders'));
    const buf = new Command('xgroup', ['CREATE', Buffer.from('orders'), 'workers', '$'], { keyPrefix: PREFIX });
    prefixCommandKeys(PREFIX, buf as any);
    expect((buf.args[1] as Buffer).toString()).toBe(p('orders'));
  });

  it('strips the prefix from XREAD / XREADGROUP reply stream names', async () => {
    const reply = [[p('orders'), [['1-0', ['f', 'v']]]], [p('audit'), []]];
    expect(stripStreamNames(PREFIX, reply)).toEqual([['orders', [['1-0', ['f', 'v']]]], ['audit', []]]);
    expect(stripStreamNames(PREFIX, null)).toBeNull();

    const cmd = new Command('xreadgroup', ['GROUP', 'workers', 'c1', 'STREAMS', 'orders', '>'], { keyPrefix: PREFIX });
    prefixCommandKeys(PREFIX, cmd as any);
    (cmd as any).resolve([[Buffer.from(p('orders')), [[Buffer.from('1-0'), [Buffer.from('f'), Buffer.from('v')]]]]]);
    const out: any = await cmd.promise;
    expect(String(out[0][0])).toBe('orders');
  });
});

describe('withChannelPrefix hooks sendCommand of a real ioredis client', () => {
  function client(keyPrefix?: string) {
    const c: any = new Redis({ lazyConnect: true, keyPrefix, enableOfflineQueue: false });
    const seen: any[] = [];
    // Stand-in for the socket: record what would be written, never connect.
    c.sendCommand = jest.fn((cmd: any) => { seen.push(cmd); return cmd.promise; });
    withChannelPrefix(c, PREFIX);
    return { c, seen };
  }

  it('client methods and call() send XGROUP with the prefixed stream key', () => {
    const { c, seen } = client(PREFIX);
    void c.xgroup('CREATE', 'orders', 'workers', '$', 'MKSTREAM').catch(() => {});
    void c.call('XGROUP', 'CREATE', 'audit', 'workers', '$').catch(() => {});
    void c.xadd('orders', '*', 'f', 'v').catch(() => {});
    expect(seen[0].args.slice(0, 2)).toEqual(['CREATE', p('orders')]);
    expect(seen[1].args.slice(0, 2)).toEqual(['CREATE', p('audit')]);
    expect(seen[2].args[0]).toBe(p('orders'));
    c.disconnect();
  });

  it('XREADGROUP resolves with stream names the app used', async () => {
    const { c, seen } = client(PREFIX);
    const pending = c.xreadgroup('GROUP', 'workers', 'c1', 'COUNT', 1, 'STREAMS', 'orders', '>');
    expect(seen[0].args).toContain(p('orders'));
    seen[0].resolve([[Buffer.from(p('orders')), []]]);
    const out = await pending;
    expect(out[0][0]).toBe('orders');
    c.disconnect();
  });

  it('pipelines go through sendCommand too', () => {
    const { c, seen } = client(PREFIX);
    void c.pipeline().xgroup('CREATE', 'orders', 'workers', '$').exec().catch(() => {});
    const xgroup = seen.find((cmd) => String(cmd.name).toLowerCase() === 'xgroup');
    expect(xgroup?.args[1]).toBe(p('orders'));
    c.disconnect();
  });

  it('leaves keys alone on a client without the same keyPrefix', () => {
    const { c, seen } = client(undefined);
    void c.xgroup('CREATE', 'orders', 'workers', '$').catch(() => {});
    expect(seen[0].args[1]).toBe('orders');
    c.disconnect();
  });
});
