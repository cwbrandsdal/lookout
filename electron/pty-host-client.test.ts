import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MainToHost } from '../src/shared/host-protocol';
import { SERIALIZE_TIMEOUT_MS } from '../src/shared/host-protocol';
import { PtyHostClient } from './pty-host-client';

const { fork, channels } = vi.hoisted(() => ({
  fork: vi.fn(),
  channels: [] as { port1: { close: () => void }; port2: { close: () => void } }[],
}));
vi.mock('electron', () => ({
  utilityProcess: { fork },
  MessageChannelMain: class {
    port1 = { close: vi.fn() };
    port2 = { close: vi.fn() };
    constructor() { channels.push(this); }
  },
}));
vi.mock('./paths', () => ({ paths: { ptyHost: 'fixture' } }));

function setup() {
  const child = Object.assign(new EventEmitter(), { kill: vi.fn(), postMessage: vi.fn<(message: MainToHost) => void>() });
  fork.mockReturnValue(child);
  const client = new PtyHostClient({
    type: 'init', shellIntegrationDir: '', handoffPipeName: null, windowsBuild: 0, scrollback: 1000,
  });
  client.onLog = vi.fn();
  return { child, client };
}

beforeEach(() => {
  fork.mockReset();
  channels.length = 0;
  vi.useFakeTimers();
});
afterEach(() => { vi.useRealTimers(); });

describe('PTY host shutdown', () => {
  it('treats an unanswered transfer retirement as stopped within the quit budget', async () => {
    const { client, child } = setup();
    const waiting = client.retireTransfers(['w'], ['p']);
    expect(child.postMessage.mock.calls.at(-1)?.[0]).toMatchObject({
      type: 'retire-transfers', paneIds: ['p'], windowIds: ['w'],
    });
    await vi.advanceTimersByTimeAsync(150);
    expect(await waiting).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
    client.dispose();
  });

  it('releases failed transfers and reconnects only surviving windows after an early host loss', async () => {
    const { client, child } = setup();
    const contents = { isDestroyed: () => false, postMessage: vi.fn() };
    child.postMessage.mockImplementation(() => { throw new Error('host gone'); });
    client.connectWindow('w', contents as unknown as Electron.WebContents);
    client.connectWindow('gone', contents as unknown as Electron.WebContents);
    client.assignHandoff('s', 'w');
    client.transferSessions('gone', 'w', ['s']);
    client.disconnectWindow('gone', true);
    client.setScrollback(42);
    client.setUnicodeVersion('graphemes');
    expect(await client.list()).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
    expect(contents.postMessage).not.toHaveBeenCalled();
    expect(channels).toHaveLength(2);
    for (const { port1, port2 } of channels) {
      expect(port1.close).toHaveBeenCalledOnce();
      expect(port2.close).toHaveBeenCalledOnce();
    }
    const replacement = Object.assign(new EventEmitter(), { kill: vi.fn(), postMessage: vi.fn() });
    fork.mockReturnValueOnce(replacement);
    child.emit('exit', 1);
    await vi.advanceTimersByTimeAsync(250);
    expect(replacement.postMessage.mock.calls.map(([m]) => m)).toEqual([
      expect.objectContaining({ type: 'init', scrollback: 42, unicodeVersion: 'graphemes' }),
      { type: 'connect-window', windowId: 'w' },
    ]);
    expect(contents.postMessage).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
    client.dispose();
  });

  it('closes the renderer end only when the host already owns the other port', () => {
    const { client } = setup();
    const contents = { isDestroyed: () => false, postMessage: () => { throw new Error('renderer gone'); } };
    client.connectWindow('w', contents as unknown as Electron.WebContents);
    expect(channels[0].port1.close).not.toHaveBeenCalled();
    expect(channels[0].port2.close).toHaveBeenCalledOnce();
    client.dispose();
  });

  it('posts the final requests in order and still accepts replies during shutdown', async () => {
    const { client, child } = setup();
    client.beginShutdown();
    const capture = client.serialize(100, ['w'], ['p']);
    const cleanup = client.killAll();
    expect(child.postMessage.mock.calls[1][0]).toMatchObject({ deadlineMs: Date.now() + SERIALIZE_TIMEOUT_MS });
    expect(child.postMessage.mock.calls.map(([message]) => message.type)).toEqual(['init', 'serialize', 'kill-all']);
    // A stalled sibling can exhaust the host deadline while a healthy
    // snapshot still needs to travel back through a busy message queue.
    await vi.advanceTimersByTimeAsync(SERIALIZE_TIMEOUT_MS + 350);
    child.emit('message', { type: 'serialize-result', requestId: 'main-1', buffers: [] });
    child.emit('message', { type: 'kill-all-result', requestId: 'main-2' });
    expect(await capture).toEqual([]);
    await cleanup;
    expect(vi.getTimerCount()).toBe(0);
  });

  it('leaves time within the quit deadline for saving files when capture never replies', async () => {
    const { client } = setup();
    const capture = client.serialize(100, ['w'], ['p']);
    await vi.advanceTimersByTimeAsync(4000);
    expect(await capture).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['before', 'during'])('cancels a restart after a crash %s shutdown', async (when) => {
    const { client, child } = setup();
    const capture = client.serialize(100, ['w'], ['p']);
    if (when === 'during') client.beginShutdown();
    child.emit('exit', 1);
    if (when === 'before') client.beginShutdown();
    await vi.advanceTimersByTimeAsync(5000);
    expect(await capture).toBeNull();
    expect(fork).toHaveBeenCalledOnce();
  });

  it('resolves requests promptly on a failed send or forced disposal', async () => {
    const { client, child } = setup();
    child.postMessage.mockImplementationOnce(() => { throw new Error('host gone'); });
    expect(await client.serialize(100, ['w'], ['p'])).toBeNull();
    const remaining = client.killAll();
    client.dispose();
    await remaining;
    expect(child.kill).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });
});
