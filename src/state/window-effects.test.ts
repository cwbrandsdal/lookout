import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { LookoutBridge } from '../shared/ipc';
import { activateTab, findProfile, focusPane, getActiveTab, tabOfPane } from './actions';
import { createRuntime, getState, patchRuntime, patchUi, setState, updateTab, useApp, type TabRuntime } from './store';
import { installWindowEffects } from './window-effects';

vi.mock('../terminal/terminal-manager', () => ({ terminals: { focus: vi.fn() } }));

function tab(id: string): TabRuntime {
  return {
    id, layout: { type: 'pane', paneId: id }, panes: { [id]: { id, profileId: 'cmd' } },
    focusedPaneId: id, zoomedPaneId: null, broadcast: false,
  };
}

const bridge = {
  onGit: vi.fn<LookoutBridge['onGit']>(() => () => {}),
  gitWatch: vi.fn(),
  gitUnwatch: vi.fn(),
  setTitle: vi.fn(),
  setProgress: vi.fn(),
  saveWindow: vi.fn(),
};

let dispose: () => void;
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('requestAnimationFrame', vi.fn());
  vi.clearAllMocks();
  useApp.setState(useApp.getInitialState(), true);
  setState({
    tabs: [tab('a'), tab('b')], activeTabId: 'a',
    runtime: { a: { ...createRuntime(), cwd: 'C:\\One' }, b: { ...createRuntime(), cwd: 'c:\\one' } },
  });
  dispose = installWindowEffects(bridge);
});

afterEach(() => {
  dispose();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('window effects', () => {
  it('keeps unrelated UI updates off the persistence, status and Git paths', () => {
    for (let i = 0; i < 100; i++) patchUi({ paneDrag: { paneId: 'a', x: i, y: i, target: null } });
    expect(vi.getTimerCount()).toBe(0);
    expect(bridge.saveWindow).toHaveBeenCalledTimes(1);
    expect(bridge.setTitle).toHaveBeenCalledExactlyOnceWith('One');
    expect(bridge.setProgress).toHaveBeenCalledExactlyOnceWith({ mode: 'none', value: 0 });
    expect(bridge.gitWatch).toHaveBeenCalledExactlyOnceWith('C:\\One');
  });

  it('publishes a shared Git status burst once and drops messages from removed watches', () => {
    patchRuntime('b', { cwd: 'C:\\Two' });
    vi.advanceTimersByTime(500);
    const onGit = bridge.onGit.mock.calls[0][0];
    const onChange = vi.fn();
    const off = useApp.subscribe(onChange);
    for (let i = 0; i < 40; i++) {
      onGit('C:\\One', null);
      onGit('C:\\Two', null);
      onGit('C:\\Unknown', null);
    }
    vi.advanceTimersByTime(16);
    expect(onChange).toHaveBeenCalledOnce();
    expect(getState().git).toEqual({ 'c:\\one': null, 'c:\\two': null });
    onGit('C:\\One', null);
    vi.advanceTimersByTime(16);
    expect(onChange).toHaveBeenCalledOnce();
    off();
  });

  it('coalesces progress, preserves priority and clears it when panes disappear', () => {
    for (let value = 0; value <= 90; value++) patchRuntime('a', { progress: { state: 1, value } });
    const same = getState();
    patchRuntime('a', { progress: { state: 1, value: 90 } });
    expect(getState()).toBe(same);
    patchRuntime('b', { progress: { state: 2, value: 15 } });
    vi.advanceTimersByTime(16);
    expect(bridge.setProgress).toHaveBeenCalledTimes(2);
    expect(bridge.setProgress).toHaveBeenLastCalledWith({ mode: 'error', value: 0.15 });
    expect(vi.getTimerCount()).toBe(0);
    setState({ tabs: [getState().tabs[0]], runtime: { a: getState().runtime.a } });
    vi.advanceTimersByTime(16);
    expect(bridge.setProgress).toHaveBeenLastCalledWith({ mode: 'normal', value: 0.9 });
    patchRuntime('a', { progress: undefined });
    vi.advanceTimersByTime(16);
    expect(bridge.setProgress).toHaveBeenLastCalledWith({ mode: 'none', value: 0 });
  });

  it('persists the latest directory and layout but ignores shell title changes for saves', () => {
    patchRuntime('a', { title: 'Hello' });
    vi.advanceTimersByTime(500);
    expect(bridge.setTitle).toHaveBeenLastCalledWith('Hello');
    expect(bridge.saveWindow).toHaveBeenCalledTimes(1);
    patchRuntime('a', { cwd: 'D:\\Work' });
    vi.advanceTimersByTime(20);
    patchRuntime('a', { cwd: 'D:\\Other' });
    setState({ sidebarCollapsed: true, activeTabId: 'b' });
    vi.advanceTimersByTime(500);
    expect(bridge.saveWindow).toHaveBeenCalledTimes(2);
    expect(bridge.saveWindow.mock.calls[1][0]).toMatchObject({
      sidebarCollapsed: true, activeTabId: 'b', tabs: [{ panes: { a: { cwd: 'D:\\Other' } } }, { id: 'b' }],
    });
    expect(bridge.setTitle).toHaveBeenLastCalledWith('one');
  });

  it('publishes a stopped transfer and its successful restart without waiting for another layout change', () => {
    patchRuntime('b', { status: 'running', transferred: true });
    vi.advanceTimersByTime(16);
    expect(bridge.saveWindow).toHaveBeenCalledOnce();
    // A folder update in an earlier pane must not hide the stop.
    patchRuntime('a', { cwd: 'D:\\Work' });
    patchRuntime('b', { status: 'exited' });
    vi.advanceTimersByTime(16);
    expect(bridge.saveWindow.mock.calls[1][0].tabs[1].panes.b.requiresRestart).toBe(true);
    patchRuntime('b', { status: 'starting' });
    vi.advanceTimersByTime(16);
    patchRuntime('b', { status: 'running' });
    vi.advanceTimersByTime(500);
    expect(bridge.saveWindow).toHaveBeenCalledTimes(3);
    expect(bridge.saveWindow.mock.calls[2][0].tabs[1].panes.b.requiresRestart).toBeUndefined();
  });

  it('publishes a restart from a saved stop marker without a live transfer', () => {
    updateTab('a', (tab) => ({ ...tab, panes: { a: { ...tab.panes.a, requiresRestart: true } } }));
    vi.advanceTimersByTime(500);
    expect(bridge.saveWindow.mock.calls[1][0].tabs[0].panes.a.requiresRestart).toBe(true);
    patchRuntime('a', { status: 'running' });
    vi.advanceTimersByTime(16);
    expect(bridge.saveWindow.mock.calls[2][0].tabs[0].panes.a.requiresRestart).toBeUndefined();
  });

  it('shares case-insensitive watches, excludes SSH, evicts stale status and ignores late replies', () => {
    const onGit = bridge.onGit.mock.calls[0][0];
    onGit('C:\\ONE', null);
    vi.advanceTimersByTime(16);
    expect(getState().git).toEqual({ 'c:\\one': null });
    patchRuntime('a', { cwd: 'C:\\ONE' });
    patchRuntime('b', { shellKind: 'ssh' });
    vi.advanceTimersByTime(500);
    expect(bridge.gitWatch).toHaveBeenCalledTimes(1);
    expect(bridge.gitUnwatch).not.toHaveBeenCalled();
    patchRuntime('a', { cwd: 'C:\\Two' });
    vi.advanceTimersByTime(500);
    expect(bridge.gitUnwatch).toHaveBeenCalledExactlyOnceWith('C:\\One');
    expect(bridge.gitWatch).toHaveBeenLastCalledWith('C:\\Two');
    onGit('C:\\One', null);
    expect(getState().git).toEqual({});
    onGit('C:\\Two', null);
    setState({ settings: { ...getState().settings, gitStatus: false } });
    vi.advanceTimersByTime(500);
    expect(bridge.gitUnwatch).toHaveBeenLastCalledWith('C:\\Two');
    expect(getState().git).toEqual({});
  });
});

describe('renderer lookups and identity', () => {
  it('invalidates the pane owner and active tab together after a move', () => {
    const [first, second] = getState().tabs;
    expect(tabOfPane('a')).toBe(first);
    expect(getActiveTab()).toBe(first);
    const moved = { ...second, panes: { ...first.panes, ...second.panes }, focusedPaneId: 'a' };
    setState({ tabs: [moved], activeTabId: 'b' });
    expect(tabOfPane('a')).toBe(moved);
    expect(getActiveTab()).toBe(moved);
    setState({ tabs: [] });
    expect(tabOfPane('a')).toBeUndefined();
    expect(getActiveTab()).toBeUndefined();
  });

  it('resolves exact ids before case-insensitive names and re-indexes edited profiles', () => {
    const first = { id: 'one', name: 'Cmd', commandline: 'first' };
    const other = { id: 'cmd', name: 'Cmd', commandline: 'other' };
    setState({ settings: { ...getState().settings, profiles: [first, other], defaultProfile: 'one' } });
    expect(findProfile('cmd')).toBe(other);
    expect(findProfile('CMD')).toBe(first);
    expect(findProfile('missing')).toBe(first);
    setState({ settings: { ...getState().settings, profiles: [other] } });
    expect(findProfile('CMD')).toBe(other);
  });

  it('does not publish no-op tab/UI updates, but still clears pending activity', () => {
    const initial = getState();
    focusPane('a');
    activateTab('a');
    updateTab('a', (current) => current);
    updateTab('missing', () => tab('missing'));
    patchUi({ settingsOpen: false });
    expect(getState()).toBe(initial);
    patchRuntime('a', { activity: true, bell: true });
    activateTab('a');
    expect(getState().runtime.a).toMatchObject({ activity: false, bell: false });
    expect(getState().runtime.b).toBe(initial.runtime.b);
  });
});
