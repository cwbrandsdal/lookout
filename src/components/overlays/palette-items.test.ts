import { afterEach, describe, expect, it, vi } from 'vitest';

import { createRuntime, getState, setState, useApp, type TabRuntime } from '../../state/store';
import { chordFor, chordKeys, chordLabel } from './chords';
import { createPaletteRuntimeSelector } from './palette-items';

vi.mock('../../terminal/terminal-manager', () => ({ terminals: {} }));

afterEach(() => useApp.setState(useApp.getInitialState(), true));

describe('palette pane data', () => {
  const tabs: TabRuntime[] = [{
    id: 'tab', panes: { p: { id: 'p', profileId: 'pwsh' } }, layout: { type: 'pane', paneId: 'p' },
    focusedPaneId: 'p', zoomedPaneId: null, broadcast: false,
  }];

  it('reuses rows across progress and activity updates, including repeated store reads', () => {
    const select = createPaletteRuntimeSelector();
    const runtime = { p: createRuntime() };
    const initial = select({ tabs, runtime });
    for (let value = 0; value < 100; value++) {
      const next = { p: { ...runtime.p, progress: { state: 1, value }, bell: true, activity: true } };
      expect(select({ tabs, runtime: next })).toBe(initial);
      expect(select({ tabs, runtime: next })).toBe(initial);
    }
    const changed = { p: { ...runtime.p, title: 'Build finished' } };
    expect(select({ tabs, runtime: changed })).toBe(changed);
  });

  it('refreshes on every displayed or searchable field and pane removal', () => {
    const select = createPaletteRuntimeSelector();
    const p = createRuntime();
    for (const patch of [{ title: 'New' }, { kind: 'handoff' }, { cwd: 'D:\\work' }, { status: 'exited' }, { currentCommand: 'test' }] as const) {
      select({ tabs, runtime: { p } });
      const runtime = { p: { ...p, ...patch } };
      expect(select({ tabs, runtime })).toBe(runtime);
    }
    const removed = {};
    expect(select({ tabs, runtime: removed })).toBe(removed);
  });
});

describe('palette and menu chords', () => {
  it('shows only the first exact variant and distinguishes argument types', () => {
    setState({ settings: { ...getState().settings, keybindings: [
      { keys: 'F2', command: 'splitRight', args: { profile: 'ubuntu' } },
      { keys: 'F3', command: 'splitRight', args: { profile: 'ubuntu' } },
      { keys: 'F4', command: 'runSnippet', args: { id: 'test', extra: true } },
    ] } });
    expect(chordFor('splitRight')).toBe('alt+shift+plus');
    expect(chordKeys(chordFor('splitRight', {})!)).toEqual(['Alt', 'Shift', '+']);
    expect(chordFor('splitRight', { profile: 'ubuntu' })).toBe('f2');
    expect(chordFor('splitRight', { profile: 'other' })).toBeUndefined();
    expect(chordFor('runSnippet', { id: 'test' })).toBeUndefined();
    expect(chordFor('runSnippet', { extra: true, id: 'test' })).toBe('f4');
    expect(chordFor('switchToTab', { index: '0' })).toBeUndefined();
    expect(chordFor('switchToTab', { index: 0 })).toBe('ctrl+1');
  });

  it('reflects live keymap replacement and unbinding', () => {
    expect(chordLabel('copy')).toBe('Ctrl+C');
    setState({ settings: { ...getState().settings, keybindings: [{ keys: 'Ctrl+C', command: null }] } });
    expect(chordLabel('copy')).toBe('Ctrl+Shift+C');
    setState({ settings: { ...getState().settings, keybindings: [] } });
    expect(chordLabel('copy')).toBe('Ctrl+C');
  });
});
