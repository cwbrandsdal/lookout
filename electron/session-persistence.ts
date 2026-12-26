import type { RunningTransfer } from '../src/shared/host-protocol';
import type { WindowSpec } from '../src/shared/session';
import type { LookoutSettings } from '../src/shared/settings';
import type { PtyHostClient } from './pty-host-client';
import type { StateStore } from './state-store';

type Store = Pick<StateStore, 'get' | 'setWindow' | 'removeWindow' | 'pushClosedTab' | 'flush' | 'saveBuffers'>;
type Host = Pick<PtyHostClient, 'serialize' | 'disconnectWindow' | 'killAll' | 'retireTransfers'>;

// A renderer can disappear before delivering an exit, or a shell can exit
// after its final layout reply. Never infer that a transferred command is
// still running from that reply alone. An unavailable host is unconfirmed.
function protectTransfers(spec: WindowSpec, moved: readonly string[], sessions: RunningTransfer[]): WindowSpec {
  const unconfirmed = new Set(moved);
  for (const session of sessions) {
    if (session.ownerWindowId === spec.id) unconfirmed.delete(session.paneId);
  }
  if (!unconfirmed.size) return spec;
  const tabs = spec.tabs.map((tab) => {
    let panes = tab.panes;
    for (const id of Object.keys(panes)) {
      if (!unconfirmed.has(id) || panes[id].requiresRestart) continue;
      if (panes === tab.panes) panes = { ...panes };
      panes[id] = { ...panes[id], requiresRestart: true };
    }
    return panes === tab.panes ? tab : { ...tab, panes };
  });
  return { ...spec, tabs };
}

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
  saved: Promise<void>;
  policyReady?: Promise<void>;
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

  /** A tray reopen must see the final restore decision, including any moved panes. */
  pendingPolicy(): Promise<void[]> | undefined {
    const pending = [...this.closing.values()].flatMap((entry) => entry.policyReady ?? []);
    return pending.length ? Promise.all(pending) : undefined;
  }

  close(spec: WindowSpec, last: boolean, policyReady?: Promise<void>, moved?: readonly string[]): Promise<void> {
    const previous = this.closing.get(spec.id);
    if (previous?.spec === spec) return previous.saved;

    // Register immediately. A tray reopen can reuse this id even before a
    // pending settings write determines whether to keep the last window.
    policyReady ??= previous?.policyReady;
    let confirmed = spec;
    let captured: Promise<Snapshot> | undefined;
    if (last && moved?.length && !previous) {
      policyReady = Promise.resolve(policyReady).then(async () => {
        if (!spec.tabs.length || !this.settings().window.restoreSession) return;
        captured = this.capture([spec]);
        await captured;
        const live = await this.host.retireTransfers([spec.id], moved);
        confirmed = protectTransfers(spec, moved, live);
      });
    }
    const begin = () => this.saveClose(confirmed, last, !!previous, captured);
    const saved = (policyReady ? policyReady.then(begin) : begin()).finally(() => {
      if (this.closing.get(spec.id)?.saved === saved) this.closing.delete(spec.id);
    });
    this.closing.set(spec.id, { spec, saved, policyReady });
    return saved;
  }

  private saveClose(spec: WindowSpec, last: boolean, previous: boolean, snapshot?: Promise<Snapshot>): Promise<void> {
    const retain = last && spec.tabs.length > 0 && this.settings().window.restoreSession;
    if (retain) {
      this.state.setWindow(spec);
    } else {
      for (const tab of spec.tabs) this.state.pushClosedTab(tab);
      this.state.removeWindow(spec.id);
    }

    // A reopened window cannot connect until bootstrap has awaited pendingClose.
    // If it closes first, prune after the already queued capture without
    // touching the old host twice. Discarded windows can still own old files.
    const captured = previous ? Promise.resolve([]) : (snapshot ?? this.capture(retain ? [spec] : []))
      .finally(() => this.host.disconnectWindow(spec.id, true));
    return this.save(captured);
  }

  async shutdown(open: WindowSpec[], moved: readonly string[] = []): Promise<void> {
    // All closes must have posted their captures before kill-all.
    const pending = this.pendingPolicy();
    if (pending) await pending;
    const { restoreSession } = this.settings().window;
    const retained = open.filter((spec) => spec.kind === 'quake' || restoreSession);
    const active = retained.filter((spec) => !this.closing.has(spec.id));
    const captured = this.capture(active);
    // A live list taken before capture could authorize replay of a command
    // that actually finished while a mirror was draining. Retire only after
    // the capture, even when the user has disabled scrollback restoration.
    let live: RunningTransfer[] = [];
    if (moved.length && active.length) {
      await captured;
      live = await this.host.retireTransfers(active.map((spec) => spec.id), moved);
    }
    for (const spec of retained) this.state.setWindow(moved.length ? protectTransfers(spec, moved, live) : spec);
    if (!restoreSession) {
      for (const spec of this.state.get().windows) {
        if (spec.kind === 'normal') this.state.removeWindow(spec.id);
      }
    }

    // capture() posts on the same FIFO as kill-all. The host replies to
    // accepted captures (including tray closes) before starting shutdown
    // cleanup, which can still run alongside the writes to disk.
    const saved = this.save(captured);
    await Promise.all([saved, this.host.killAll()]);
  }

  private save(captured: Promise<Snapshot>): Promise<void> {
    // Flush immediately, in parallel with host serialization. Queue buffer
    // commits in request order even if a later snapshot completes first.
    const keep = this.settings().window.restoreBuffers ? paneIds(this.state.get().windows) : [];
    this.saving = Promise.all([this.saving, this.state.flush(), captured])
      .then(async ([, committed, entries]) => {
        if (!committed) {
          console.warn('[lookout] layout save failed, retaining previous terminal buffers');
          return;
        }
        if (entries) await this.state.saveBuffers(entries, keep);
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
      if (ownerWindowId && paneId && typeof data === 'string' && owners.get(ownerWindowId)?.has(paneId)) {
        entries.push({ paneId, data });
      }
    }
    return entries;
  }
}
