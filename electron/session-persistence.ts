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

type Snapshot = { paneId: string; data: string }[] | null;

interface ClosingWindow {
  spec: WindowSpec;
  captured: Promise<Snapshot>;
  saved: Promise<void>;
}

/** The last normal window can close before quit, stay in the tray, or be reopened during the save. */
export class SessionPersistence {
  private readonly closing = new Map<string, ClosingWindow>();
  private saving = Promise.resolve();
  private readonly state: Store;
  private readonly host: Host;
  private readonly settings: () => LookoutSettings;

  constructor(state: Store, host: Host, settings: () => LookoutSettings) {
    this.state = state;
    this.host = host;
    this.settings = settings;
  }

  pendingClose(windowId: string): Promise<void> | undefined {
    return this.closing.get(windowId)?.saved;
  }

  close(spec: WindowSpec, last: boolean): Promise<void> {
    const previous = this.closing.get(spec.id);
    if (previous?.spec === spec) return previous.saved;

    const retain = last && spec.tabs.length > 0 && this.settings().window.restoreSession;
    if (retain) {
      this.state.setWindow(spec);
    } else {
      for (const tab of spec.tabs) this.state.pushClosedTab(tab);
      this.state.removeWindow(spec.id);
    }

    // A reopened window cannot connect until bootstrap has awaited pendingClose.
    // If it closes first, update its layout without touching the old host twice.
    const captured = previous?.captured ?? this.capture(retain ? [spec] : [])
      .finally(() => this.host.disconnectWindow(spec.id, true));
    const saved = this.save(captured, retain && !previous).finally(() => {
      if (this.closing.get(spec.id)?.saved === saved) this.closing.delete(spec.id);
    });
    this.closing.set(spec.id, { spec, captured, saved });
    return saved;
  }

  async shutdown(open: WindowSpec[]): Promise<void> {
    const { restoreSession } = this.settings().window;
    const retained = open.filter((spec) => spec.kind === 'quake' || restoreSession);
    for (const spec of retained) this.state.setWindow(spec);
    if (!restoreSession) {
      for (const spec of this.state.get().windows) {
        if (spec.kind === 'normal') this.state.removeWindow(spec.id);
      }
    }

    const pending = [...this.closing.values()].map((close) => close.captured);
    const captured = this.capture(retained.filter((spec) => !this.closing.has(spec.id)));
    const saved = this.save(captured);
    // Once all snapshots are in memory, tree cleanup and disk I/O can
    // share the remaining quit budget. Never let a slow disk strand shells.
    const cleanup = Promise.allSettled([...pending, captured]).then(() => this.host.killAll());
    await Promise.all([saved, cleanup]);
  }

  private save(captured: Promise<Snapshot>, writeBuffers = true): Promise<void> {
    // Flush immediately, in parallel with host serialization. Queue buffer
    // commits in request order even if a later snapshot completes first.
    const keep = writeBuffers && this.settings().window.restoreBuffers ? paneIds(this.state.get().windows) : [];
    this.saving = Promise.all([this.saving, this.state.flush(), captured])
      .then(async ([, committed, entries]) => {
        if (!committed) {
          console.warn('[lookout] layout save failed, retaining previous terminal buffers');
          return;
        }
        if (writeBuffers && entries) await this.state.saveBuffers(entries, keep);
      })
      .catch((error: unknown) => console.warn('[lookout] session save failed', error));
    return this.saving;
  }

  private async capture(windows: WindowSpec[]): Promise<Snapshot> {
    const settings = this.settings();
    if (!windows.length || !settings.window.restoreBuffers) return [];
    const owners = new Map(windows.map((spec) => [spec.id, paneIds([spec])]));
    const wanted = [...owners.values()].flatMap((ids) => [...ids]);
    if (!wanted.length) return [];
    const buffers = await this.host.serialize(Math.min(settings.terminal.scrollback, 5000), [...owners.keys()], wanted)
      .catch((error: unknown) => {
        console.warn('[lookout] terminal snapshot failed', error);
        return null;
      });
    if (!buffers) return null; // A host timeout is not an empty snapshot.

    const entries = [];
    for (const { ownerWindowId, paneId, data } of buffers) {
      if (ownerWindowId && paneId && data && owners.get(ownerWindowId)?.has(paneId)) {
        entries.push({ paneId, data });
      }
    }
    return entries;
  }
}
