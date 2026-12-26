import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ManagedWindow } from './window-manager';
import { WindowSnapshots } from './window-snapshots';

function windowWithTab(id: string): ManagedWindow {
  return {
    win: { isDestroyed: () => false, webContents: { isCrashed: () => false } },
    rendererReady: true,
    spec: { id, kind: 'normal', activeTabId: id, tabs: [{ id }] },
  } as unknown as ManagedWindow;
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe('final window snapshots', () => {
  it('freezes a source and its transfers at the same reply even when a peer is still saving', async () => {
    const persist = vi.fn();
    const snapshots = new WindowSnapshots(persist);
    const a = windowWithTab('a');
    const b = windowWithTab('b');
    expect(snapshots.save(a, a.spec)).toBe(true);
    expect(persist).toHaveBeenCalledOnce();
    const done = snapshots.collect([a, b], vi.fn(), performance.now() + 750);
    expect(snapshots.save(a, a.spec, true)).toBe(true);
    // A submitted shell creation completes too late to move this tab.
    const empty = { ...a.spec, tabs: [], activeTabId: null };
    expect(snapshots.save(a, empty)).toBe(false);
    expect(a.spec.tabs).toHaveLength(1);
    expect(snapshots.save(b, empty)).toBe(true);
    expect(b.spec.id).toBe('b');
    snapshots.finish(b);
    await done;
    expect(persist).toHaveBeenCalledOnce();
    expect(snapshots.save(a, empty)).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('allows settings retries within the shared budget and stops waiting for silent renderers early', async () => {
    const snapshots = new WindowSnapshots(vi.fn());
    const editing = windowWithTab('editing');
    const silent = windowWithTab('silent');
    const done = snapshots.collect([editing, silent], vi.fn(), performance.now() + 750);
    expect(snapshots.save(editing, editing.spec, 'draining-settings')).toBe(true);
    vi.advanceTimersByTime(250);
    expect(snapshots.waiting(silent)).toBe(false);
    expect(snapshots.waiting(editing)).toBe(true);
    vi.advanceTimersByTime(500);
    await done;
    expect(snapshots.save(editing, editing.spec, true)).toBe(false);
  });

  it('keeps the pending layout if a renderer disappears during the request', async () => {
    const snapshots = new WindowSnapshots(vi.fn());
    const source = windowWithTab('a');
    await snapshots.collect([source], () => { throw new Error('gone'); }, performance.now() + 750);
    expect(snapshots.waiting(source)).toBe(false);
    expect(source.spec.tabs).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});
