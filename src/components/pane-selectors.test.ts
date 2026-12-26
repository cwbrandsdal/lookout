import { describe, expect, it } from 'vitest';

import { buildGrid, paneLeaf } from '../shared/layout';
import { createRuntime, getState, type TabRuntime } from '../state/store';
import { createPaneDisplaySelector, createTabListSelector, createTabRowSelector, createTabStatusSelector } from './pane-selectors';

function tab(id: string): TabRuntime {
  return {
    id,
    panes: { [id]: { id, profileId: 'test' } },
    focusedPaneId: id,
    layout: paneLeaf(id),
    zoomedPaneId: null,
    broadcast: false,
  };
}

describe('pane display', () => {
  it('ignores input and progress changes but refreshes every field used in the headers', () => {
    const select = createPaneDisplaySelector('a');
    const a = createRuntime();
    const state = { ...getState(), runtime: { a } };
    const initial = select(state);
    const busy = { ...a, inputSincePrompt: true, progress: { state: 1, value: 30 }, activity: true, bell: true };
    expect(select({ ...state, runtime: { a: busy } })).toBe(initial);
    for (const patch of [
      { kind: 'handoff' as const }, { title: 'new title' }, { commandRunning: true }, { currentCommand: 'echo hi' },
      { commandStartedAt: 123 }, { lastCommand: { endedAt: 124, exitCode: 0 } }, { cwd: 'C:\\project' },
    ]) {
      const before = select(state);
      expect(select({ ...state, runtime: { a: { ...a, ...patch } } })).not.toBe(before);
    }
    const before = select(state);
    expect(select({ ...state, settings: { ...state.settings, defaultProfile: 'other' } })).not.toBe(before);
    expect(select({ ...state, runtime: {} }).runtime).toBeUndefined();
  });

  it('follows the live directory and git updates, reverting to the launch folder on restart', () => {
    const select = createPaneDisplaySelector('a', 'C:\\Project');
    const git = { 'c:\\project': null };
    const state = { ...getState(), git };
    expect(select(state)).toMatchObject({ cwd: 'C:\\Project', git: null });
    const live = { ...state, runtime: { a: { ...createRuntime(), cwd: 'C:\\Other' } } };
    expect(select(live)).toMatchObject({ cwd: 'C:\\Other', git: undefined });
    const updated = { ...live, git: { ...git, 'c:\\other': null } };
    expect(select(updated).git).toBeNull();
    expect(select(state)).toMatchObject({ cwd: 'C:\\Project', git: null });
    const collapsed = createPaneDisplaySelector('a', undefined, false);
    expect(collapsed(live)).toBe(collapsed(updated));
  });
});

it('updates the list only when tab order, membership or workspace membership changes', () => {
  const select = createTabListSelector();
  const a = tab('a');
  const b = tab('b');
  const initial = select({ tabs: [a, b] });
  expect(select({ tabs: [{ ...a, title: 'new title', layout: paneLeaf('a') }, b] })).toBe(initial);
  expect(select({ tabs: [b, a] }).map((item) => item.id)).toEqual(['b', 'a']);
  expect(select({ tabs: [b, { ...a, workspaceId: 'ws' }] })[1].workspaceId).toBe('ws');
  expect(select({ tabs: [b] }).map((item) => item.id)).toEqual(['b']);
  expect(select({ tabs: [] })).toEqual([]);
});

it('tracks one tab through focus, membership, drag, reorder and removal', () => {
  const select = createTabRowSelector('b', 1, false);
  const a = tab('a');
  const b = tab('b');
  const state = { ...getState(), tabs: [a, b], runtime: { b: createRuntime(), c: { ...createRuntime(), title: 'later', bell: true } } };
  const initial = select(state);
  expect(initial).toMatchObject({ active: false, paneCount: 1, status: { bell: false } });
  expect(select({ ...state, tabs: [{ ...a, title: 'other' }, b] })).toBe(initial);
  expect(select({ ...state, activeTabId: 'b' })?.active).toBe(true);
  const paneDrag = { paneId: 'a', x: 1, y: 2, target: { kind: 'tab' as const, tabId: 'b' } };
  const dragging = { ...state, ui: { ...state.ui, paneDrag } };
  const over = select(dragging);
  expect(over?.paneTarget).toBe(true);
  expect(select({ ...state, ui: { ...state.ui, paneDrag: { ...paneDrag, x: 10 } } })).toBe(over);
  expect(select({ ...state, ui: { ...state.ui, renamingTabId: 'b' } })?.renaming).toBe(true);
  const split = { ...b, panes: { ...b.panes, ...tab('c').panes }, layout: buildGrid(['b', 'c'], 2) };
  expect(select({ ...state, tabs: [a, split] })).toMatchObject({ paneCount: 2, status: { bell: true } });
  expect(select({ ...state, tabs: [a, { ...split, focusedPaneId: 'c' }] })?.display.runtime?.title).toBe('later');
  expect(select({ ...state, tabs: [b, a] })).toBeUndefined();
  expect(select({ ...state, tabs: [a] })).toBeUndefined();
  expect(select(state)).toEqual(initial);
});

describe('tab row status', () => {
  it('keeps its snapshot for changes outside the tab or to unused runtime fields', () => {
    const select = createTabStatusSelector(['a', 'b']);
    const a = createRuntime();
    const b = createRuntime();
    const initial = select({ runtime: { a, b } });
    const other = { ...a, status: 'error' as const, bell: true, progress: { state: 2, value: 33 } };
    expect(select({ runtime: { a, b, other } })).toBe(initial);
    expect(select({ runtime: { a, b: { ...b, title: 'new title', commandRunning: true } } })).toBe(initial);
  });

  it('moves attention between panes without mutating previously rendered glyphs', () => {
    const select = createTabStatusSelector(['a', 'b']);
    const a = { ...createRuntime(), activity: true };
    const b = { ...createRuntime(), bell: true };
    const first = select({ runtime: { a } });
    const both = select({ runtime: { a, b } });
    const second = select({ runtime: { b } });
    expect(first.attention).toEqual(new Set(['a']));
    expect(both.attention).toEqual(new Set(['a', 'b']));
    expect(second.attention).toEqual(new Set(['b']));
    expect(first.bell).toBe(false);
    expect(second.bell).toBe(true);
    const error = select({ runtime: { b: { ...b, status: 'error' } } });
    expect(error.failed).toBe(true);
    expect(error.attention).toBe(second.attention);
    expect(select({ runtime: {} })).toMatchObject({ attention: new Set(), failed: false, bell: false });
  });

  it('shows the first progress indicator unless a later pane reports an error', () => {
    const select = createTabStatusSelector(['a', 'b', 'c']);
    const a = { ...createRuntime(), progress: { state: 1, value: 40 } };
    const b = { ...createRuntime(), progress: { state: 3, value: 0 } };
    const c = { ...createRuntime(), progress: { state: 2, value: 60 } };
    const first = select({ runtime: { a, b } });
    expect(first.progress).toEqual(a.progress);
    expect(select({ runtime: { a: { ...a, progress: { ...a.progress } }, b } })).toBe(first);
    expect(select({ runtime: { a, b, c } }).progress).toEqual(c.progress);
    expect(select({ runtime: { b } }).progress).toEqual(b.progress);
    expect(select({ runtime: {} }).progress).toBeUndefined();
  });
});
