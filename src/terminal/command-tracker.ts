// Keep xterm markers for every distinct command boundary. Wrapped lines move
// independently during reflow, so storing offsets from a single marker would
// corrupt history when the user resizes the pane.

import type { IDecoration, IDisposable, IMarker, Terminal } from '@xterm/xterm';

export interface CommandRecord {
  prompt: IMarker;
  output?: IMarker;
  end?: IMarker;
  command?: string;
  exitCode?: number;
  startedAt?: number;
  endedAt?: number;
  decoration?: IDecoration;
}

export interface StickyCommand {
  command: string;
  exitCode?: number;
  running: boolean;
  promptLine: number;
}

const MAX_COMMAND_RECORDS = 2000;
const COMPACT_HEAD_THRESHOLD = 256;

export interface CommandTrackableTerminal {
  readonly buffer: {
    readonly active: { readonly type: 'normal' | 'alternate'; readonly baseY: number; readonly cursorY: number };
  };
  readonly markers?: ReadonlyArray<IMarker>;
  registerMarker(cursorYOffset?: number): IMarker | undefined;
  registerDecoration?: Terminal['registerDecoration'];
}

interface MarkerSlot {
  refs: number;
  /** Prompts on this line that must leave the history when xterm trims it. */
  owners: CommandRecord[] | null;
}

export class CommandTracker {
  private readonly term: CommandTrackableTerminal;
  private readonly formatDuration: (ms: number) => string;
  private readonly maxCommands: number;
  private entries: Array<CommandRecord | undefined> = [];
  private head = 0;
  private currentRecord: CommandRecord | null = null;
  private sorted = true;
  private readonly pendingDecorations = new Set<CommandRecord>();
  private readonly slots = new Map<IMarker, MarkerSlot>();
  private readonly deferredDisposals: IMarker[] = [];
  private normalMarkersRef: ReadonlyArray<IMarker> | null = null;

  constructor(term: CommandTrackableTerminal, formatDuration: (ms: number) => string, maxCommands = MAX_COMMAND_RECORDS) {
    this.term = term;
    this.formatDuration = formatDuration;
    this.maxCommands = Math.max(0, Math.floor(maxCommands));
  }

  get current(): CommandRecord | null { this.maintain(); return this.currentRecord; }
  get count(): number { this.maintain(); return this.entries.length - this.head; }
  get nativeMarkerCount(): number { this.maintain(); return this.slots.size; }

  beginPrompt(): CommandRecord | null {
    const absLine = this.normalCursorLine();
    if (absLine < 0) return null;
    const cur = this.currentRecord;
    if (cur && !cur.output && !cur.end && !cur.command && !cur.prompt.isDisposed && cur.prompt.line === absLine) return cur;
    const prompt = this.acquireMarker(absLine);
    if (!prompt) return null;
    // Release a detached prior current record after acquiring prompt so same-line end===prompt stays shared.
    if (cur?.prompt.isDisposed) {
      this.releaseMarker(cur.output);
      this.releaseMarker(cur.end);
    }
    const record: CommandRecord = { prompt };
    const slot = this.slots.get(prompt)!;
    (slot.owners ??= []).push(record);
    const tail = this.entries.length > this.head ? this.entries[this.entries.length - 1] : undefined;
    if (tail && prompt.line >= 0 && tail.prompt.line >= 0 && prompt.line < tail.prompt.line) this.sorted = false;
    this.currentRecord = record;
    this.entries.push(record);
    while (this.entries.length - this.head > this.maxCommands) this.evictHead();
    return record;
  }

  setCommand(command: string): void {
    this.maintain();
    if (this.term.buffer.active.type !== 'normal' || !this.currentRecord) return;
    this.currentRecord.command = command;
  }

  beginOutput(now: number): CommandRecord | null {
    const absLine = this.normalCursorLine();
    const record = this.currentRecord;
    if (absLine < 0 || !record) return null;
    const output = this.acquireMarker(absLine);
    if (!output) return null;
    const prev = record.output;
    record.output = output;
    record.startedAt = now;
    this.releaseMarker(prev);
    return record;
  }

  endCurrent(now: number, exitCode?: number): CommandRecord | null {
    const absLine = this.normalCursorLine();
    const record = this.currentRecord;
    if (absLine < 0 || !record || record.end) return null;
    const end = this.acquireMarker(absLine);
    if (!end) return null;
    record.end = end;
    if (exitCode !== undefined && Number.isFinite(exitCode)) record.exitCode = exitCode;
    record.endedAt = now;
    return record;
  }

  decorateCommand(record: CommandRecord, isAttached: boolean): void {
    this.maintain();
    if (!this.isTracked(record)) return;
    if (!isAttached) {
      this.pendingDecorations.add(record);
      return;
    }
    this.pendingDecorations.delete(record);
    this.attachDecoration(record);
  }

  materializeDecorations(): void {
    this.maintain();
    if (this.pendingDecorations.size === 0) return;
    for (const record of this.pendingDecorations) {
      if (this.isTracked(record)) this.attachDecoration(record);
    }
    this.pendingDecorations.clear();
  }

  findSticky(viewportTop: number): StickyCommand | null {
    this.maintain();
    const idx = this.findBoundary(viewportTop, -1);
    const record = idx >= 0 ? this.entries[idx] : undefined;
    if (!record?.command) return null;
    const endLine = record.end ? record.end.line : Number.POSITIVE_INFINITY;
    return endLine > viewportTop
      ? { command: record.command, exitCode: record.exitCode, running: !record.end, promptLine: record.prompt.line }
      : null;
  }

  findJumpTarget(viewportTop: number, direction: -1 | 1): { hasCommands: boolean; targetLine?: number } {
    this.maintain();
    const len = this.entries.length;
    if (len <= this.head) return { hasCommands: false };
    const idx = this.findBoundary(viewportTop, direction);
    if (idx >= 0) return { hasCommands: true, targetLine: this.entries[idx]!.prompt.line };
    return { hasCommands: true };
  }

  lastCompleted(): CommandRecord | undefined {
    this.maintain();
    for (let i = this.entries.length - 1; i >= this.head; i -= 1) {
      const record = this.entries[i]!;
      if (record.output && record.end && record.output.line >= 0 && record.end.line >= 0) return record;
    }
    return undefined;
  }

  clear(): void {
    const markers = Array.from(this.slots.keys());
    this.slots.clear();
    // Dispose decorations FIRST while prompt markers still hold valid SortedList keys.
    for (let i = this.head; i < this.entries.length; i += 1) {
      const record = this.entries[i];
      if (!record) continue;
      disposeQuietly(record.decoration);
      record.decoration = undefined;
    }
    this.pendingDecorations.clear();
    this.entries = [];
    this.head = 0;
    this.currentRecord = null;
    this.normalMarkersRef = null;
    this.sorted = true;
    for (const m of markers) if (!m.isDisposed) m.dispose();
    this.flushDisposals();
  }

  private normalCursorLine(): number {
    this.maintain();
    const active = this.term.buffer.active;
    return active.type === 'normal' ? active.baseY + active.cursorY : -1;
  }

  private flushDisposals(): void {
    while (this.deferredDisposals.length) {
      const marker = this.deferredDisposals.pop()!;
      if (!marker.isDisposed) marker.dispose();
    }
  }

  // A terminal reset (including in-band ESC c) replaces the normal buffer
  // and its marker array without disposing the markers on the old buffer.
  maintain(): void {
    this.flushDisposals();
    if (this.normalMarkersRef && this.term.buffer.active.type === 'normal' && this.term.markers !== this.normalMarkersRef) {
      this.clear();
    }
  }

  private isTracked(record: CommandRecord): boolean {
    if (record.prompt.isDisposed || record.prompt.line < 0) return false;
    return Boolean(this.slots.get(record.prompt)?.owners?.includes(record));
  }

  private reuseAt(marker: IMarker | undefined, absLine: number): IMarker | null {
    const slot = marker && !marker.isDisposed && marker.line === absLine ? this.slots.get(marker) : undefined;
    if (!marker || !slot) return null;
    slot.refs += 1;
    return marker;
  }

  private acquireMarker(absLine: number): IMarker | null {
    const cur = this.currentRecord;
    const reused = this.reuseAt(cur?.end, absLine) ?? this.reuseAt(cur?.output, absLine) ?? this.reuseAt(cur?.prompt, absLine);
    if (reused) return reused;
    const marker = this.term.registerMarker(0);
    if (!marker || marker.isDisposed) return null;
    this.normalMarkersRef ??= this.term.markers ?? null;
    this.slots.set(marker, { refs: 1, owners: null });
    marker.onDispose(() => this.onMarkerDisposed(marker));
    return marker;
  }

  private releaseMarker(marker: IMarker | undefined, defer = false): void {
    const slot = marker ? this.slots.get(marker) : undefined;
    if (!marker || !slot) return;
    if (--slot.refs > 0) return;
    this.slots.delete(marker);
    if (marker.isDisposed) return;
    // xterm ignores nested marker removal during a line clear. Release those
    // extra markers after the parser returns instead of leaking them.
    if (defer) this.deferredDisposals.push(marker);
    else marker.dispose();
  }

  private onMarkerDisposed(marker: IMarker): void {
    const slot = this.slots.get(marker);
    if (!slot) return;
    this.slots.delete(marker);
    if (!slot.owners) return;
    for (const record of slot.owners) {
      if (this.entries[this.head] === record) {
        this.entries[this.head++] = undefined;
      } else {
        // A cursor-addressed erase may remove a prompt from the middle.
        const index = this.entries.lastIndexOf(record);
        if (index < this.head) continue;
        this.entries.splice(index, 1);
      }
      // Keep currentRecord alive so a long command whose prompt scrolled off still receives D.
      this.dropRecord(record, record !== this.currentRecord, true);
    }
    this.afterRemoval();
  }

  private evictHead(): void {
    const record = this.entries[this.head];
    if (!record) return;
    this.entries[this.head] = undefined;
    this.head += 1;
    if (this.currentRecord === record) this.currentRecord = null;
    // Dispose decoration FIRST while prompt.line still holds its valid SortedList key.
    this.dropRecord(record, true, false);
    const owners = this.slots.get(record.prompt)?.owners;
    if (owners) {
      const index = owners.indexOf(record);
      if (index >= 0) owners.splice(index, 1);
    }
    this.releaseMarker(record.prompt);
    this.afterRemoval();
  }

  private dropRecord(record: CommandRecord, releaseExtras: boolean, defer: boolean): void {
    this.pendingDecorations.delete(record);
    disposeQuietly(record.decoration);
    record.decoration = undefined;
    if (releaseExtras) {
      this.releaseMarker(record.output, defer);
      this.releaseMarker(record.end, defer);
    }
  }

  private afterRemoval(): void {
    if (this.entries.length - this.head <= 1) this.sorted = true;
    if (this.head === this.entries.length) {
      this.entries.length = 0;
      this.head = 0;
    } else if (this.head >= COMPACT_HEAD_THRESHOLD && this.head * 2 >= this.entries.length) {
      this.entries.splice(0, this.head);
      this.head = 0;
    }
  }

  private attachDecoration(record: CommandRecord): void {
    const registerDecoration = this.term.registerDecoration;
    if (typeof registerDecoration !== 'function') return;
    const failed = record.exitCode !== undefined && record.exitCode !== 0;
    const color = failed ? '#f26d78' : record.exitCode === undefined ? '#6b7586' : '#5fbf7a';
    const markClass = failed ? 'cmd-mark--error' : record.exitCode === undefined ? 'cmd-mark--unknown' : 'cmd-mark--ok';
    try {
      disposeQuietly(record.decoration);
      const decoration = registerDecoration.call(this.term, {
        marker: record.prompt, x: 0, width: 1, layer: 'top', overviewRulerOptions: { color, position: 'left' },
      });
      record.decoration = decoration;
      if (!decoration) return;
      let styledElement: HTMLElement | undefined;
      let cachedTitle: string | undefined;
      decoration.onRender((element) => {
        if (element === styledElement) return;
        styledElement = element;
        element.classList.add('cmd-mark', markClass);
        cachedTitle ??= `${record.command ?? 'Command'}${record.exitCode !== undefined ? ` — exit ${record.exitCode}` : ''}${
          record.startedAt && record.endedAt ? ` · ${this.formatDuration(record.endedAt - record.startedAt)}` : ''
        }`;
        element.title = cachedTitle;
      });
    } catch { /* Decorations are cosmetic. */ }
  }

  private findBoundary(viewportTop: number, direction: -1 | 1): number {
    const len = this.entries.length;
    if (!this.sorted) {
      for (let i = direction < 0 ? len - 1 : this.head; i >= this.head && i < len; i += direction) {
        const line = this.entries[i]!.prompt.line;
        if (line >= 0 && (direction < 0 ? line < viewportTop : line > viewportTop)) return i;
      }
      return -1;
    }
    // Find the first prompt >= top (previous) or > top (next). Duplicate
    // prompt lines are valid, so moving backwards must skip the whole run.
    let lo = this.head;
    let hi = len;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      const line = this.entries[mid]!.prompt.line;
      if (line < viewportTop || (direction > 0 && line === viewportTop)) lo = mid + 1;
      else hi = mid;
    }
    const index = direction < 0 ? lo - 1 : lo;
    return index >= this.head && index < len ? index : -1;
  }
}

function disposeQuietly(d: IDisposable | undefined): void {
  try { d?.dispose(); } catch { /* ignore */ }
}
