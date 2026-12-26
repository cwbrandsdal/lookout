// One shell (or handed-off console) owned by the pty host: the pty, a headless
// xterm mirror for exact snapshots, output batching, ack-based flow control
// and ownership by a window port.

import * as headlessModule from '@xterm/headless';
import * as serializeModule from '@xterm/addon-serialize';
import type { ISerializeOptions } from '@xterm/addon-serialize';
import type { IMarker, Terminal as HeadlessTerminalType } from '@xterm/headless';
import { FLOW_HIGH_WATERMARK, FLOW_LOW_WATERMARK } from '../../src/shared/host-protocol';
import type { HostToRenderer, SessionInfo } from '../../src/shared/host-protocol';
import type { PtyLike } from '../../src/shared/pty';
import { historyPadding } from '../../src/shared/restored-history';
import type { ShellKind, UnicodeVersion } from '../../src/shared/settings';
import { selectUnicode, xtermModule } from '../../src/shared/xterm-unicode';
import { compactSerializeTerminal } from './compact-serialize';
import { MirrorQueue, type OutputBatch } from './mirror-queue';

export type LogLevel = 'info' | 'warn' | 'error';
export type Logger = (level: LogLevel, message: string) => void;

/** Where a session's output goes: the owning window's MessagePort. */
export interface OutputPort {
  post(message: HostToRenderer): void;
}

/** Flush batched output after this long... */
export const OUTPUT_FLUSH_MS = 4;
/** ...or once this many characters are pending. */
export const OUTPUT_FLUSH_CHARS = 64 * 1024;
const INTERACTIVE_MS = 45;
// node-pty can discard unread output one second after an inbox ConPTY exit.
// Keep its prior pause policy. Only the bundled backend can pause earlier here.
const MIRROR_LIMITS = { high: 2_000_000, low: 200_000 };
const BUNDLED_MIRROR_LIMITS = { high: 640 * 1024, low: 512 * 1024 };
// ConPTY can drop input on very large single writes (big pastes): pace them.
const INPUT_CHUNK_CHARS = 4096;
// If a killed pty never reports exit, report it ourselves.
const KILL_EXIT_GRACE_MS = 5_000;
const MAX_DIMENSION = 32767;
// Only inspect replies produced by headless xterm, never user input.
const DEVICE_REPLY = /^\x1b\[(?:[?>][\d;]+c|0n|\??\d+;\d+R)$/;
const SIXEL_DA1 = '\x1b[?62;4;9;22c'; // Match @xterm/addon-image with SIXEL enabled.

/** The `@xterm/headless` Terminal constructor (CJS/ESM safe). */
export const HeadlessTerminal = xtermModule(headlessModule, 'Terminal').Terminal;
/** The `@xterm/addon-serialize` SerializeAddon constructor (CJS/ESM safe). */
export const SerializeAddon = xtermModule(serializeModule, 'SerializeAddon').SerializeAddon;

type SerializeAddonInstance = InstanceType<typeof SerializeAddon>;

export function isValidDimension(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= MAX_DIMENSION;
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

// SerializeAddon captures the screen, but a cut can also land between the
// bytes of a CSI (including ConPTY's startup DA1) or a surrogate pair. Replay
// only an unfinished prefix. Never replay complete controls or OSC payloads.
function replayPrefix(previous: string, data: string): string {
  const last = data.charCodeAt(data.length - 1);
  if (isHighSurrogate(last)) return data.slice(-1);
  if (last > 0x3f && last !== 0x5b && last !== 0x7f && last !== 0x9b) return '';
  const tail = data.length >= 256 ? data.slice(-256) : previous + data;
  const start = Math.max(tail.lastIndexOf('\x1b'), tail.lastIndexOf('\x9b'));
  if (start < 0 || tail.length - start > 256) return '';
  // Copy only valid prefix characters. Keeping a substring (even via the
  // last RegExp match) can retain a large PTY read after the queue drains.
  let suffix = tail[start];
  let csi = suffix === '\x9b';
  for (let i = start + 1; i < tail.length; i++) {
    const code = tail.charCodeAt(i);
    if (code === 0x18 || code === 0x1a) return ''; // CAN or SUB
    // Other C0 controls have already executed, and DEL is ignored.
    if (code < 0x20 || code === 0x7f) continue;
    if (!csi && suffix.length === 1 && code === 0x5b) csi = true;
    else if (code > (csi ? 0x3f : 0x2f)) return '';
    suffix += tail[i];
  }
  return suffix;
}

export interface SessionOptions {
  id: string;
  kind: 'shell' | 'handoff';
  pty: PtyLike;
  bundledConpty?: boolean;
  paneId: string | null;
  shellKind: ShellKind;
  integrated: boolean;
  cwd: string;
  cols: number;
  rows: number;
  scrollback: number;
  unicodeVersion?: UnicodeVersion;
  /** Windows build for xterm's ConPTY reflow heuristics (0 = unknown). */
  windowsBuild: number;
  title?: string;
  commandLine?: string;
  createdAt?: string;
  killTree: (pid: number) => Promise<void>;
  log: Logger;
  /** The PTY exited. An attached renderer still has to acknowledge delivery. */
  onExit: (session: Session) => void;
}

interface PendingAttach {
  prefix: string;
  port: OutputPort;
  requestId: string;
  /** Size requested by the attaching renderer; applied after the snapshot. */
  cols: number;
  rows: number;
  replied?: boolean;
}

export class Session {
  readonly id: string;
  readonly kind: 'shell' | 'handoff';
  readonly pty: PtyLike;
  readonly shellKind: ShellKind;
  readonly integrated: boolean;
  readonly cwd: string;
  readonly createdAt: string;
  readonly title: string | undefined;
  readonly commandLine: string | undefined;
  paneId: string | null;
  /** Window that owns the session (kept after that window disconnects without killing). */
  ownerWindowId: string | null = null;
  exited = false;
  exitCode: number | undefined;

  private port: OutputPort | null = null;
  private sixel = false;
  private pendingAttach: PendingAttach | null = null;
  private readonly finishAttach = () => {
    if (this.pendingAttach) this.completeAttach(this.pendingAttach);
  };
  private disposed = false;
  private readonly terminal: HeadlessTerminalType;
  private readonly serializer: SerializeAddonInstance;
  private lastPaddingRow?: IMarker;
  private readonly subscriptions: Array<{ dispose(): void }> = [];
  private readonly mirror: MirrorQueue;
  private readonly mirrorLimits: typeof MIRROR_LIMITS;
  private currentCols: number;
  private currentRows: number;
  private win32Input = false;
  private readonly mirrorWaiters = new Set<() => void>();
  private disposeAfterSave = false;
  private exitReported = false;
  private readonly killTree: (pid: number) => Promise<void>;
  private readonly log: Logger;
  private readonly onExitCallback: (session: Session) => void;

  private output = '';
  private prefix = '';
  private readonly outgoing: Array<OutputBatch | { version: UnicodeVersion }> = [];
  private unsent = 0;
  private sending = false;
  private interactiveUntil = 0;
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private flushImmediate: ReturnType<typeof setImmediate> | null = null;
  private readonly inputQueue: string[] = [];
  private inputOffset = 0;
  private writingInput = false;
  private inputTimer: ReturnType<typeof setTimeout> | null = null;
  private closing = false;
  private killPromise: Promise<void> | null = null;
  private killTimer: ReturnType<typeof setTimeout> | null = null;

  // Flow control. `unacked` counts characters posted to the port but not yet acked.
  private stream = 0;
  private unacked = 0;
  private rendererPaused = false;
  private mirrorPaused = false;
  private ptyPaused = false;

  constructor(options: SessionOptions) {
    this.id = options.id;
    this.kind = options.kind;
    this.pty = options.pty;
    this.mirrorLimits = options.bundledConpty ? BUNDLED_MIRROR_LIMITS : MIRROR_LIMITS;
    this.paneId = options.paneId;
    this.shellKind = options.shellKind;
    this.integrated = options.integrated;
    this.cwd = options.cwd;
    this.title = options.title;
    this.commandLine = options.commandLine;
    this.createdAt = options.createdAt ?? new Date().toISOString();
    this.killTree = options.killTree;
    this.log = options.log;
    this.onExitCallback = options.onExit;

    this.terminal = new HeadlessTerminal({
      cols: isValidDimension(options.cols) ? Math.max(2, options.cols) : 80,
      rows: isValidDimension(options.rows) ? options.rows : 24,
      scrollback: Math.max(0, Math.floor(options.scrollback)),
      allowProposedApi: true,
      logLevel: 'off',
      ...(options.windowsBuild > 0 ? { windowsPty: { backend: 'conpty' as const, buildNumber: options.windowsBuild } } : {}),
    });
    this.currentCols = this.terminal.cols;
    this.currentRows = this.terminal.rows;
    this.serializer = new SerializeAddon();
    // The serialize addon is typed against @xterm/xterm's Terminal; headless is API compatible.
    this.terminal.loadAddon(this.serializer as unknown as Parameters<HeadlessTerminalType['loadAddon']>[0]);
    this.selectWidths(options.unicodeVersion ?? '11');

    this.mirror = new MirrorQueue(this.terminal, () => this.updatePause(), (error) => {
      this.log('error', `Session ${this.id}: mirror update failed: ${describeError(error)}`);
    });
    // A successful post does not mean the renderer can still reply. The
    // mirror alone answers DA1/DA2 and DSR, even across transfers. For other
    // reports defer to the renderer unless these bytes never reached one.
    this.subscriptions.push(this.terminal.onData((reply) => {
      const { delivery } = this.mirror;
      if (!delivery || delivery === 'restored' || this.exited || this.disposed) return;
      if (delivery !== 'detached' && !DEVICE_REPLY.test(reply)) return;
      this.writePty(delivery === 'sixel' && reply === '\x1b[?1;2c' ? SIXEL_DA1 : reply);
    }));
    // SerializeAddon does not include ConPTY's keyboard protocol in snapshots.
    for (const final of ['h', 'l']) {
      this.subscriptions.push(this.terminal.parser.registerCsiHandler({ prefix: '?', final }, (params) => {
        if (params.some((param) => Array.isArray(param) ? param.includes(9001) : param === 9001)) {
          this.win32Input = final === 'h';
        }
        return false;
      }));
    }
    this.subscriptions.push(this.pty.onData((data) => this.guard('pty data', () => this.handlePtyData(data))));
    this.subscriptions.push(this.pty.onExit((event) => this.guard('pty exit', () => this.handlePtyExit(event?.exitCode))));
  }

  get cols(): number {
    return this.currentCols;
  }

  get rows(): number {
    return this.currentRows;
  }

  get pid(): number {
    return this.pty.pid;
  }

  /** True while output streams to a port (including during an attach snapshot). */
  get attached(): boolean {
    return this.port !== null;
  }

  isAttachedTo(port: OutputPort): boolean {
    return this.port === port;
  }

  /** A retired port can still have callbacks outstanding on the renderer. */
  acceptsAck(stream: unknown, exit = false): boolean {
    return stream === this.stream && (!exit || this.exitReported);
  }

  /** @internal Flow-control state, for tests and diagnostics. */
  get flowState(): { unacked: number; paused: boolean; mirrorPending: number } {
    return { unacked: this.unacked, paused: this.ptyPaused, mirrorPending: this.mirror.pending + this.output.length };
  }

  info(): SessionInfo {
    return {
      sessionId: this.id,
      paneId: this.paneId,
      kind: this.kind,
      pid: this.pty.pid,
      shellKind: this.shellKind,
      integrated: this.integrated,
      cwd: this.cwd,
      cols: this.currentCols,
      rows: this.currentRows,
      ...(this.win32Input ? { win32Input: true } : {}),
      unicodeVersion: this.terminal.unicode.activeVersion === '15-graphemes' ? 'graphemes' : '11',
      ...(this.title !== undefined ? { title: this.title } : {}),
      ...(this.commandLine !== undefined ? { commandLine: this.commandLine } : {}),
      createdAt: this.createdAt,
      exited: this.exited,
      ...(this.exitCode !== undefined ? { exitCode: this.exitCode } : {}),
    };
  }

  /** Restored bytes already went to the renderer. Never answer their queries. */
  primeMirror(data: string): void {
    if (this.disposed || !data) return;
    const padding = historyPadding(data);
    if (padding > 0 && padding <= this.rows) {
      this.lastPaddingRow = this.terminal.registerMarker(padding - 1);
    }
    this.enqueueChunks(data, true);
    this.updatePause();
  }

  /** Streams to the creating port. No snapshot is needed. */
  attachNew(port: OutputPort, windowId: string, sixel = false): void {
    this.sixel = sixel;
    this.ownerWindowId = windowId;
    this.port = port;
    this.interactiveUntil = performance.now() + INTERACTIVE_MS;
    this.resetFlow();
  }

  /** Cut the mirror at the exact point requested. A synchronous resume or
   * a callback from the previous owner can only append data after that cut. */
  attach(port: OutputPort, windowId: string, paneId: string | null, requestId: string, cols: number, rows: number, sixel = false): void {
    if (this.disposed) {
      this.safePost(port, { type: 'attach-result', requestId, ok: false, error: 'The session has closed' });
      return;
    }
    const superseded = this.pendingAttach;
    const samePort = this.port === port;
    this.abandonOutput();
    this.ownerWindowId = windowId;
    if (paneId !== null) this.paneId = paneId;
    this.port = port;
    this.sixel = sixel;
    this.exitReported = false;
    const token: PendingAttach = {
      port, requestId, prefix: this.prefix,
      cols: isValidDimension(cols) ? Math.max(2, cols) : this.cols,
      rows: isValidDimension(rows) ? rows : this.rows,
    };
    this.pendingAttach = token;
    this.mirror.enqueue(this.finishAttach);
    // An ACK from the same port can still arrive for a previous batch.
    if (!samePort || this.exited) this.resetFlow();
    else this.updatePause();
    if (superseded && !superseded.replied) {
      this.safePost(superseded.port, {
        type: 'attach-result', requestId: superseded.requestId, ok: false, unconfirmed: true,
        error: 'The session was attached again before the snapshot completed',
      });
    }
  }

  /** Stops streaming. The mirror keeps answering queries and recording output. */
  detach(): void {
    const pending = this.pendingAttach;
    this.abandonOutput();
    this.pendingAttach = null;
    this.port = null;
    this.resetFlow();
    if (pending && !pending.replied) {
      this.safePost(pending.port, {
        type: 'attach-result', requestId: pending.requestId, ok: false, unconfirmed: true,
        error: 'The session was detached before the snapshot completed',
      });
    }
    this.reportExit();
  }

  write(data: string): void {
    if (this.disposed || this.exited || this.closing || !data) return;
    this.inputQueue.push(data);
    if (!this.writingInput && !this.inputTimer) this.drainInput();
  }

  /** Apply PTY changes immediately and queue mirror changes behind earlier output. */
  resize(cols: number, rows: number): boolean {
    if (this.disposed || !isValidDimension(cols) || !isValidDimension(rows)) return false;
    cols = Math.max(2, cols);
    if (this.pendingAttach) {
      this.pendingAttach.cols = cols;
      this.pendingAttach.rows = rows;
      return true;
    }
    return this.applySize(cols, rows);
  }

  private applySize(cols: number, rows: number): boolean {
    if (cols === this.cols && rows === this.rows) return false;
    this.queueOutput();
    this.currentCols = cols;
    this.currentRows = rows;
    this.mirror.enqueue(() => this.terminal.resize(cols, rows));
    if (!this.exited) {
      try {
        this.pty.resize(cols, rows);
      } catch (error) {
        this.log('warn', `Session ${this.id}: pty resize failed: ${describeError(error)}`);
      }
    }
    // A delivery adapter can request another resize synchronously.
    this.deliver();
    return true;
  }

  ack(chars: number): void {
    if (!Number.isFinite(chars) || chars <= 0) return;
    this.unacked = Math.max(0, this.unacked - chars);
    this.updatePause();
  }

  private selectWidths(version: UnicodeVersion): void {
    try {
      selectUnicode(this.terminal, version);
    } catch (error) {
      this.log('warn', `Session ${this.id}: Unicode widths unavailable: ${describeError(error)}`);
      if (version !== '11') this.selectWidths('11');
    }
  }

  setUnicodeVersion(version: UnicodeVersion): void {
    if (this.disposed) return;
    this.queueOutput();
    this.mirror.enqueue(() => this.selectWidths(version));
    if (this.port) this.outgoing.push({ version });
    this.deliver();
  }

  setScrollback(lines: number): void {
    if (this.disposed) return;
    this.queueOutput();
    this.mirror.enqueue(() => { this.terminal.options.scrollback = lines; });
    this.deliver();
  }

  /** Include batched output at this cut. Null means unavailable, '' is a cleared screen. */
  serialize(options: ISerializeOptions, timeout?: Promise<null>): Promise<string | null> {
    return new Promise((resolve) => {
      if (this.disposed) {
        resolve(null);
        return;
      }
      this.queueOutput();
      const finish = (data: string | null) => {
        this.mirrorWaiters.delete(cancel);
        resolve(data);
        if (this.disposeAfterSave && !this.mirrorWaiters.size) this.dispose();
      };
      const save = () => finish(this.serializeNow(options, true));
      const cancel = () => {
        if (!this.mirrorWaiters.has(cancel)) return;
        this.mirror.cancel(save);
        finish(null);
      };
      this.mirrorWaiters.add(cancel);
      this.mirror.enqueue(save);
      void timeout?.then(cancel);
      this.deliver();
    });
  }

  /** Kills the process tree (dev servers etc.), then the pty. Idempotent. */
  kill(): Promise<void> {
    this.killPromise ??= (async () => {
      if (this.exited) {
        return;
      }
      this.closing = true;
      this.cancelInput();
      this.updatePause();
      let draining: Promise<void> | void = undefined;
      try {
        draining = this.pty.drainOnClose?.();
      } catch (error) {
        this.log('warn', `Session ${this.id}: draining output failed: ${describeError(error)}`);
      }
      try {
        await this.killTree(this.pty.pid);
      } catch (error) {
        this.log('warn', `Session ${this.id}: process tree kill failed: ${describeError(error)}`);
      }
      if (this.exited) {
        return;
      }
      try {
        this.pty.kill();
        if (draining) await draining;
      } catch (error) {
        this.log('warn', `Session ${this.id}: pty kill failed: ${describeError(error)}`);
      }
      if (!this.exited && !this.disposed) {
        this.killTimer = setTimeout(() => {
          this.killTimer = null;
          this.guard('kill timeout', () => this.handlePtyExit(1));
        }, KILL_EXIT_GRACE_MS);
        this.killTimer.unref?.();
      }
    })();
    return this.killPromise;
  }

  /** Releases the mirror and listeners. Does not kill the pty. */
  dispose(keepAcceptedSaves = false): void {
    if (this.disposed) return;
    if (keepAcceptedSaves && this.mirrorWaiters.size) {
      this.disposeAfterSave = true;
      return;
    }
    const pending = this.pendingAttach;
    this.cancelFlush();
    this.output = '';
    this.outgoing.length = 0;
    this.mirror.dispose();
    this.pendingAttach = null;
    this.port = null;
    this.disposed = true;
    if (pending && !pending.replied) {
      this.safePost(pending.port, { type: 'attach-result', requestId: pending.requestId, ok: false, error: 'The session has closed' });
    }
    this.cancelInput();
    if (this.killTimer) clearTimeout(this.killTimer);
    for (const subscription of this.subscriptions.splice(0)) {
      try {
        subscription.dispose();
      } catch {
        // Already disposed.
      }
    }
    for (const waiter of this.mirrorWaiters) {
      waiter();
    }
    this.mirrorWaiters.clear();
    try {
      this.serializer.dispose();
      this.terminal.dispose();
    } catch (error) {
      this.log('warn', `Session ${this.id}: mirror dispose failed: ${describeError(error)}`);
    }
  }

  // ---- Incoming output --------------------------------------------------------

  private handlePtyData(data: string): void {
    if (this.disposed || this.exited || typeof data !== 'string' || !data) return;
    this.output += data;
    if (this.output.length >= OUTPUT_FLUSH_CHARS) {
      this.flush();
    } else if (this.pendingAttach) {
      this.updatePause();
    } else if (!this.flushImmediate) {
      // Promote an existing prompt timer too. Flush the first small echo
      // at the end of this turn while coalescing synchronous PTY chunks.
      if (this.interactiveUntil && performance.now() <= this.interactiveUntil) {
        this.interactiveUntil = 0;
        if (this.flushTimer) clearTimeout(this.flushTimer);
        this.flushTimer = null;
        this.flushImmediate = setImmediate(() => this.guard('echo', () => this.flush()));
      } else if (!this.flushTimer) {
        this.flushTimer = setTimeout(() => this.guard('flush', () => this.flush()), OUTPUT_FLUSH_MS);
      }
    }
  }

  private handlePtyExit(exitCode: unknown): void {
    if (this.exited || this.disposed) return;
    this.exited = true;
    this.exitCode = typeof exitCode === 'number' && Number.isFinite(exitCode) ? exitCode : 0;
    if (this.killTimer) clearTimeout(this.killTimer);
    this.cancelInput();
    this.flush();
  }

  private reportExit(): void {
    if (!this.exited || this.exitReported || this.disposed || this.pendingAttach || this.sending) return;
    this.exitReported = true;
    if (this.port && !this.safePost(this.port, { type: 'exit', sessionId: this.id, stream: this.stream, exitCode: this.exitCode ?? 0 })) {
      this.port = null;
    }
    this.onExitCallback(this);
  }

  private completeAttach(token: PendingAttach): void {
    if (this.disposed || this.pendingAttach !== token) return;
    const snapshot = this.serializeNow({});
    this.queueOutput();
    const target = { cols: token.cols, rows: token.rows };
    const result: HostToRenderer = snapshot === null
      ? { type: 'attach-result', requestId: token.requestId, ok: false, unconfirmed: true, error: 'Could not restore the terminal snapshot' }
      : {
          type: 'attach-result', requestId: token.requestId, ok: true,
          session: this.info(), snapshot: snapshot + token.prefix, tailChars: this.unsent, target,
        };
    // Seal the old-width tail before any callback can append new output.
    // Keep the port gated until its snapshot has actually been delivered.
    if (snapshot !== null) this.applySize(target.cols, target.rows);
    if (this.pendingAttach !== token) return;
    token.replied = true;
    const sent = this.safePost(token.port, result);
    if (this.pendingAttach !== token) return; // Posting can re-enter an adapter.
    if (!sent || snapshot === null) {
      this.detach();
      return;
    }

    this.pendingAttach = null;
    // A reentrant adapter may have requested another size while posting.
    this.resize(token.cols, token.rows);
    this.flush();
  }

  private serializeNow(options: ISerializeOptions, forDisk = false): string | null {
    if (this.mirror.failed) return null;
    try {
      // Live attachments need the exact scrollback and cursor. Only disk
      // saves omit our spacer rows. A trimmed marker has line -1.
      const end = forDisk ? (this.lastPaddingRow?.line ?? -1) + 1 : 0;
      if (!end) return compactSerializeTerminal(this.terminal, this.serializer, options);
      const normal = this.terminal.buffer.normal;
      let padding = 0;
      while (padding < end && normal.getLine(padding)?.translateToString(true) === '') padding++;
      const available = Math.max(0, normal.baseY - padding);
      const scrollback = Math.min(options.scrollback ?? available, available);
      const data = compactSerializeTerminal(this.terminal, this.serializer, { ...options, scrollback });
      // Widening can expose padding in the viewport. Never trim beyond
      // the marker, or past a line that the shell has since drawn into.
      let skip = 0;
      while (skip < padding - normal.baseY && data.startsWith('\r\n', skip * 2)) skip++;
      return data.slice(skip * 2);
    } catch (error) {
      this.log('error', `Session ${this.id}: serialize failed: ${describeError(error)}`);
      return null;
    }
  }

  private cancelFlush(): void {
    if (this.flushTimer) clearTimeout(this.flushTimer);
    if (this.flushImmediate) clearImmediate(this.flushImmediate);
    this.flushTimer = null;
    this.flushImmediate = null;
  }

  private flush(): void {
    this.queueOutput();
    this.deliver();
  }

  private queueOutput(): void {
    if (!this.output) return;
    this.cancelFlush();
    this.enqueueChunks(this.output, false);
    this.output = '';
  }

  private enqueueChunks(data: string, primed: boolean): void {
    this.prefix = replayPrefix(this.prefix, data);
    for (let offset = 0; offset < data.length;) {
      let end = Math.min(offset + OUTPUT_FLUSH_CHARS, data.length);
      if (end < data.length && isHighSurrogate(data.charCodeAt(end - 1))) end--;
      const batch: OutputBatch = { data: data.slice(offset, end), delivery: primed ? 'restored' : 'detached' };
      this.mirror.enqueue(batch);
      if (this.port && !primed) {
        this.outgoing.push(batch);
        this.unsent += batch.data.length;
      }
      offset = end;
    }
  }

  private abandonOutput(): void {
    if (this.pendingAttach) this.mirror.cancel(this.finishAttach);
    // The bytes are part of the next snapshot. Never post them to a stale
    // port. Leave them marked detached for any terminal queries.
    this.queueOutput();
    this.outgoing.length = 0;
    this.unsent = 0;
  }

  private deliver(): void {
    if (this.sending || this.disposed) return;
    this.sending = true;
    try {
      while (!this.pendingAttach && this.port && this.outgoing.length) {
        const port = this.port;
        const batch = this.outgoing.shift()!;
        if ('version' in batch) {
          if (!this.safePost(port, { type: 'unicode', sessionId: this.id, version: batch.version }) && this.port === port) this.detach();
          continue;
        }
        this.unsent -= batch.data.length;
        // Reserve credit before posting. An in-process adapter can ACK or
        // produce new bytes synchronously, even in the middle of this call.
        this.unacked += batch.data.length;
        batch.delivery = this.sixel ? 'sixel' : 'renderer';
        if (!this.safePost(port, { type: 'data', sessionId: this.id, stream: this.stream, data: batch.data })) {
          batch.delivery = 'detached';
          if (this.port === port) this.detach();
        }
      }
    } finally {
      this.sending = false;
    }
    this.updatePause();
    this.reportExit();
  }

  private resetFlow(): void {
    this.stream++;
    this.unacked = 0;
    this.rendererPaused = false;
    this.updatePause();
  }

  private updatePause(): void {
    if (this.disposed) {
      return;
    }
    // Output behind a pending attach consumes the same budget as posted
    // data, even though the renderer cannot ACK it until the snapshot lands.
    const debt = this.unacked + this.unsent + (this.pendingAttach ? this.output.length : 0);
    if (!this.rendererPaused && debt > FLOW_HIGH_WATERMARK) {
      this.rendererPaused = true;
    } else if (this.rendererPaused && debt < FLOW_LOW_WATERMARK) {
      this.rendererPaused = false;
    }
    if (!this.mirrorPaused && this.mirror.pending > this.mirrorLimits.high) {
      this.mirrorPaused = true;
    } else if (this.mirrorPaused && this.mirror.pending < this.mirrorLimits.low) {
      this.mirrorPaused = false;
    }
    const pause = !this.closing && (this.rendererPaused || this.mirrorPaused);
    if (pause === this.ptyPaused || this.exited) {
      return;
    }
    this.ptyPaused = pause;
    try {
      if (pause) {
        this.pty.pause?.();
      } else {
        this.pty.resume?.();
      }
    } catch (error) {
      this.log('warn', `Session ${this.id}: pty ${pause ? 'pause' : 'resume'} failed: ${describeError(error)}`);
    }
  }

  private writePty(data: string): void {
    try {
      this.pty.write(data);
    } catch (error) {
      this.log('warn', `Session ${this.id}: pty write failed: ${describeError(error)}`);
    }
  }

  private drainInput(): void {
    this.inputTimer = null;
    if (this.disposed || this.exited || this.closing || !this.inputQueue.length) return;
    this.writingInput = true;
    try {
      const input = this.inputQueue[0];
      let end = Math.min(this.inputOffset + INPUT_CHUNK_CHARS, input.length);
      if (end < input.length && isHighSurrogate(input.charCodeAt(end - 1))) end--;
      const chunk = input.slice(this.inputOffset, end);
      if (end === input.length) {
        this.inputQueue.shift();
        this.inputOffset = 0;
      } else {
        this.inputOffset = end;
      }
      if (input.length <= 128) this.interactiveUntil = performance.now() + INTERACTIVE_MS;
      this.writePty(chunk);
    } finally {
      this.writingInput = false;
    }
    if (this.inputQueue.length) this.inputTimer = setTimeout(() => this.guard('input', () => this.drainInput()), 1);
  }

  private cancelInput(): void {
    if (this.inputTimer) clearTimeout(this.inputTimer);
    this.inputTimer = null;
    this.inputQueue.length = 0;
    this.inputOffset = 0;
  }

  private safePost(port: OutputPort, message: HostToRenderer): boolean {
    try {
      port.post(message);
      return true;
    } catch (error) {
      this.log('warn', `Session ${this.id}: posting ${message.type} failed: ${describeError(error)}`);
      return false;
    }
  }

  private guard(label: string, fn: () => void): void {
    try {
      fn();
    } catch (error) {
      this.log('error', `Session ${this.id}: ${label} failed: ${describeError(error)}`);
    }
  }
}
