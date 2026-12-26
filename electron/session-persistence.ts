import type { WindowSpec } from '../src/shared/session';
import type { LookoutSettings } from '../src/shared/settings';
import type { PtyHostClient } from './pty-host-client';
import type { StateStore } from './state-store';

type Store = Pick<StateStore, 'get' | 'setWindow' | 'removeWindow' | 'pushClosedTab' | 'flush' | 'saveBuffers'>;
type Host = Pick<PtyHostClient, 'serialize' | 'disconnectWindow' | 'killAll'>;

function paneIds(windows: readonly WindowSpec[]): Set<string> {
  const ids = new Set<string>();
  for (const spec of windows) {
    for (const tab of spec.tabs) {
      for (const id of Object.keys(tab.panes)) ids.add(id);
    }
  }
  return ids;
}

/** The last normal window can close before quit, stay in the tray, or be reopened during the save. */
export class SessionPersistence {
  private readonly closing = new Map<string, Promise<void>>();
  private readonly state: Store;
  private readonly host: Host;
  private readonly settings: () => LookoutSettings;

  constructor(state: Store, host: Host, settings: () => LookoutSettings) {
    this.state = state;
    this.host = host;
    this.settings = settings;
  }

  pendingClose(windowId: string): Promise<void> | undefined {
    return this.closing.get(windowId);
  }

  close(spec: WindowSpec, last: boolean): Promise<void> {
    const pending = this.closing.get(spec.id);
    if (pending) return pending;

    const retain = last && this.settings().window.restoreSession;
    if (retain) {
      this.state.setWindow(spec);
    } else {
      for (const tab of spec.tabs) this.state.pushClosedTab(tab);
      this.state.removeWindow(spec.id);
    }

    const work = this.save(retain ? [spec] : [])
      .finally(() => {
        this.closing.delete(spec.id);
        this.host.disconnectWindow(spec.id, true);
      });
    this.closing.set(spec.id, work);
    return work;
  }

  async shutdown(open: WindowSpec[]): Promise<void> {
    try {
      for (const spec of open) this.state.setWindow(spec);
      // Do not snapshot the already closed windows again. Their sessions
      // may be gone by now, but their last successful saves are still valid.
      await Promise.all([...this.closing.values(), this.save(open)]);
    } finally {
      await this.host.killAll();
    }
  }

  private async save(windows: WindowSpec[]): Promise<void> {
    const results = await Promise.allSettled([this.state.flush(), this.saveBuffers(windows)]);
    for (const result of results) {
      if (result.status === 'rejected') console.warn('[lookout] session save failed', result.reason);
    }
  }

  private async saveBuffers(windows: WindowSpec[]): Promise<void> {
    const settings = this.settings();
    if (!windows.length || !settings.window.restoreBuffers) return;
    const owners = new Set(windows.map((spec) => spec.id));
    const wanted = paneIds(windows);
    const buffers = await this.host.serialize(Math.min(settings.terminal.scrollback, 5000), [...owners], [...wanted]);
    if (!buffers) return; // A host timeout is not an empty snapshot.

    const entries = [];
    for (const { ownerWindowId, paneId, data } of buffers) {
      if (ownerWindowId && owners.has(ownerWindowId) && paneId && wanted.has(paneId) && data) {
        entries.push({ paneId, data });
      }
    }
    // Retain saved scrollback for other windows and for panes that are
    // still restoring or failed to serialize, pruning only abandoned ids.
    await this.state.saveBuffers(entries, paneIds(this.state.get().windows));
  }
}
