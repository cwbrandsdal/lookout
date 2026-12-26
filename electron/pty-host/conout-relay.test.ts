import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer, Socket } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CANCELLED, CONNECTING, FAILED, PENDING, READY } from './conout-channel';
import { awaitConnection, ConoutRelay } from './conout-relay';
import { FakePty } from './test/pty-fixtures';

describe('console relay startup', () => {
  it('cancels an unclaimed request before falling back to the original reader', () => {
    const status = new Int32Array(new SharedArrayBuffer(4));
    expect(awaitConnection(status, 0)).toBe(false);
    expect(Atomics.compareExchange(status, 0, PENDING, CONNECTING)).toBe(CANCELLED);
    expect(Atomics.load(status, 0)).toBe(CANCELLED);
  });

  it('never starts a second reader while the worker is connecting', () => {
    const status = new Int32Array(new SharedArrayBuffer(4));
    Atomics.store(status, 0, CONNECTING);
    expect(() => awaitConnection(status, 0)).toThrow(/Timed out/);
    Atomics.store(status, 0, READY);
    expect(awaitConnection(status, 0)).toBe(true);
    Atomics.store(status, 0, FAILED);
    expect(awaitConnection(status, 0)).toBe(false);
  });
});

const entry = new URL('./conout-worker.ts', import.meta.url);
const makePipe = () => '\\\\.\\pipe\\lookout-test-' + randomUUID();

class Stock {
  onReady() {}
  connectSocket() {}
  dispose() {}
}

function fakeModule() {
  return { ConoutConnection: Stock as new (name: string, bundled: boolean) => {
    onReady(callback: () => void): void;
    connectSocket(socket: Socket): void;
    dispose(): void;
  } };
}

describe.skipIf(process.platform !== 'win32')('shared ConPTY output relay', () => {
  const pools: ConoutRelay[] = [];
  afterEach(async () => {
    await Promise.all(pools.splice(0).map((pool) => pool.dispose()));
  });

  it('keeps bytes that arrive before the reader, including split UTF-8 sequences and VT', async () => {
    const pool = new ConoutRelay(entry, () => {});
    pools.push(pool);
    const pipe = makePipe();
    const bytes = Buffer.from('\x1b]633;A\x07\x1b[38;2;12;34;56mBjørn 日本語 🚀 \x1b]633;B\x07\r\n');
    const server = createServer((socket) => {
      const split = bytes.indexOf('🚀') + 2;
      socket.write(bytes.subarray(0, split));
      setTimeout(() => socket.end(bytes.subarray(split)), 5);
    });
    const client = new Socket();
    try {
      server.listen(pipe);
      await once(server, 'listening');
      const handle = pool.open(pipe);
      expect(handle).not.toBeNull();
      await delay(50);
      const result: Buffer[] = [];
      client.on('data', (chunk) => result.push(chunk));
      const closed = once(client, 'close');
      handle!.onReady(() => handle!.connectSocket(client));
      await closed;
      expect(Buffer.concat(result)).toEqual(bytes);
      await vi.waitFor(() => expect(pool.activeCount).toBe(0));
    } finally {
      client.destroy();
      server.close();
    }
  });

  it('aborts a relay and restores the original constructor when spawn throws', async () => {
    const pool = new ConoutRelay(entry, () => {});
    pools.push(pool);
    const mod = fakeModule();
    const pipe = makePipe();
    const server = createServer((socket) => socket.resume());
    server.listen(pipe);
    await once(server, 'listening');
    const ready = vi.fn();
    const wrapped = pool.wrap(() => {
      expect(mod.ConoutConnection).not.toBe(Stock);
      new mod.ConoutConnection(pipe, true).onReady(ready);
      expect(pool.activeCount).toBe(1);
      throw new Error('launch failed');
    }, mod);
    try {
      expect(() => wrapped('cmd', [], { name: 'test', cols: 80, rows: 24, cwd: '.', env: {}, useConpty: true })).toThrow('launch failed');
      expect(mod.ConoutConnection).toBe(Stock);
      await vi.waitFor(() => expect(pool.activeCount).toBe(0));
      expect(ready).not.toHaveBeenCalled();
    } finally {
      server.close();
    }
  });

  it.each([true, false])('releases the input pipe once after other exit listeners run (already closed %s)', async (closed) => {
    const pool = new ConoutRelay(entry, () => {});
    pools.push(pool);
    const mod = fakeModule();
    const input = new Socket();
    const destroy = vi.spyOn(input, 'destroy');
    const pty = Object.assign(new FakePty(), { _agent: { inSocket: input } });
    vi.spyOn(pool, 'open').mockReturnValue(Object.assign(new Stock(), { abort() {}, drain() {} }));
    const wrapped = pool.wrap(() => {
      new mod.ConoutConnection('fake', true);
      return pty;
    }, mod);
    wrapped('cmd', [], { name: 'test', cols: 80, rows: 24, cwd: '.', env: {}, useConpty: true });
    const observed: Array<[number, boolean]> = [];
    pty.onExit(({ exitCode }) => observed.push([exitCode, input.destroyed]));
    if (closed) input.destroy();
    pty.emitExit(-1);
    expect(observed).toEqual([[-1, closed]]);
    await Promise.resolve();
    expect(input.destroyed).toBe(true);
    expect(destroy).toHaveBeenCalledOnce();
    expect(pty.kills).toBe(0);
  });

  it.each(['ready', 'prompt', 'silent', 'exit'])('allows a deferred kill before draining a console (%s)', async (mode) => {
    const pool = new ConoutRelay(entry, () => {});
    pools.push(pool);
    const mod = fakeModule();
    const drain = vi.fn();
    vi.spyOn(pool, 'open').mockReturnValue(Object.assign(new Stock(), { abort() {}, drain }));
    const terminal = Object.assign(new FakePty(), { _isReady: mode === 'ready' });
    const wrapped = pool.wrap(() => {
      new mod.ConoutConnection('fake', true);
      return terminal;
    }, mod);
    const pty = wrapped('cmd', [], { name: 'test', cols: 80, rows: 24, cwd: '.', env: {}, useConpty: true });
    vi.useFakeTimers();
    try {
      const waiting = pty.drainOnClose!();
      expect(drain).toHaveBeenCalledTimes(mode === 'ready' ? 1 : 0);
      expect(terminal._isReady).toBe(mode === 'ready');
      if (mode === 'silent') await vi.advanceTimersByTimeAsync(250);
      if (mode === 'exit') terminal.emitExit(1);
      if (mode === 'prompt') terminal.emitData('first prompt');
      await waiting;
      expect(vi.getTimerCount()).toBe(0);
      terminal.emitData('late output');
      terminal.emitData('more output');
      expect(drain).toHaveBeenCalledTimes(mode === 'exit' ? 0 : 1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('falls back for a missing pipe and accepts the next one on the same worker', async () => {
    const log = vi.fn();
    const pool = new ConoutRelay(entry, log);
    pools.push(pool);
    expect(pool.open(makePipe())).toBeNull();
    expect(pool.activeCount).toBe(0);
    expect(log).toHaveBeenCalledWith('warn', expect.stringContaining('Falling back'));
    const pipe = makePipe();
    const server = createServer((socket) => socket.end('ready'));
    const client = new Socket();
    try {
      server.listen(pipe);
      await once(server, 'listening');
      const relay = pool.open(pipe);
      expect(relay).not.toBeNull();
      const data = once(client, 'data');
      relay!.connectSocket(client);
      expect(String((await data)[0])).toBe('ready');
      await vi.waitFor(() => expect(pool.activeCount).toBe(0));
    } finally {
      client.destroy();
      server.close();
    }
  });
});
