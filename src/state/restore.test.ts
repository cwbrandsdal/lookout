import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SessionInfo } from '../shared/host-protocol';
import { terminals } from '../terminal/terminal-manager';
import { hydrateWindow } from './actions';
import { getState, setState, useApp, type TabRuntime } from './store';

vi.mock('../terminal/terminal-manager', () => ({
  terminals: { start: vi.fn(), adopt: vi.fn(), hasStarted: vi.fn() },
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
  vi.stubGlobal('window', { setTimeout, lookout: { getRestoredBuffer: vi.fn().mockResolvedValue('history') } });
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

describe('window restore', () => {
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

  it('claims live shells in parallel, avoiding fallback creation for a cancelled attach', async () => {
    const tabs = [tab('a'), tab('b', ['p1', 'p2'])];
    setState({ tabs, activeTabId: 'b' });
    const live = new Map(['a', 'p1', 'p2'].map((id) => [id, { sessionId: id, kind: 'shell' } as SessionInfo]));
    vi.mocked(terminals.adopt).mockImplementation(async (id) => id === 'a' ? 'cancelled' : id === 'p2' ? 'missing' : 'attached');
    const boot = hydrateWindow(tabs, live);
    expect(vi.mocked(terminals.adopt).mock.calls.map(([id]) => id)).toEqual(['p2', 'a', 'p1']);
    await boot;
    await vi.runAllTimersAsync();
    expect(started()).toEqual(['p2']);
  });
});
