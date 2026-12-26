import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SerializedBuffer } from '../src/shared/host-protocol';
import type { WindowSpec } from '../src/shared/session';
import { createDefaultSettings } from '../src/shared/settings-defaults';
import { SessionPersistence } from './session-persistence';
import { StateStore } from './state-store';

function spec(id: string, paneId: string): WindowSpec {
  return {
    id, kind: 'normal', activeTabId: id,
    tabs: [{
      id, focusedPaneId: paneId, layout: { type: 'pane', paneId },
      panes: { [paneId]: { id: paneId, profileId: 'cmd' } },
    }],
  };
}

const a = spec('a', 'p1');
const b = spec('b', 'p2');
const first = { sessionId: 's1', ownerWindowId: 'a', paneId: 'p1', data: 'first' };
const second = { sessionId: 's2', ownerWindowId: 'b', paneId: 'p2', data: 'second' };
let dir: string;
let state: StateStore;
let sessions: SessionPersistence;
let settings: ReturnType<typeof createDefaultSettings>;
const host = {
  serialize: vi.fn<() => Promise<SerializedBuffer[] | null>>(),
  disconnectWindow: vi.fn(),
  killAll: vi.fn<() => Promise<void>>(),
};

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'lookout-shutdown-'));
  state = await StateStore.open(dir);
  state.setWindow(a);
  settings = createDefaultSettings();
  settings.window.restoreSession = true;
  settings.window.restoreBuffers = true;
  settings.terminal.scrollback = 10_000;
  host.serialize.mockReset().mockResolvedValue([first]);
  host.killAll.mockReset().mockResolvedValue();
  host.disconnectWindow.mockReset();
  sessions = new SessionPersistence(state, host, () => settings);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await state.dispose();
  await rm(dir, { recursive: true, force: true });
});

describe('session persistence', () => {
  it('keeps the last window in the tray through a later empty quit', async () => {
    await sessions.close(a, true);
    expect(host.disconnectWindow).toHaveBeenCalledExactlyOnceWith('a', true);
    await sessions.shutdown([]);
    expect(host.serialize).toHaveBeenCalledExactlyOnceWith(5000, ['a'], ['p1']);
    expect(await state.readBuffer('p1')).toBe('first');
    expect(host.killAll).toHaveBeenCalledOnce();
  });

  it('coalesces duplicate closes, waits on a pending close during quit, and flushes layout in parallel', async () => {
    let complete!: (data: SerializedBuffer[]) => void;
    host.serialize.mockReturnValueOnce(new Promise((resolve) => { complete = resolve; }));
    const flush = vi.spyOn(state, 'flush');
    const saving = sessions.close(a, true);
    expect(sessions.close(a, true)).toBe(saving);
    expect(sessions.pendingClose('a')).toBe(saving);
    expect(flush).toHaveBeenCalled();
    const quit = sessions.shutdown([]);
    await Promise.resolve();
    expect(host.killAll).not.toHaveBeenCalled();
    expect(host.disconnectWindow).not.toHaveBeenCalled();
    complete([first]);
    await quit;
    expect(sessions.pendingClose('a')).toBeUndefined();
    expect(host.serialize).toHaveBeenCalledOnce();
    expect(host.killAll).toHaveBeenCalledOnce();
    expect(await state.readBuffer('p1')).toBe('first');
  });

  it('filters both ends by owner and pane, retaining other windows and pruning stale buffers', async () => {
    state.setWindow(b);
    await state.saveBuffers([{ paneId: 'p2', data: 'cached' }, { paneId: 'stale', data: 'orphan' }]);
    host.serialize.mockResolvedValue([first, second, { ...second, paneId: 'p1' }, { ...first, paneId: 'stale' }]);
    await sessions.close(a, true);
    expect(await state.readBuffer('p1')).toBe('first');
    expect(await state.readBuffer('p2')).toBe('cached');
    expect(await state.readBuffer('stale')).toBeNull();
    await sessions.shutdown([b]);
    expect(host.serialize).toHaveBeenLastCalledWith(5000, ['b'], ['p2']);
    expect(await state.readBuffer('p1')).toBe('first');
    expect(await state.readBuffer('p2')).toBe('second');
  });

  it.each([
    { buffers: null, reason: 'host timeout' },
    { buffers: [], reason: 'no session yet' },
    { buffers: [{ ...first, data: '' }], reason: 'failed mirror serialization' },
  ])('keeps the prior scrollback on $reason', async ({ buffers }) => {
    await state.saveBuffers([first, { paneId: 'stale', data: 'stale' }]);
    host.serialize.mockResolvedValueOnce(buffers);
    await sessions.shutdown([a]);
    expect(await state.readBuffer('p1')).toBe('first');
    expect(await state.readBuffer('stale')).toBe(buffers === null ? 'stale' : null);
    expect(host.killAll).toHaveBeenCalledOnce();
  });

  it('still disconnects and reaps shells when disk I/O fails', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(state, 'saveBuffers').mockRejectedValue(new Error('full'));
    await sessions.close(a, true);
    await sessions.shutdown([b]);
    expect(host.disconnectWindow).toHaveBeenCalledExactlyOnceWith('a', true);
    expect(host.killAll).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it('closes an ordinary secondary window without snapshotting and honors disabled restore', async () => {
    state.setWindow(b);
    await sessions.close(a, false);
    expect(state.get().windows.map((spec) => spec.id)).toEqual(['b']);
    expect(state.get().closedTabs[0].id).toBe('a');
    settings.window.restoreBuffers = false;
    await sessions.shutdown([b]);
    expect(host.serialize).not.toHaveBeenCalled();
  });
});
