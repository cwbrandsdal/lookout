import type { LookoutBridge } from '../src/shared/ipc';
import type { WindowSpec } from '../src/shared/session';
import type { ManagedWindow } from './window-manager';

type SavePhase = Parameters<LookoutBridge['saveWindow']>[1];

/** A quit takes one final layout per renderer. Late saves and moves from a
 * finished window cannot change it while other windows are still draining. */
export class WindowSnapshots {
  private closing = false;
  private readonly pending = new Map<ManagedWindow, { resolve: () => void; draining: boolean }>();
  private readonly persist: (spec: WindowSpec) => void;

  constructor(persist: (spec: WindowSpec) => void) {
    this.persist = persist;
  }

  waiting(managed: ManagedWindow): boolean {
    return this.pending.has(managed);
  }

  finish(managed: ManagedWindow): void {
    const reply = this.pending.get(managed);
    this.pending.delete(managed);
    reply?.resolve();
  }

  /** A move is accepted only when its source snapshot is accepted. */
  save(managed: ManagedWindow, spec: WindowSpec, phase?: SavePhase): boolean {
    const reply = this.pending.get(managed);
    if ((this.closing && !reply) || !spec || typeof spec !== 'object') return false;
    managed.spec = {
      ...managed.spec,
      tabs: Array.isArray(spec.tabs) ? spec.tabs : managed.spec.tabs,
      activeTabId: spec.activeTabId ?? null,
      sidebarCollapsed: spec.sidebarCollapsed,
      sidebarWidth: spec.sidebarWidth,
    };
    if (!this.closing) this.persist(managed.spec);
    else if (phase === true) this.finish(managed);
    else if (phase === 'draining-settings' && reply) reply.draining = true;
    return true;
  }

  async collect(open: ManagedWindow[], request: (managed: ManagedWindow) => void, deadline: number): Promise<void> {
    this.closing = true;
    const replies: Promise<void>[] = [];
    for (const managed of open) {
      // A resuming renderer drains the request after its queued actions.
      if ((!managed.rendererReady && !managed.resuming) || managed.win.isDestroyed() || managed.win.webContents.isCrashed()) continue;
      replies.push(new Promise<void>((resolve) => {
        this.pending.set(managed, { resolve, draining: false });
        try {
          request(managed);
        } catch {
          this.finish(managed);
        }
      }));
    }
    if (!replies.length) return;
    // Only a renderer that reported pending edits gets the longer deadline.
    const silent = setTimeout(() => {
      for (const [managed, reply] of this.pending) if (!reply.draining) this.finish(managed);
    }, 250);
    const limit = setTimeout(() => {
      for (const managed of this.pending.keys()) this.finish(managed);
    }, Math.max(0, deadline - performance.now()));
    await Promise.all(replies);
    clearTimeout(silent);
    clearTimeout(limit);
  }
}
