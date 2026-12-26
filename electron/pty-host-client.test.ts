import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MainToHost } from '../src/shared/host-protocol';
import { SERIALIZE_TIMEOUT_MS } from '../src/shared/host-protocol';
import { PtyHostClient } from './pty-host-client';

const fork = vi.hoisted(() => vi.fn());
vi.mock('electron', () => ({ utilityProcess: { fork } }));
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
  vi.useFakeTimers();
});
afterEach(() => { vi.useRealTimers(); });

describe('PTY host shutdown', () => {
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
