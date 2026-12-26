import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { RunningTransfer, SerializedBuffer } from '../src/shared/host-protocol';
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
  retireTransfers: vi.fn<() => Promise<RunningTransfer[]>>(),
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
  host.retireTransfers.mockReset().mockResolvedValue([]);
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
  it.each(['quit', 'tray'])('guards stopped transfers after the final renderer reply on %s', async (mode) => {
    const moved = spec('a', 'p1');
    moved.tabs[0].panes.p1.startupCommand = 'once';
    host.retireTransfers.mockResolvedValue([{ ownerWindowId: 'other', paneId: 'p1' }]);
    if (mode === 'tray') await sessions.close(moved, true, undefined, ['p1']);
    else await sessions.shutdown([moved], ['p1']);
    expect(host.retireTransfers).toHaveBeenCalledExactlyOnceWith(['a'], ['p1']);
    expect(state.get().windows[0].tabs[0].panes.p1).toMatchObject({ startupCommand: 'once', requiresRestart: true });
    expect(moved.tabs[0].panes.p1.requiresRestart).toBeUndefined();
    expect(await state.readBuffer('p1')).toBe('first');
  });

  it('restores confirmed transfers normally and holds missing ones without requiring a buffer save', async () => {
    settings.window.restoreBuffers = false;
    host.retireTransfers.mockResolvedValue([{ ownerWindowId: 'a', paneId: 'p1' }]);
    await sessions.shutdown([a, b], ['p1', 'p2']);
    expect(host.retireTransfers).toHaveBeenCalledExactlyOnceWith(['a', 'b'], ['p1', 'p2']);
    const [first, second] = state.get().windows;
    expect(first.tabs[0].panes.p1.requiresRestart).toBeUndefined();
    expect(second.tabs[0].panes.p2.requiresRestart).toBe(true);
    expect(host.serialize).not.toHaveBeenCalled();
  });

  it.each(['tray', 'quit'])('checks moved shells at retirement after the last capture on %s', async (mode) => {
    let finish!: (buffers: SerializedBuffer[]) => void;
    const waiting = new Promise<SerializedBuffer[]>((resolve) => { finish = resolve; });
    host.serialize.mockReturnValueOnce(waiting);
    let exited = false;
    host.retireTransfers.mockImplementation(async () => exited ? [] : [{ ownerWindowId: 'a', paneId: 'p1' }]);
    const close = mode === 'tray' ? sessions.close(a, true, undefined, ['p1']) : undefined;
    const quit = sessions.shutdown(close ? [] : [a], close ? [] : ['p1']);
    await vi.waitFor(() => expect(host.serialize).toHaveBeenCalledOnce());
    expect(host.retireTransfers).not.toHaveBeenCalled();
    expect(host.killAll).not.toHaveBeenCalled();
    exited = true;
    finish([first]);
    await Promise.all([close, quit]);
    expect(host.retireTransfers).toHaveBeenCalledBefore(host.killAll);
    expect(state.get().windows[0].tabs[0].panes.p1.requiresRestart).toBe(true);
    expect(await state.readBuffer('p1')).toBe('first');
    expect(host.serialize).toHaveBeenCalledOnce();
  });

  it.each([true, false])('respects a pending edit on last close and immediate quit (buffers=%s)', async (buffers) => {
    settings.window.restoreSession = false;
    let ready!: () => void;
    const policy = new Promise<void>((resolve) => { ready = resolve; });
    const closing = sessions.close(a, true, policy);
    expect(sessions.pendingClose('a')).toBe(closing);
    const reopening = sessions.pendingPolicy();
    expect(reopening).toBeDefined();
    const quit = sessions.shutdown([]);
    expect(host.killAll).not.toHaveBeenCalled();
    expect(host.serialize).not.toHaveBeenCalled();
    settings.window.restoreSession = true;
    settings.window.restoreBuffers = buffers;
    ready();
    await reopening;
    expect(state.get().windows).toMatchObject([{ id: 'a' }]);
    await Promise.all([closing, quit]);
    expect(sessions.pendingPolicy()).toBeUndefined();
    expect(state.get().windows).toMatchObject([{ id: 'a' }]);
    expect(host.serialize).toHaveBeenCalledTimes(buffers ? 1 : 0);
    if (buffers) expect(host.serialize).toHaveBeenCalledBefore(host.killAll);
    expect(await state.readBuffer('p1')).toBe(buffers ? 'first' : null);
    expect(host.disconnectWindow).toHaveBeenCalledOnce();
    expect(host.killAll).toHaveBeenCalledOnce();
  });

  it('keeps the last window in the tray through a later empty quit', async () => {
    await sessions.close(a, true);
    expect(host.disconnectWindow).toHaveBeenCalledExactlyOnceWith('a', true);
    await sessions.shutdown([]);
    expect(host.serialize).toHaveBeenCalledExactlyOnceWith(5000, ['a'], ['p1']);
    expect(await state.readBuffer('p1')).toBe('first');
    expect(host.killAll).toHaveBeenCalledOnce();
  });

  it('posts cleanup after a pending tray capture without waiting for its reply, then saves it once', async () => {
    let complete!: (data: SerializedBuffer[]) => void;
    host.serialize.mockReturnValueOnce(new Promise((resolve) => { complete = resolve; }));
    const flush = vi.spyOn(state, 'flush');
    const saving = sessions.close(a, true);
    expect(sessions.close(a, true)).toBe(saving);
    expect(sessions.pendingClose('a')).toBe(saving);
    expect(flush).toHaveBeenCalled();
    const quit = sessions.shutdown([]);
    expect(host.killAll).toHaveBeenCalledOnce();
    expect(host.serialize).toHaveBeenCalledBefore(host.killAll);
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
  ])('keeps the prior scrollback on $reason', async ({ buffers }) => {
    await state.saveBuffers([first, { paneId: 'stale', data: 'stale' }]);
    host.serialize.mockResolvedValueOnce(buffers);
    await sessions.shutdown([a]);
    expect(await state.readBuffer('p1')).toBe('first');
    expect(await state.readBuffer('stale')).toBe(buffers === null ? 'stale' : null);
    expect(host.killAll).toHaveBeenCalledOnce();
  });

  it('replaces cleared history without discarding an unavailable sibling', async () => {
    await state.saveBuffers([first, second]);
    host.serialize.mockResolvedValueOnce([{ ...first, data: '' }]);
    await sessions.shutdown([a, b]);
    expect(await state.readBuffer('p1')).toBe('');
    expect(await state.readBuffer('p2')).toBe('second');
  });

  it('retains the previous buffer and still reaps shells when the host rejects capture', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await state.saveBuffers([first]);
    host.serialize.mockRejectedValueOnce(new Error('host lost'));
    await sessions.close(a, true);
    await sessions.shutdown([]);
    expect(warn).toHaveBeenCalledOnce();
    expect(host.disconnectWindow).toHaveBeenCalledExactlyOnceWith('a', true);
    expect(host.killAll).toHaveBeenCalledOnce();
    expect(await state.readBuffer('p1')).toBe('first');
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
    await state.saveBuffers([first, second]);
    await sessions.close(a, false);
    expect(state.get().windows.map((spec) => spec.id)).toEqual(['b']);
    expect(state.get().closedTabs[0].id).toBe('a');
    expect(await state.readBuffer('p1')).toBeNull();
    expect(await state.readBuffer('p2')).toBe('second');
    settings.window.restoreBuffers = false;
    await sessions.shutdown([b]);
    expect(await state.readBuffer('p2')).toBeNull();
    expect(host.serialize).not.toHaveBeenCalled();
  });

  it.each(['empty', 'disabled'])('prunes history after an %s last window leaves the app in the tray', async (mode) => {
    await state.saveBuffers([first]);
    if (mode === 'disabled') settings.window.restoreSession = false;
    await sessions.close(mode === 'empty' ? { ...a, tabs: [], activeTabId: null } : a, true);
    expect(host.serialize).not.toHaveBeenCalled();
    expect(await state.readBuffer('p1')).toBeNull();
  });

  it('only accepts a pane from its own window when both owners are requested', async () => {
    host.serialize.mockResolvedValue([first, second, { ...first, paneId: 'p2' }, { ...second, paneId: 'p1' }]);
    await sessions.shutdown([a, b]);
    expect(await state.readBuffer('p1')).toBe('first');
    expect(await state.readBuffer('p2')).toBe('second');
  });

  it('retains prior history and skips replacement if the layout could not be committed', async () => {
    await state.saveBuffers([first]);
    await state.flush();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(state, 'flush').mockResolvedValueOnce(false);
    const save = vi.spyOn(state, 'saveBuffers');
    state.removeWindow(a.id);
    host.serialize.mockResolvedValue([second]);
    await sessions.shutdown([b]);
    expect(save).not.toHaveBeenCalled();
    expect(await state.readBuffer('p1')).toBe('first');
    expect(await state.readBuffer('p2')).toBeNull();
    expect(warn).toHaveBeenCalledOnce();
    expect(host.killAll).toHaveBeenCalledOnce();
  });

  it('starts cleanup while both layout I/O and the final snapshot are stalled', async () => {
    let release!: (value: boolean) => void;
    let captured!: (items: SerializedBuffer[]) => void;
    host.serialize.mockReturnValueOnce(new Promise((resolve) => { captured = resolve; }));
    vi.spyOn(state, 'flush').mockReturnValueOnce(new Promise((resolve) => { release = resolve; }));
    const save = vi.spyOn(state, 'saveBuffers');
    const quit = sessions.shutdown([a]);
    expect(host.killAll).toHaveBeenCalledOnce();
    expect(host.serialize).toHaveBeenCalledBefore(host.killAll);
    expect(save).not.toHaveBeenCalled();
    release(true);
    captured([first]);
    await quit;
    expect(await state.readBuffer('p1')).toBe('first');
  });

  it('disconnects ordinary windows independently of the disk and waits for their layout before quit', async () => {
    let release!: (value: boolean) => void;
    vi.spyOn(state, 'flush').mockReturnValueOnce(new Promise((resolve) => { release = resolve; }));
    const closing = sessions.close(a, false);
    await vi.waitFor(() => expect(host.disconnectWindow).toHaveBeenCalledExactlyOnceWith('a', true));
    const quit = sessions.shutdown([b]);
    await vi.waitFor(() => expect(host.killAll).toHaveBeenCalledOnce());
    expect(sessions.pendingClose('a')).toBe(closing);
    release(true);
    await quit;
    expect(sessions.pendingClose('a')).toBeUndefined();
  });

  it('treats a new window with the same id as a separate close before bootstrap', async () => {
    let release!: (items: SerializedBuffer[]) => void;
    host.serialize.mockReturnValueOnce(new Promise((resolve) => { release = resolve; }));
    const old = sessions.close(a, true);
    const reopened = { ...a };
    state.setWindow(reopened);
    state.setWindow(b);
    const next = sessions.close(reopened, false);
    expect(next).not.toBe(old);
    expect(sessions.pendingClose(a.id)).toBe(next);
    expect(state.get().windows.map((spec) => spec.id)).toEqual(['b']);
    expect(state.get().closedTabs[0].id).toBe(a.tabs[0].id);
    release([first]);
    await next;
    expect(host.serialize).toHaveBeenCalledOnce();
    expect(host.disconnectWindow).toHaveBeenCalledExactlyOnceWith('a', true);
  });

  it('captures the original host just once while a reopened window waits for bootstrap', async () => {
    let release!: (items: SerializedBuffer[]) => void;
    host.serialize.mockReturnValueOnce(new Promise((resolve) => { release = resolve; }));
    const old = sessions.close(a, true);
    const quit = sessions.shutdown([{ ...a }]);
    release([first]);
    await Promise.all([old, quit]);
    expect(host.serialize).toHaveBeenCalledOnce();
    expect(host.disconnectWindow).toHaveBeenCalledExactlyOnceWith('a', true);
    expect(await state.readBuffer('p1')).toBe('first');
  });

  it('retires disabled normal sessions and their files while retaining quake', async () => {
    settings.window.restoreSession = false;
    await state.saveBuffers([first, second]);
    const quake = { ...spec('q', 'q1'), kind: 'quake' as const };
    host.serialize.mockResolvedValue([{ ...first, ownerWindowId: 'q', paneId: 'q1' }]);
    await sessions.shutdown([b, quake]);
    expect(host.serialize).toHaveBeenCalledExactlyOnceWith(5000, ['q'], ['q1']);
    expect(state.get().windows.map((spec) => spec.id)).toEqual(['q']);
    expect(await state.readBuffer('p1')).toBeNull();
    expect(await state.readBuffer('p2')).toBeNull();
    expect(await state.readBuffer('q1')).toBe('first');
  });
});
