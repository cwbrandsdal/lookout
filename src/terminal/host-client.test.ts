import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { FLOW_ACK_BATCH, type HostToRenderer, type RendererToHost, type SessionInfo } from '../shared/host-protocol';
import { HOST_PORT_MESSAGE } from '../shared/ipc';
import { HostClient } from './host-client';

const launch = { profileId: 'test', commandline: 'cmd', shellIntegration: true };
const session = { sessionId: 's' } as SessionInfo;
let connect: (message: { data: string; ports: unknown[] }) => void;
let client: HostClient;

function openPort() {
  const sent: RendererToHost[] = [];
  const port = {
    onmessage: null as ((event: { data: HostToRenderer }) => void) | null,
    start: vi.fn(),
    close: vi.fn(),
    postMessage: (message: RendererToHost) => sent.push(message),
  };
  connect({ data: HOST_PORT_MESSAGE, ports: [port] });
  return { sent, closed: port.close, send: (data: HostToRenderer) => port.onmessage?.({ data }) };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('window', {
    setTimeout, clearTimeout,
    addEventListener: (_name: string, listener: typeof connect) => { connect = listener; },
  });
  client = new HostClient();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('HostClient', () => {
  it('passes width changes to the owning listener in data order, without consuming flow credit', () => {
    const port = openPort();
    const events: string[] = [];
    client.listen('s', {
      onData: (data, done) => { events.push(data); done(); },
      onUnicodeVersion: (version) => events.push(version),
      onExit: vi.fn(),
    });
    port.send({ type: 'data', sessionId: 's', stream: 1, data: 'before' });
    port.send({ type: 'unicode', sessionId: 's', version: 'graphemes' });
    port.send({ type: 'unicode', sessionId: 'other', version: '11' });
    port.send({ type: 'data', sessionId: 's', stream: 1, data: 'after' });
    expect(events).toEqual(['before', 'graphemes', 'after']);
    vi.advanceTimersByTime(100);
    expect(port.sent).toEqual([{ type: 'ack', sessionId: 's', stream: 1, chars: 11 }]);
  });

  it('does not submit a timed-out create after the host finally connects', async () => {
    const stale = client.create('pane', launch, 80, 24);
    vi.advanceTimersByTime(16_000);
    expect(await stale).toMatchObject({ ok: false });
    const valid = client.create('pane', launch, 80, 24);
    const port = openPort();
    expect(port.sent).toEqual([expect.objectContaining({ type: 'create', requestId: 'r2' })]);
    port.send({ type: 'create-result', requestId: 'r2', ok: true, session });
    expect(await valid).toMatchObject({ ok: true, session });
  });

  it('replays just the outstanding list if the host changes during bootstrap', async () => {
    const first = openPort();
    const list = client.list();
    const creating = client.create('other', launch, 80, 24);
    const second = openPort();
    expect(first.closed).toHaveBeenCalledOnce();
    expect(second.sent).toEqual([{ type: 'list', requestId: 'r1' }]);
    first.send({ type: 'list-result', requestId: 'r1', sessions: [] });
    second.send({ type: 'list-result', requestId: 'r1', sessions: [session] });
    expect(await list).toEqual([session]);
    expect(await creating).toMatchObject({ ok: false });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('bounds the original list timeout across repeated port replacements', async () => {
    openPort();
    const list = client.list();
    vi.advanceTimersByTime(8_000);
    openPort();
    vi.advanceTimersByTime(6_500);
    openPort();
    vi.advanceTimersByTime(600);
    await expect(list).rejects.toThrow('did not respond');
    expect(openPort().sent).toEqual([]);
  });

  it('does not confuse an unresponsive host with an empty session list', async () => {
    const port = openPort();
    const list = client.list();
    vi.advanceTimersByTime(16_000);
    await expect(list).rejects.toThrow('did not respond');
    const retry = client.list();
    port.send({ type: 'list-result', requestId: 'r2', sessions: [] });
    expect(await retry).toEqual([]);
  });

  it('cleans up a late fresh shell without killing a late attach', async () => {
    const port = openPort();
    const creating = client.create('pane', launch, 80, 24);
    const attaching = client.attach('moved', 'other', 80, 24);
    vi.advanceTimersByTime(16_000);
    expect(await creating).toMatchObject({ ok: false });
    expect(await attaching).toMatchObject({ ok: false });
    port.send({ type: 'create-result', requestId: 'r1', ok: true, session });
    port.send({ type: 'attach-result', requestId: 'r2', ok: true, session: { ...session, sessionId: 'moved' }, snapshot: '', tailChars: 0, target: { cols: 80, rows: 24 } });
    expect(port.sent.filter((message) => message.type === 'kill')).toEqual([{ type: 'kill', sessionId: 's' }]);
  });

  it('only acknowledges an exit actually received by the current listener', () => {
    const port = openPort();
    const onExit = vi.fn();
    const exit = { type: 'exit' as const, sessionId: 's', stream: 4, exitCode: 9 };
    port.send(exit);
    expect(port.sent).toEqual([]);
    client.listen('s', { onData: vi.fn(), onExit });
    port.send(exit);
    expect(onExit).toHaveBeenCalledExactlyOnceWith(9);
    expect(port.sent).toEqual([{ type: 'exit-ack', sessionId: 's', stream: 4 }]);
  });

  it('leaves a retained exit available for a subsequent move or reload', () => {
    const port = openPort();
    client.listen('s', { onData: vi.fn(), onExit: () => 'retain' });
    port.send({ type: 'exit', sessionId: 's', stream: 4, exitCode: 9 });
    expect(port.sent).toEqual([]);
    client.kill('s');
    expect(port.sent).toEqual([{ type: 'kill', sessionId: 's' }]);
  });

  it('never combines pending or late credit from a previous stream on a reused port', () => {
    const port = openPort();
    const callbacks: Array<() => void> = [];
    client.listen('s', { onData: (_data, done) => callbacks.push(done), onExit: vi.fn() });
    for (const stream of [1, 1, 3, 3]) port.send({ type: 'data', sessionId: 's', stream, data: 'word' });
    for (const i of [0, 2, 1, 3]) callbacks[i]();
    vi.runAllTimers();
    expect(port.sent).toEqual([{ type: 'ack', sessionId: 's', stream: 3, chars: 8 }]);
  });

  it('acknowledges parsed data in batches and discards old-port callbacks on reconnect', async () => {
    const first = openPort();
    const callbacks: Array<() => void> = [];
    const onExit = vi.fn();
    client.listen('s', { onData: (_data, done) => callbacks.push(done), onExit });
    for (const data of ['abc', 'd'.repeat(FLOW_ACK_BATCH), 'pending', 'late']) first.send({ type: 'data', sessionId: 's', stream: 1, data });
    expect(first.sent).toEqual([]);
    callbacks[0]();
    callbacks[1]();
    expect(first.sent).toEqual([{ type: 'ack', sessionId: 's', stream: 1, chars: FLOW_ACK_BATCH + 3 }]);
    callbacks[2]();
    const creating = client.create('a', launch, 80, 24);
    const second = openPort();
    expect(first.closed).toHaveBeenCalledOnce();
    expect(await creating).toMatchObject({ ok: false });
    callbacks[3]();
    first.send({ type: 'exit', sessionId: 's', stream: 1, exitCode: 1 });
    second.send({ type: 'exit', sessionId: 's', stream: 1, exitCode: 1 });
    vi.runAllTimers();
    expect(onExit).not.toHaveBeenCalled();
    expect(second.sent).toEqual([]);
  });
});
