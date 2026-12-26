import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SessionInfo } from '../shared/host-protocol';
import { terminals } from '../terminal/terminal-manager';
import { activateTab, closePane, handleWindowAction, hydrateWindow, isPaneBusy, moveTabToNewWindow, newTab, requestWindowClose, restartPane, snapshotWindow } from './actions';
import { queueSettingsEdit } from './settings-sync';
import { createRuntime, getState, setState, useApp, type TabRuntime } from './store';

vi.mock('../terminal/terminal-manager', () => ({
  initRuntime: vi.fn(),
  terminals: {
    start: vi.fn(), restart: vi.fn(), adopt: vi.fn(), hasStarted: vi.fn(), showStoppedShell: vi.fn(),
    pendingCreate: vi.fn(), sessionIdOf: vi.fn(), destroy: vi.fn(), reserve: vi.fn(),
  },
}));

function tab(id: string, ids = [id]): TabRuntime {
  const children = ids.map((paneId) => ({ type: 'pane' as const, paneId }));
  return {
    id, panes: Object.fromEntries(ids.map((paneId) => [paneId, { id: paneId, profileId: 'cmd' }])),
    layout: children.length === 1 ? children[0] : { type: 'split', direction: 'row', children, sizes: children.map(() => 1 / ids.length) },
    focusedPaneId: ids.at(-1)!, broadcast: false, zoomedPaneId: null,
  };
}

const started = () => vi.mocked(terminals.start).mock.calls.map(([id]) => id);

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('requestAnimationFrame', vi.fn().mockReturnValue(1));
  vi.stubGlobal('cancelAnimationFrame', vi.fn());
  vi.stubGlobal('window', { setTimeout, clearTimeout, lookout: {
    getRestoredBuffer: vi.fn().mockResolvedValue('history'),
    saveWindow: vi.fn(), moveTabToNewWindow: vi.fn(), closeConfirmed: vi.fn(),
  } });
  vi.mocked(terminals.start).mockResolvedValue();
  vi.mocked(terminals.hasStarted).mockReturnValue(false);
  vi.mocked(terminals.adopt).mockResolvedValue('attached');
  useApp.setState(useApp.getInitialState(), true);
});

afterEach(() => {
  vi.resetAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('tab transfer', () => {
  it('keeps a stopped transfer stopped on cold restore until the user successfully restarts it', async () => {
    const moved = tab('p');
    moved.panes.p.startupCommand = 'run-once';
    setState({ tabs: [moved], activeTabId: 'p' });
    await hydrateWindow([moved], new Map(), { p: null });
    const saved = snapshotWindow().tabs[0];
    expect(saved.panes.p.requiresRestart).toBe(true);
    const restored = { ...saved, zoomedPaneId: null, broadcast: false };
    setState({ tabs: [restored], runtime: {} });
    await hydrateWindow([restored], new Map());
    expect(terminals.showStoppedShell).toHaveBeenCalledTimes(2);
    expect(started()).toEqual([]);
    restartPane('p');
    expect(terminals.restart).toHaveBeenCalledOnce();
    setState({ runtime: { p: { ...createRuntime(), status: 'running', sessionId: 'resumed' } } });
    expect(snapshotWindow().tabs[0].panes.p.requiresRestart).toBeUndefined();
    expect(saved.panes.p.requiresRestart).toBe(true);
  });

  it('retains an explicit stop when a hidden transfer moves again before restoration', async () => {
    const tabs = [tab('front'), tab('queued', ['stopped', 'never-started'])];
    tabs[1].panes.stopped.startupCommand = 'run-once';
    setState({ tabs, activeTabId: 'front' });
    const reservations = new Map<string, string | null>();
    vi.mocked(terminals.reserve).mockImplementation((id, sid) => { reservations.set(id, sid); });
    vi.mocked(terminals.sessionIdOf).mockImplementation((id) => reservations.get(id));
    await hydrateWindow(tabs, new Map(), { stopped: null });
    moveTabToNewWindow('queued');
    expect(window.lookout.moveTabToNewWindow).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ tabs: [expect.objectContaining({ id: 'front' })] }),
      expect.objectContaining({ id: 'queued' }), { stopped: null }, undefined,
    );
    await vi.runAllTimersAsync();
    expect(started()).toEqual(['front']);
  });

  it('uses only matching, live sessions to protect busy panes during queued and in-flight attaches', async () => {
    const tabs = [tab('front'), tab('bg', ['remote', 'old', 'done', 'stopped'])];
    const live = new Map(['remote', 'old', 'done', 'stopped'].map((id) => [id, {
      sessionId: 's-' + id, kind: 'shell', shellKind: 'ssh', integrated: false, exited: id === 'done',
    } as SessionInfo]));
    setState({ tabs, activeTabId: 'front' });
    let finish!: (result: 'attached') => void;
    vi.mocked(terminals.adopt).mockImplementation(async (id) => id === 'remote'
      ? await new Promise<'attached'>((done) => { finish = done; }) : 'attached');
    await hydrateWindow(tabs, live, { old: 'new-id', stopped: null });
    expect(isPaneBusy('remote')).toBe(true);
    for (const id of ['old', 'done', 'stopped']) expect(isPaneBusy(id)).toBe(false);
    await vi.runAllTimersAsync();
    expect(isPaneBusy('remote')).toBe(true);
    closePane('remote');
    expect(getState().ui.dialog?.kind).toBe('confirm');
    expect(terminals.destroy).not.toHaveBeenCalled();
    finish('attached');
  });

  it('keeps the window alive for queued launches when the last shell exits during bootstrap', () => {
    setState({ windowId: 'w', ready: false, tabs: [tab('p')], activeTabId: 'p', runtime: { p: createRuntime() } });
    closePane('p', { force: true });
    expect(getState().tabs).toHaveLength(0);
    expect(window.lookout.closeConfirmed).not.toHaveBeenCalled();
    expect(window.lookout.saveWindow).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ tabs: [], activeTabId: null }));
  });

  it.each(['tab', 'split'])('retires a completed command during resume of a multi-pane %s', (mode) => {
    const tabs = mode === 'tab' ? [tab('old'), tab('other')] : [tab('pair', ['old', 'other'])];
    tabs[0].panes.old.startupCommand = 'run-once';
    setState({ windowId: 'w', ready: false, tabs, activeTabId: tabs[0].id, runtime: { old: createRuntime(), other: createRuntime() } });
    closePane('old', { force: true });
    expect(window.lookout.closeConfirmed).not.toHaveBeenCalled();
    const saved = vi.mocked(window.lookout.saveWindow).mock.calls[0][0];
    expect(saved.tabs.flatMap((entry) => Object.keys(entry.panes))).toEqual(['other']);
  });

  it('publishes the empty source and transfer in one message before closing the only tab', () => {
    setState({ tabs: [tab('moved')], activeTabId: 'moved' });
    vi.mocked(terminals.sessionIdOf).mockReturnValue('original');
    const at = { x: 123, y: 234 };
    moveTabToNewWindow('moved', at);
    expect(terminals.destroy).toHaveBeenCalledExactlyOnceWith('moved', false);
    expect(window.lookout.saveWindow).not.toHaveBeenCalled();
    expect(window.lookout.moveTabToNewWindow).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ tabs: [], activeTabId: null }),
      expect.objectContaining({ id: 'moved' }), { moved: 'original' }, at,
    );
    expect(window.lookout.moveTabToNewWindow).toHaveBeenCalledBefore(vi.mocked(window.lookout.closeConfirmed));
  });

  it('distinguishes stopped shells from panes that have never launched', () => {
    const moved = tab('moved', ['stopped', 'failed', 'queued']);
    setState({
      tabs: [tab('other'), moved], activeTabId: moved.id,
      runtime: {
        stopped: { ...createRuntime(), status: 'exited' },
        failed: { ...createRuntime(), status: 'error' },
        queued: createRuntime(),
      },
    });
    moveTabToNewWindow();
    expect(window.lookout.moveTabToNewWindow).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ tabs: [expect.objectContaining({ id: 'other' })] }),
      expect.objectContaining({ id: 'moved' }), { stopped: null, failed: null }, undefined,
    );
  });

  it('never launches a missing or stopped transferred shell, even if the live listing is incomplete', async () => {
    const moved = tab('moved', ['stopped', 'lost', 'queued', 'old']);
    moved.panes.lost.startupCommand = 'run-once';
    setState({ tabs: [moved], activeTabId: moved.id });
    vi.mocked(terminals.adopt).mockImplementation(async (_, sessionId) => sessionId === 'expected' ? 'attached' : 'missing');
    const live = new Map([['old', { sessionId: 'stale', kind: 'shell', cols: 5, rows: 4 } as SessionInfo]]);
    await hydrateWindow([moved], live, { stopped: null, lost: 'gone', old: 'expected' });
    expect(vi.mocked(terminals.adopt).mock.calls.map(([id, sid]) => [id, sid])).toEqual([['old', 'expected'], ['lost', 'gone']]);
    expect(vi.mocked(terminals.adopt).mock.calls[0][3]).toBeUndefined();
    expect(vi.mocked(terminals.showStoppedShell).mock.calls.map(([id]) => id)).toEqual(['stopped', 'lost']);
    expect(started()).toEqual(['queued']);
  });

  it('waits for a submitted create, then checks the current tab before transferring once', async () => {
    setState({ tabs: [tab('first'), tab('next')], activeTabId: 'first' });
    let complete!: () => void;
    vi.mocked(terminals.pendingCreate).mockReturnValueOnce(new Promise<void>((resolve) => { complete = resolve; }));
    moveTabToNewWindow('next');
    expect(window.lookout.moveTabToNewWindow).not.toHaveBeenCalled();
    expect(terminals.destroy).not.toHaveBeenCalled();
    vi.mocked(terminals.sessionIdOf).mockReturnValue('live');
    complete();
    await vi.runAllTimersAsync();
    expect(window.lookout.moveTabToNewWindow).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ tabs: [expect.objectContaining({ id: 'first' })] }),
      expect.objectContaining({ id: 'next' }), { next: 'live' }, undefined,
    );
    expect(getState().tabs.map((t) => t.id)).toEqual(['first']);
    expect(window.lookout.closeConfirmed).not.toHaveBeenCalled();
  });

  it('does not move a tab that closed while its create was in flight', async () => {
    setState({ tabs: [tab('first'), tab('next')], activeTabId: 'first' });
    vi.mocked(terminals.pendingCreate).mockReturnValueOnce(Promise.resolve());
    moveTabToNewWindow('next');
    setState({ tabs: [tab('first')] });
    await vi.runAllTimersAsync();
    expect(window.lookout.moveTabToNewWindow).not.toHaveBeenCalled();
  });
});

describe('window restore', () => {
  it('acknowledges quit only after pending Settings edits have settled', async () => {
    let finish!: () => void;
    const edit = queueSettingsEdit(() => new Promise<void>((resolve) => { finish = resolve; }));
    handleWindowAction({ type: 'save-window' });
    await vi.advanceTimersByTimeAsync(300);
    expect(window.lookout.saveWindow).toHaveBeenCalledExactlyOnceWith(snapshotWindow(), 'draining-settings');
    finish();
    await edit;
    await vi.advanceTimersByTimeAsync(1);
    expect(window.lookout.saveWindow).toHaveBeenLastCalledWith(snapshotWindow(), true);
  });

  it.each([10, 1000])('defers window close for queued edits with a bounded timeout (%i ms)', async (delay) => {
    const edit = queueSettingsEdit(() => new Promise<void>((resolve) => setTimeout(resolve, delay)));
    requestWindowClose();
    expect(window.lookout.closeConfirmed).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(Math.min(delay, 750));
    expect(window.lookout.closeConfirmed).toHaveBeenCalledOnce();
    await vi.runAllTimersAsync();
    await edit;
    expect(window.lookout.closeConfirmed).toHaveBeenCalledOnce();
  });

  it('protects a retained SSH session after an attach error but skips a failed launch', () => {
    const failed = { ...createRuntime(), status: 'error' as const, shellKind: 'ssh' as const };
    setState({ ready: true, tabs: [tab('remote')], runtime: { remote: { ...failed, sessionId: 'live' }, failed } });
    expect(isPaneBusy('failed')).toBe(false);
    expect(isPaneBusy('remote')).toBe(true);
    requestWindowClose();
    expect(getState().ui.dialog?.kind).toBe('confirm');
    expect(window.lookout.closeConfirmed).not.toHaveBeenCalled();
  });

  it.each([null, 'Listing timed out'])('protects unlisted panes and preserves the snapshot during startup (%s)', (bootError) => {
    setState({ windowId: 'w', tabs: [tab('remote')], bootError });
    requestWindowClose();
    const dialog = getState().ui.dialog;
    expect(dialog?.kind).toBe('confirm');
    expect(window.lookout.closeConfirmed).not.toHaveBeenCalled();
    if (dialog?.kind === 'confirm') dialog.onConfirm();
    expect(window.lookout.closeConfirmed).toHaveBeenCalledOnce();
    expect(window.lookout.saveWindow).not.toHaveBeenCalled();
  });

  it('honors disabled close prompts before the session list arrives', () => {
    const { settings } = getState();
    setState({ windowId: 'w', tabs: [tab('p')], settings: { ...settings, window: { ...settings.window, confirmCloseRunning: false } } });
    requestWindowClose();
    expect(getState().ui.dialog).toBeNull();
    expect(window.lookout.closeConfirmed).toHaveBeenCalledOnce();
    expect(window.lookout.saveWindow).not.toHaveBeenCalled();
  });

  it('discovers a history file case-insensitively without changing the pane id', async () => {
    const tabs = [tab('PaneA')];
    setState({ tabs, activeTabId: 'PaneA', restoredPaneIds: new Set(['panea']) });
    await hydrateWindow(tabs, new Map());
    expect(started()).toEqual(['PaneA']);
    expect(window.lookout.getRestoredBuffer).toHaveBeenCalledExactlyOnceWith('PaneA');
  });

  it('yields one frame after the focused history, then starts background work once', async () => {
    const tabs = [tab('active'), tab('hidden')];
    setState({ tabs, activeTabId: 'active', restoredPaneIds: new Set(['active', 'hidden']) });
    let finish!: () => void;
    vi.mocked(terminals.start).mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    await hydrateWindow(tabs, new Map());
    await vi.advanceTimersByTimeAsync(50);
    expect(started()).toEqual(['active']);
    expect(requestAnimationFrame).not.toHaveBeenCalled();
    finish();
    await vi.advanceTimersByTimeAsync(1);
    expect(started()).toEqual(['active']);
    vi.mocked(requestAnimationFrame).mock.calls[0][0](51);
    await vi.advanceTimersByTimeAsync(1);
    expect(started()).toEqual(['active', 'hidden']);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('bounds a stalled history restore and ignores its late completion', async () => {
    const tabs = [tab('active'), tab('hidden')];
    setState({ tabs, activeTabId: 'active', restoredPaneIds: new Set(['active']) });
    let finish!: () => void;
    vi.mocked(terminals.start).mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    await hydrateWindow(tabs, new Map());
    await vi.advanceTimersByTimeAsync(255);
    expect(started()).toEqual(['active', 'hidden']);
    finish();
    await vi.runAllTimersAsync();
    expect(requestAnimationFrame).not.toHaveBeenCalled();
    expect(started()).toEqual(['active', 'hidden']);
  });

  it('cancels a paused animation frame and runs the background queue once', async () => {
    const tabs = [tab('active'), tab('hidden')];
    setState({ tabs, activeTabId: 'active', restoredPaneIds: new Set(['active']) });
    await hydrateWindow(tabs, new Map());
    await vi.advanceTimersByTimeAsync(255);
    expect(cancelAnimationFrame).toHaveBeenCalledExactlyOnceWith(1);
    expect(started()).toEqual(['active', 'hidden']);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('wakes the six workers on activation without creating extra workers when cycling tabs', async () => {
    const tabs = Array.from({ length: 22 }, (_, i) => tab('t' + i));
    setState({ tabs, activeTabId: 't0', restoredPaneIds: new Set(['t0']) });
    const finish: Array<() => void> = [];
    vi.mocked(terminals.start).mockImplementation(() => new Promise((resolve) => finish.push(resolve)));
    await hydrateWindow(tabs, new Map());
    activateTab('t21');
    await vi.advanceTimersByTimeAsync(1);
    expect(started().slice(0, 2)).toEqual(['t0', 't21']);
    for (const { id } of tabs) activateTab(id);
    await vi.advanceTimersByTimeAsync(300);
    expect(finish).toHaveLength(7);
    while (finish.length) {
      finish.splice(0).forEach((resolve) => resolve());
      await vi.runAllTimersAsync();
    }
    expect(new Set(started()).size).toBe(22);
    expect(started()).toHaveLength(22);
  });

  it('publishes one runtime snapshot, starts the focused split first and restores background tabs without activation', async () => {
    const tabs = [tab('a'), tab('b', ['p1', 'p2']), tab('c')];
    setState({ tabs, activeTabId: 'b', restoredPaneIds: new Set(['a']) });
    const onChange = vi.fn();
    const off = useApp.subscribe(onChange);
    await hydrateWindow(tabs, new Map());
    off();
    expect(onChange).toHaveBeenCalledOnce();
    expect(Object.keys(getState().runtime)).toHaveLength(4);
    expect(started()).toEqual(['p2', 'p1']);
    expect(window.lookout.getRestoredBuffer).not.toHaveBeenCalled();
    await vi.runAllTimersAsync();
    expect(started()).toEqual(['p2', 'p1', 'a', 'c']);
    expect(window.lookout.getRestoredBuffer).toHaveBeenCalledExactlyOnceWith('a');
  });

  it('limits in-flight launches and prioritizes a newly focused pane when a slot opens', async () => {
    const tabs = Array.from({ length: 20 }, (_, i) => tab('tab' + i));
    setState({ tabs, activeTabId: 'tab0' });
    const finish: Array<() => void> = [];
    vi.mocked(terminals.start).mockImplementation((id) =>
      id === 'tab0' ? Promise.resolve() : new Promise((resolve) => finish.push(resolve)));
    await hydrateWindow(tabs, new Map());
    await vi.runAllTimersAsync();
    expect(finish.length).toBeGreaterThan(0);
    expect(finish.length).toBeLessThan(19);
    setState({ activeTabId: 'tab19' });
    finish.shift()!();
    await vi.runAllTimersAsync();
    expect(started().at(-1)).toBe('tab19');
    while (finish.length) {
      finish.splice(0).forEach((resolve) => resolve());
      await vi.runAllTimersAsync();
    }
    expect(new Set(started()).size).toBe(tabs.length);
    expect(started()).toHaveLength(tabs.length);
  });

  it('skips a closed, transferred, or restarted pane while retaining a pane moved between tabs', async () => {
    const tabs = [tab('live'), tab('closed'), tab('transferred'), tab('restarted'), tab('moving')];
    setState({ tabs, activeTabId: 'live' });
    await hydrateWindow(tabs, new Map());
    setState({ tabs: [tabs[0], tabs[3], tab('destination', ['moving'])] });
    vi.mocked(terminals.hasStarted).mockImplementation((id) => id === 'restarted');
    await vi.runAllTimersAsync();
    expect(started()).toEqual(['live', 'moving']);
  });

  it('reserves hidden live sessions and starts only the visible splits before their first reply', async () => {
    const tabs = [...Array.from({ length: 18 }, (_, i) => tab('t' + i)), tab('visible', ['one', 'two', 'three'])];
    setState({ tabs, activeTabId: 'visible' });
    const live = new Map(tabs.flatMap((tab) => Object.keys(tab.panes)).map((id) => [id, {
      sessionId: 's-' + id, kind: 'shell', cols: 92, rows: 32,
    } as SessionInfo]));
    const finish: Array<() => void> = [];
    vi.mocked(terminals.adopt).mockImplementation(() =>
      new Promise((resolve) => finish.push(() => resolve('attached'))));
    const boot = hydrateWindow(tabs, live);
    const adopted = () => vi.mocked(terminals.adopt).mock.calls.map(([id]) => id);
    expect(adopted()).toEqual(['three', 'one', 'two']);
    expect(terminals.reserve).toHaveBeenCalledTimes(18);
    expect(terminals.reserve).toHaveBeenCalledWith('t1', 's-t1');
    await vi.runAllTimersAsync();
    expect(finish).toHaveLength(3);
    finish.splice(0).forEach((done) => done());
    await boot;
    await vi.runAllTimersAsync();
    expect(finish.length).toBe(6);
    setState({ activeTabId: 't16' });
    finish.shift()!();
    await vi.runAllTimersAsync();
    expect(adopted().at(-1)).toBe('t16');
    while (finish.length) {
      finish.splice(0).forEach((done) => done());
      await vi.runAllTimersAsync();
    }
    expect(adopted().length).toBe(live.size);
    expect(new Set(adopted()).size).toBe(live.size);
    expect(terminals.start).not.toHaveBeenCalled();
  });

  it('claims visible shells in parallel, avoiding fallback creation for a cancelled attach', async () => {
    const tabs = [tab('a'), tab('b', ['p1', 'p2'])];
    setState({ tabs, activeTabId: 'b' });
    const live = new Map(['a', 'p1', 'p2'].map((id) => [id, { sessionId: id, kind: 'shell' } as SessionInfo]));
    vi.mocked(terminals.adopt).mockImplementation(async (id) => id === 'a' ? 'cancelled' : id === 'p2' ? 'missing' : 'attached');
    const boot = hydrateWindow(tabs, live);
    expect(vi.mocked(terminals.adopt).mock.calls.map(([id]) => id)).toEqual(['p2', 'p1']);
    await boot;
    await vi.runAllTimersAsync();
    expect(vi.mocked(terminals.adopt).mock.calls.map(([id]) => id)).toEqual(['p2', 'p1', 'a']);
    expect(started()).toEqual(['p2']);
  });

  it('tags restored launches with restored: true while leaving interactive new tabs untagged', async () => {
    const tabs = [tab('bg'), tab('active')];
    setState({ tabs, activeTabId: 'active' });
    await hydrateWindow(tabs, new Map());
    await vi.runAllTimersAsync();

    const restoreCalls = vi.mocked(terminals.start).mock.calls;
    expect(restoreCalls.map(([id, launch]) => [id, launch.restored])).toEqual([
      ['active', true],
      ['bg', true],
    ]);

    vi.mocked(terminals.start).mockClear();
    newTab();
    const interactiveCalls = vi.mocked(terminals.start).mock.calls;
    expect(interactiveCalls).toHaveLength(1);
    expect(interactiveCalls[0][1].restored).toBeUndefined();

    restartPane('active');
    const restartCalls = vi.mocked(terminals.restart).mock.calls;
    expect(restartCalls).toHaveLength(1);
    expect(restartCalls[0][1].restored).toBeUndefined();
  });
});
