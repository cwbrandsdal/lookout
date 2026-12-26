// Owns one xterm.js instance per pane for this window, wires it to the pty
// host, and implements every terminal-level feature: shell integration (OSC
// 633/133/7/9;9), win32-input-mode, command marks, find, links, paste safety,
// bell/progress/notifications, copy semantics and session restore.

import { ClipboardAddon } from '@xterm/addon-clipboard';
import { FitAddon } from '@xterm/addon-fit';
import { ImageAddon } from '@xterm/addon-image';
import { SearchAddon, type ISearchOptions } from '@xterm/addon-search';
import { SerializeAddon } from '@xterm/addon-serialize';
import { WebLinksAddon } from '@xterm/addon-web-links';
import { WebglAddon } from '@xterm/addon-webgl';
import { Terminal, type IBufferRange, type IDisposable, type ITerminalOptions, type ITheme } from '@xterm/xterm';

import { HOST_DEVICE_QUERIES, type LaunchSpec, type SessionInfo, type TerminalSize } from '../shared/host-protocol';
import { anchorHistory } from '../shared/restored-history';
import type { LookoutSettings, ProfileDefinition } from '../shared/settings';
import { selectUnicode } from '../shared/xterm-unicode';
import { CommandTracker, type CommandRecord, type StickyCommand } from './command-tracker';
import { formatCopiedText } from './copy';
import { HostClient } from './host-client';
import { createFileLinkProvider, type FileLinkCache, type FileLinkTarget } from './links';
import { exceedsPasteLimit, isMultilinePaste, preparePaste } from './paste';
import { fontFamily, resolveAppTheme, resolveScheme, schemeToXtermTheme } from './theme';
import { isLightScheme } from '../shared/color-schemes';
import { Win32InputEncoder } from './win32-input';
import { createRuntime, getState, patchRuntime, setState, type PaneRuntime } from '../state/store';

export type { CommandRecord, StickyCommand };

export interface FindState {
  resultIndex: number;
  resultCount: number;
  pending?: boolean;
}

type FindOptions = { regex: boolean; caseSensitive: boolean; wholeWord: boolean };

export interface ManagerHooks {
  /** A pane's process exited and should close (closeOnExit policy). */
  closePane: (paneId: string) => void;
  restartPane: (paneId: string) => void;
  /** Paste needs confirmation; resolve with the text to paste or null to cancel. */
  confirmPaste: (paneId: string, text: string, reason: 'multiline' | 'large' | 'both') => Promise<string | null>;
  /** Inputs typed into a pane should be mirrored to these panes (broadcast). */
  broadcastTargets: (paneId: string) => string[];
  /** Pane is visible in the active tab. */
  isPaneVisible: (paneId: string) => boolean;
  notify: (paneId: string, title: string, body: string) => void;
  openContextMenu: (paneId: string, x: number, y: number) => void;
  onCommandFinished: (paneId: string, record: CommandRecord) => void;
  showLinkHint: (text: string | null, x?: number, y?: number) => void;
}

interface Replay {
  tailChars: number;
  target: TerminalSize;
}

interface PaneTerminal {
  paneId: string;
  term: Terminal;
  fit: FitAddon;
  sixel: boolean;
  search?: { addon: SearchAddon; options: FindOptions; selection?: IBufferRange };
  pendingFind?: number;
  serialize?: SerializeAddon;
  webgl: WebglAddon | null;
  webglRetry?: number;
  host: HTMLDivElement;
  opened: boolean;
  sessionId?: string;
  win32: boolean;
  encoder: Win32InputEncoder;
  suppressKeypress: boolean;
  localWin32Key?: boolean;
  tracker: CommandTracker;
  fontDelta: number;
  profile?: ProfileDefinition;
  stopListening?: () => void;
  disposables: IDisposable[];
  resizeTimer: number | null;
  lastSent: TerminalSize;
  copyOnSelectTimer: number | null;
  stickyListeners: Set<(sticky: StickyCommand | null) => void>;
  findListeners: Set<(state: FindState) => void>;
  bellListeners: Set<() => void>;
  lastSticky: StickyCommand | null;
  // An own property with undefined progress is an explicit clear.
  pendingPresentation?: Pick<PaneRuntime, 'title' | 'progress'>;
  stickyDirty: boolean;
  presentationScheduled: boolean;
  pendingDrains: number;
  // Invalidates pending restores and launches when a pane restarts.
  generation: number;
  adopting?: string;
  creating?: Promise<unknown>;
  replay?: Replay;
  firstFit?: () => void;
  restoringGrid?: number;
  exited: boolean;
  /** When the current shell was started (its startup banner/prompt is not "activity"). */
  startedAt: number;
}

const MAX_WEBGL_CONTEXTS = 12;
const WARM_WEBGL_CONTEXTS = 8;
const IDLE_WEBGL_MS = 15_000;
const ESCAPE_CHARS = /\x1b|\x9b/g;

const LAYOUT_OPTIONS = new Set<keyof ITerminalOptions>([
  'fontFamily', 'fontSize', 'fontWeight', 'fontWeightBold', 'lineHeight', 'letterSpacing', 'scrollback',
]);

const CLEAN_TRANSIENT_RUNTIME: Partial<PaneRuntime> = {
  error: undefined,
  exitCode: undefined,
  integrated: false,
  title: undefined,
  commandRunning: false,
  currentCommand: undefined,
  commandStartedAt: undefined,
  lastCommand: undefined,
  inputSincePrompt: false,
  progress: undefined,
  activity: false,
  bell: false,
  restored: false,
};

// schemeToXtermTheme always supplies the same set of string-valued keys.
function sameTheme(a: ITheme | undefined, b: ITheme | undefined): boolean {
  if (!a || !b) return a === b;
  return (Object.keys(b) as Array<keyof ITheme>).every((key) => a[key] === b[key]);
}

function unescapeOsc633(value: string): string {
  if (!value.includes('\\')) return value;
  return value.replace(/\\(\\|x([0-9a-fA-F]{2}))/g, (_match, _escaped: string, hex?: string) => (hex ? String.fromCharCode(parseInt(hex, 16)) : '\\'));
}

// OSC 633 carries the value after the event letter and may append a nonce.
function firstArgument(data: string): string {
  const end = data.indexOf(';', 2);
  return end === -1 ? data.slice(2) : data.slice(2, end);
}

function fileUrlToPath(url: string): string | null {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'file:') {
      return null;
    }
    let pathname = decodeURIComponent(parsed.pathname);
    if (/^\/[a-zA-Z]:/.test(pathname)) {
      pathname = pathname.slice(1);
    }
    return pathname.replace(/\//g, '\\');
  } catch {
    return null;
  }
}

export class TerminalManager {
  readonly host = new HostClient();
  private readonly panes = new Map<string, PaneTerminal>();
  private readonly fileLinks: FileLinkCache = new Map();
  private readonly reserved = new Map<string, string | null>();
  private webglCount = 0;
  private readonly idleWebgl = new Map<PaneTerminal, number>();
  private settings!: LookoutSettings;
  private windowsBuild = 0;
  private hooks!: ManagerHooks;
  private lastKnownSize = { cols: 120, rows: 30 };

  init(options: { settings: LookoutSettings; windowsBuild: number; hooks: ManagerHooks }): void {
    this.settings = options.settings;
    this.windowsBuild = options.windowsBuild;
    this.hooks = options.hooks;
  }

  has(paneId: string): boolean {
    return this.panes.has(paneId);
  }

  /** Null marks an already stopped transfer. Undefined means never started. */
  reserve(paneId: string, sessionId: string | null): void {
    this.reserved.set(paneId, sessionId);
  }

  pendingCreate(paneId: string): Promise<unknown> | undefined {
    return this.panes.get(paneId)?.creating;
  }

  hasStarted(paneId: string): boolean {
    return Boolean(this.panes.get(paneId)?.generation);
  }

  // ---------------------------------------------------------------------------
  // Creation & options
  // ---------------------------------------------------------------------------

  private displayOptions(profile?: ProfileDefinition, fontDelta = 0, appTheme = resolveAppTheme(this.settings)): ITerminalOptions {
    const settings = this.settings;
    const font = { ...settings.font, ...profile?.font };
    const scheme = resolveScheme(settings, profile, appTheme);

    return {
      cursorBlink: profile?.cursorBlink ?? settings.terminal.cursorBlink,
      cursorStyle: profile?.cursorStyle ?? settings.terminal.cursorStyle,
      fontFamily: fontFamily(font.face),
      fontSize: Math.max(6, Math.min(72, font.size + fontDelta)),
      fontWeight: font.weight,
      fontWeightBold: font.weightBold,
      letterSpacing: font.letterSpacing,
      lineHeight: font.lineHeight,
      // 1 = automatic, like Windows Terminal's "adjust indistinguishable colors":
      // keeps e.g. PSReadLine's bright-white numbers readable on light schemes.
      minimumContrastRatio:
        settings.terminal.minimumContrastRatio > 1 ? settings.terminal.minimumContrastRatio : isLightScheme(scheme) ? 3 : 1.5,
      scrollback: settings.terminal.scrollback,
      smoothScrollDuration: settings.terminal.smoothScroll ? 90 : 0,
      theme: schemeToXtermTheme(scheme),
      wordSeparator: settings.terminal.wordSeparators,
    };
  }

  ensure(paneId: string, profile?: ProfileDefinition): PaneTerminal {
    const existing = this.panes.get(paneId);
    if (existing) {
      return existing;
    }

    const host = document.createElement('div');
    host.className = 'xterm-host';
    const term = new Terminal({
      allowProposedApi: true,
      allowTransparency: false,
      altClickMovesCursor: true,
      cursorInactiveStyle: 'outline',
      customGlyphs: true,
      drawBoldTextInBrightColors: false,
      fastScrollSensitivity: 5,
      overviewRuler: { width: 8 },
      rescaleOverlappingGlyphs: true,
      rightClickSelectsWord: false,
      scrollOnUserInput: true,
      windowsPty: { backend: 'conpty', buildNumber: this.windowsBuild },
      ...this.displayOptions(profile),
      linkHandler: {
        activate: (event, text) => this.openUrl(event, text),
        hover: (event, text) => this.hooks.showLinkHint(this.linkHint(text), event.clientX, event.clientY),
        leave: () => this.hooks.showLinkHint(null),
        allowNonHttpProtocols: false,
      },
    });

    const fit = new FitAddon();
    term.loadAddon(fit);
    this.loadUnicode(term);
    term.loadAddon(
      new ClipboardAddon(undefined, {
        // OSC 52: programs may write the clipboard (tmux, vim, ssh sessions) but never read it.
        readText: () => '',
        writeText: (_selection, text) => {
          if (pane.pendingDrains || pane.exited || this.panes.get(paneId) !== pane) return;
          return navigator.clipboard.writeText(text).catch(() => undefined);
        },
      }),
    );
    let sixel = false;
    try {
      term.loadAddon(new ImageAddon({ sixelSupport: true, iipSupport: true, storageLimit: 64, pixelLimit: 16_777_216, showPlaceholder: true }));
      sixel = true;
    } catch {
      // Image support is optional.
    }

    const pane: PaneTerminal = {
      paneId,
      term,
      fit,
      sixel,
      webgl: null,
      host,
      opened: false,
      win32: false,
      encoder: new Win32InputEncoder(),
      suppressKeypress: false,
      tracker: new CommandTracker(term, formatDuration),
      fontDelta: 0,
      profile,
      disposables: [],
      resizeTimer: null,
      lastSent: { cols: 0, rows: 0 },
      copyOnSelectTimer: null,
      stickyListeners: new Set(),
      findListeners: new Set(),
      bellListeners: new Set(),
      lastSticky: null,
      stickyDirty: false,
      presentationScheduled: false,
      pendingDrains: 0,
      generation: 0,
      exited: false,
      startedAt: Date.now(),
    };
    this.panes.set(paneId, pane);

    this.wireTerminal(pane);
    return pane;
  }

  private ensureSearch(pane: PaneTerminal, options: FindOptions): SearchAddon {
    if (!pane.search) {
      const addon = new SearchAddon({ highlightLimit: 2000 });
      pane.term.loadAddon(addon);
      pane.search = { addon, options };
      // The addon owns this emitter and releases it when Find closes.
      addon.onDidChangeResults((event) => {
        if (pane.search?.addon !== addon) return;
        pane.search.selection = pane.term.getSelectionPosition();
        if (pane.pendingFind === undefined) pane.findListeners.forEach((listener) => listener(event));
      });
    } else {
      // addon-search 0.16 records the new flags before checking for a
      // change, leaving the previous result count for an unchanged query.
      const last = pane.search.options;
      if (options.caseSensitive !== last.caseSensitive || options.wholeWord !== last.wholeWord || options.regex !== last.regex) {
        pane.search.addon.clearDecorations();
        pane.search.options = options;
      }
    }
    return pane.search.addon;
  }

  private ensureSerialize(pane: PaneTerminal): SerializeAddon {
    if (!pane.serialize) {
      const serialize = new SerializeAddon();
      pane.term.loadAddon(serialize);
      pane.serialize = serialize;
    }
    return pane.serialize;
  }

  private loadUnicode(term: Terminal, version = this.settings.terminal.unicodeVersion): void {
    try {
      selectUnicode(term, version);
    } catch {
      selectUnicode(term, '11');
    }
  }

  private linkHint(text: string): string {
    const short = text.length > 80 ? `${text.slice(0, 77)}…` : text;
    return this.settings.terminal.linkRequiresCtrl ? `${short}  ·  Ctrl+click to open` : short;
  }

  private openUrl(event: MouseEvent, uri: string): void {
    if (this.settings.terminal.linkRequiresCtrl && !event.ctrlKey) {
      return;
    }
    window.lookout.openExternal(uri);
  }

  private wireTerminal(pane: PaneTerminal): void {
    const { term } = pane;
    const parser = term.parser;

    pane.disposables.push(
      term.onData((data) => {
        if (!pane.pendingDrains) this.sendInput(pane.paneId, data, !pane.localWin32Key);
      }),
      term.onBinary((data) => {
        if (!pane.pendingDrains) this.sendInput(pane.paneId, data, true);
      }),
      term.onTitleChange((title) => this.queueTitle(pane, title)),
      term.onBell(() => this.handleBell(pane)),
      term.onScroll(() => this.queueSticky(pane)),
      term.onRender(() => {
        if (pane.pendingDrains) return;
        pane.stickyDirty = false;
        this.updateSticky(pane);
      }),
      term.onSelectionChange(() => this.handleSelectionChange(pane)),

      // Register after the image addon. Suppress only parser-generated
      // device reports, never keyboard or paste text that resembles one.
      ...HOST_DEVICE_QUERIES.map((id) => parser.registerCsiHandler(id, () => true)),

      // win32-input-mode (CSI ? 9001 h/l), requested by ConPTY.
      parser.registerCsiHandler({ prefix: '?', final: 'h' }, (params) => this.handleWin32Mode(pane, params, true)),
      parser.registerCsiHandler({ prefix: '?', final: 'l' }, (params) => this.handleWin32Mode(pane, params, false)),

      // Shell integration.
      parser.registerOscHandler(633, (data) => this.handleShellIntegration(pane, data)),
      parser.registerOscHandler(133, (data) => this.handleShellIntegration(pane, data)),
      parser.registerOscHandler(7, (data) => {
        const cwd = fileUrlToPath(data);
        if (cwd) {
          this.setCwd(pane, cwd);
        }
        return true;
      }),
      parser.registerOscHandler(9, (data) => this.handleOsc9(pane, data)),
      parser.registerOscHandler(777, (data) => {
        const [kind, title, ...body] = data.split(';');
        if (kind === 'notify') {
          this.handleNotification(pane, title || 'Notification', body.join(';'));
        }
        return true;
      }),
      parser.registerOscHandler(1337, (data) => {
        if (data.startsWith('CurrentDir=')) {
          this.setCwd(pane, data.slice('CurrentDir='.length));
          return true;
        }
        return false;
      }),
    );

    term.attachCustomKeyEventHandler((event) => this.handleKey(pane, event));
    term.attachCustomWheelEventHandler(() => true);

    term.onWriteParsed(() => {
      if (pane.pendingDrains) return;
      pane.tracker.maintain();
      const runtime = getState().runtime[pane.paneId];
      // A shell's own startup output (banner, first prompt) is not news.
      if (
        !pane.exited
        && !pane.replay
        && runtime?.activity === false
        && (!pane.generation || runtime.status === 'running')
        && Date.now() - pane.startedAt >= 3000
        && !this.hooks.isPaneVisible(pane.paneId)
      ) {
        this.flushPendingPresentation(pane, { activity: true });
      } else {
        this.flushPendingPresentation(pane);
      }
      if (pane.stickyDirty) {
        pane.stickyDirty = false;
        this.updateSticky(pane);
      }
    });
  }

  private registerFileLinks(pane: PaneTerminal): void {
    // Hidden sessions need parser addons immediately, but links only work in an opened terminal.
    pane.term.loadAddon(
      new WebLinksAddon((event, uri) => this.openUrl(event, uri), {
        hover: (event, text) => this.hooks.showLinkHint(this.linkHint(text), event.clientX, event.clientY),
        leave: () => this.hooks.showLinkHint(null),
      }),
    );
    pane.disposables.push(
      pane.term.registerLinkProvider(
        createFileLinkProvider(pane.term, {
          cache: this.fileLinks,
          getCwd: () => getState().runtime[pane.paneId]?.cwd,
          probe: (inputs, cwd) => window.lookout.probePaths(inputs, cwd),
          activate: (event, target) => this.openFileLink(event, target),
          hover: (event, target) =>
            this.hooks.showLinkHint(
              `${target.path}${target.line ? `:${target.line}` : ''}${this.settings.terminal.linkRequiresCtrl ? '  ·  Ctrl+click to open' : ''}`,
              event.clientX,
              event.clientY,
            ),
          leave: () => this.hooks.showLinkHint(null),
        }),
      ),
    );
  }

  private openFileLink(event: MouseEvent, target: FileLinkTarget): void {
    if (this.settings.terminal.linkRequiresCtrl && !event.ctrlKey) {
      return;
    }
    if (target.isDirectory) {
      window.lookout.openPath(target.path);
      return;
    }
    window.lookout.openInVSCode(target.path, target.line, target.column);
  }

  // ---------------------------------------------------------------------------
  // Keyboard & input
  // ---------------------------------------------------------------------------

  private handleKey(pane: PaneTerminal, event: KeyboardEvent): boolean {
    const runtime = getState().runtime[pane.paneId];

    if (runtime && (runtime.status === 'exited' || runtime.status === 'error') && runtime.kind === 'shell') {
      if (event.type === 'keydown' && event.key === 'Enter') {
        this.hooks.restartPane(pane.paneId);
      }
      return false;
    }

    if (!pane.win32) {
      return true;
    }

    if (event.type === 'keypress') {
      return !pane.suppressKeypress;
    }

    const sequence = pane.encoder.encode(event as Parameters<Win32InputEncoder['encode']>[0]);
    if (sequence === null) {
      if (event.type === 'keydown') {
        pane.suppressKeypress = false;
      }
      return true;
    }

    if (event.type === 'keydown') {
      pane.suppressKeypress = true;
    }
    if (sequence) {
      if (event.type === 'keydown' && !event.ctrlKey && !event.altKey && !event.metaKey
        && (event.key.length === 1 || event.key === 'Backspace')) {
        // Let xterm process the next echo synchronously, just as for a
        // regular keypress. Keep encoded console keys local to this pane.
        pane.localWin32Key = true;
        try {
          pane.term.input(sequence);
        } finally {
          pane.localWin32Key = false;
        }
      } else {
        this.sendInput(pane.paneId, sequence, event.type === 'keydown' && event.key === 'Enter');
      }
    }
    event.preventDefault();
    return false;
  }

  private handleWin32Mode(pane: PaneTerminal, params: (number | number[])[], enable: boolean): boolean {
    const flat = params.flatMap((param) => (Array.isArray(param) ? param : [param]));
    if (!flat.includes(9001)) {
      return false;
    }
    if (!pane.pendingDrains && !pane.exited) {
      pane.win32 = enable;
      if (!enable) {
        pane.encoder.releaseAll();
      }
    }
    return flat.length === 1;
  }

  private sendInputToPane(paneId: string, data: string, markEnter: boolean): void {
    const pane = this.panes.get(paneId);
    if (!pane?.sessionId) {
      return;
    }
    this.host.input(pane.sessionId, data);
    if (markEnter) {
      const runtime = getState().runtime[paneId];
      if (runtime && !runtime.inputSincePrompt) {
        patchRuntime(paneId, { inputSincePrompt: true });
      }
    }
  }

  /** Sends user input to the pane's session (and its broadcast peers). */
  sendInput(paneId: string, data: string, fromUser: boolean): void {
    const markEnter = fromUser && data.includes('\r');
    this.sendInputToPane(paneId, data, markEnter);
    if (!fromUser) {
      return;
    }
    const peers = this.hooks.broadcastTargets(paneId);
    for (const peer of peers) {
      this.sendInputToPane(peer, data, markEnter);
    }
  }

  /** Inserts text as if pasted (bracketed paste aware), without the safety prompts. */
  insertText(paneId: string, text: string): void {
    this.panes.get(paneId)?.term.paste(text);
  }

  // ---------------------------------------------------------------------------
  // Shell integration
  // ---------------------------------------------------------------------------

  private queueTitle(pane: PaneTerminal, title: string): void {
    if (pane.pendingDrains) return;
    (pane.pendingPresentation ??= {}).title = title;
    this.schedulePresentationFlush(pane);
  }

  private queueProgress(pane: PaneTerminal, progress: PaneRuntime['progress']): void {
    // The final write can still be queued when the exit message arrives.
    if (pane.pendingDrains || pane.exited) return;
    (pane.pendingPresentation ??= {}).progress = progress;
    this.schedulePresentationFlush(pane);
  }

  private queueSticky(pane: PaneTerminal): void {
    if (!pane.stickyListeners.size || pane.stickyDirty || pane.pendingDrains) return;
    pane.stickyDirty = true;
    this.schedulePresentationFlush(pane);
  }

  // Coalesce repeated OSC title/progress and scroll-driven sticky updates within
  // one xterm parse batch, flushing synchronously in onWriteParsed (or on the
  // microtask boundary for interactive scrolling and async parser handlers).
  private schedulePresentationFlush(pane: PaneTerminal): void {
    if (pane.presentationScheduled) return;
    pane.presentationScheduled = true;
    queueMicrotask(() => {
      pane.presentationScheduled = false;
      if (this.panes.get(pane.paneId) !== pane || pane.pendingDrains) return;
      this.flushPendingPresentation(pane);
      if (pane.stickyDirty) {
        pane.stickyDirty = false;
        this.updateSticky(pane);
      }
    });
  }

  // Only xterm's callback can retire its own barrier. A host loss or another
  // restart may invalidate the caller while old control sequences are still queued.
  private drainWrites(pane: PaneTerminal, done?: () => void): void {
    pane.pendingDrains++;
    pane.term.write('', () => {
      pane.pendingDrains--;
      done?.();
    });
  }

  private resetTerminal(pane: PaneTerminal): void {
    this.clearPendingPresentation(pane);
    pane.tracker.clear();
    this.clearFind(pane.paneId);
    pane.term.reset();
    this.updateSticky(pane);
    pane.win32 = false;
    pane.encoder.releaseAll();
  }

  private clearPendingPresentation(pane: PaneTerminal): void {
    pane.pendingPresentation = undefined;
    pane.stickyDirty = false;
  }

  // Observable shell events consume the current values before invoking their
  // hooks. Event fields win (in particular, exit always clears progress).
  private flushPendingPresentation(pane: PaneTerminal, patch?: Partial<PaneRuntime>): void {
    const pending = pane.pendingPresentation;
    pane.pendingPresentation = undefined;
    const update = pending && patch ? Object.assign(pending, patch) : pending ?? patch;
    if (update) patchRuntime(pane.paneId, update);
  }

  private setCwd(pane: PaneTerminal, cwd: string): void {
    if (pane.pendingDrains || pane.exited) return;
    const clean = cwd.trim();
    if (clean) {
      this.flushPendingPresentation(pane, { cwd: clean, integrated: true });
    }
  }

  private handleShellIntegration(pane: PaneTerminal, data: string): boolean {
    if (pane.pendingDrains || pane.exited) return true;
    if (data.length > 1 && data[1] !== ';') return true;
    if (data.startsWith('P;Cwd=')) {
      this.setCwd(pane, unescapeOsc633(data.slice(6)));
      return true;
    }
    const { tracker } = pane;
    const buffer = pane.term.buffer.active;
    // TUI markers in the alternate buffer do not belong to the outer shell.
    if (buffer.type !== 'normal') return true;

    switch (data[0]) {
      case 'A': {
        const current = tracker.current;
        const redraw = current && !current.command && !current.output && current.prompt.line === buffer.baseY + buffer.cursorY;
        // Some shells start the next prompt without emitting D.
        const closed = current && !current.end && !redraw ? tracker.endCurrent(Date.now()) : null;
        this.finishCommand(pane, closed, { integrated: true, inputSincePrompt: false, commandRunning: false, currentCommand: undefined });
        tracker.beginPrompt();
        break;
      }
      case 'C': {
        const now = Date.now();
        const record = tracker.beginOutput(now);
        this.flushPendingPresentation(pane, { commandRunning: true, commandStartedAt: now, currentCommand: record?.command });
        break;
      }
      case 'D': {
        const value = firstArgument(data);
        const record = tracker.endCurrent(Date.now(), value ? Number(value) : undefined);
        this.finishCommand(pane, record, { commandRunning: false, currentCommand: undefined });
        break;
      }
      case 'E':
        tracker.setCommand(unescapeOsc633(firstArgument(data)));
        break;
    }
    return true;
  }

  private finishCommand(pane: PaneTerminal, record: CommandRecord | null, patch: Partial<PaneRuntime>): void {
    if (!record || (!record.output && !record.command)) {
      this.flushPendingPresentation(pane, patch);
      return;
    }
    pane.tracker.decorateCommand(record, pane.host.isConnected);
    this.flushPendingPresentation(pane, {
      ...patch,
      lastCommand: {
        command: record.command,
        exitCode: record.exitCode,
        durationMs: record.startedAt && record.endedAt ? record.endedAt - record.startedAt : undefined,
        endedAt: record.endedAt ?? Date.now(),
      },
    });
    this.hooks.onCommandFinished(pane.paneId, record);
  }

  private handleOsc9(pane: PaneTerminal, data: string): boolean {
    if (pane.pendingDrains || pane.exited) return true;
    const [first, second, third] = data.split(';');
    if (first === '4') {
      const state = Number(second ?? 0) || 0;
      const value = Math.max(0, Math.min(100, Number(third ?? 0) || 0));
      this.queueProgress(pane, state === 0 ? undefined : { state, value });
      return true;
    }
    if (first === '9' && second) {
      this.setCwd(pane, data.slice(2).replace(/^"|"$/g, ''));
      return true;
    }
    if (/^\d+$/.test(first ?? '')) {
      // Other ConEmu sub-commands: ignore quietly.
      return true;
    }
    this.handleNotification(pane, 'Terminal notification', data);
    return true;
  }

  private handleNotification(pane: PaneTerminal, title: string, body: string): void {
    if (pane.pendingDrains || pane.exited) return;
    const visible = this.hooks.isPaneVisible(pane.paneId) && getState().flags.focused;
    this.flushPendingPresentation(pane, visible ? undefined : { bell: true });
    this.hooks.notify(pane.paneId, title, body);
  }

  private handleBell(pane: PaneTerminal): void {
    if (pane.pendingDrains || pane.exited) return;
    const { bell } = this.settings.terminal;
    const visible = this.hooks.isPaneVisible(pane.paneId) && getState().flags.focused;
    this.flushPendingPresentation(pane, visible ? undefined : { bell: true });
    if (bell.visual) {
      pane.bellListeners.forEach((listener) => listener());
    }
    if (bell.sound) {
      window.lookout.beep();
    }
    if (!visible && bell.taskbar) {
      window.lookout.flashFrame();
    }
  }

  private handleSelectionChange(pane: PaneTerminal): void {
    if (!this.settings.terminal.copyOnSelect || !pane.term.hasSelection()) {
      return;
    }
    if (pane.copyOnSelectTimer !== null) {
      window.clearTimeout(pane.copyOnSelectTimer);
    }
    pane.copyOnSelectTimer = window.setTimeout(() => {
      pane.copyOnSelectTimer = null;
      void this.copySelection(pane.paneId, false);
    }, 120);
  }

  // ---------------------------------------------------------------------------
  // Sessions
  // ---------------------------------------------------------------------------

  private listen(pane: PaneTerminal, sessionId: string): void {
    pane.stopListening?.();
    pane.sessionId = sessionId;
    const generation = pane.generation;
    pane.stopListening = this.host.listen(sessionId, {
      onData: (data, done) => {
        const replay = pane.replay;
        if (replay && replay.tailChars > 0) {
          replay.tailChars -= data.length;
          if (replay.tailChars <= 0) {
            pane.term.write(data, () => {
              this.finishReplay(pane, replay);
              done();
            });
            return;
          }
        }
        pane.term.write(data, done);
      },
      onUnicodeVersion: (version) => {
        // Keep the change behind bytes already queued in this xterm.
        pane.term.write('', () => {
          if (this.current(pane, generation)) this.loadUnicode(pane.term, version);
        });
      },
      onExit: (exitCode) => (this.current(pane, generation) ? this.handleExit(pane, exitCode) : undefined),
    });
  }

  private finishReplay(pane: PaneTerminal, replay: Replay): void {
    if (this.panes.get(pane.paneId) !== pane || pane.replay !== replay) return;
    // The host has already switched grids. Parse all new-size data queued
    // behind the tail at that size, even when the view has since unmounted.
    const { cols, rows } = replay.target;
    if (pane.term.cols !== cols || pane.term.rows !== rows) pane.term.resize(cols, rows);
    pane.lastSent = replay.target;
    pane.term.write('', () => {
      if (this.panes.get(pane.paneId) !== pane || pane.replay !== replay) return;
      pane.replay = undefined;
      this.layout(pane.paneId);
    });
  }

  private currentSize(pane: PaneTerminal): TerminalSize {
    if (pane.opened && pane.host.isConnected && pane.host.clientWidth > 0) {
      try {
        const dims = pane.fit.proposeDimensions();
        if (dims && dims.cols > 1 && dims.rows > 1) {
          return { cols: dims.cols, rows: dims.rows };
        }
      } catch {
        // fall through
      }
    }
    return pane.term.cols > 2 && pane.opened ? { cols: pane.term.cols, rows: pane.term.rows } : this.lastKnownSize;
  }

  private current(pane: PaneTerminal, generation: number): boolean {
    return this.panes.get(pane.paneId) === pane && pane.generation === generation;
  }

  async start(paneId: string, launch: LaunchSpec, profile?: ProfileDefinition, buffer?: Promise<string | null>): Promise<void> {
    const pane = this.ensure(paneId, profile);
    const reused = Boolean(pane.sessionId || pane.adopting || pane.generation > 0 || pane.exited);
    const generation = ++pane.generation;
    pane.profile = profile;
    pane.replay = undefined;
    pane.stopListening?.();
    pane.stopListening = undefined;
    pane.sessionId = pane.adopting = undefined;
    pane.win32 = false;
    pane.encoder.releaseAll();
    pane.exited = false;
    pane.startedAt = Date.now();
    this.clearPendingPresentation(pane);
    patchRuntime(paneId, {
      ...CLEAN_TRANSIENT_RUNTIME,
      status: 'starting',
      sessionId: undefined,
      ...(launch.cwd !== undefined ? { cwd: launch.cwd } : {}),
    });
    if (reused) {
      await new Promise<void>((resolve) => this.drainWrites(pane, resolve));
      if (!this.current(pane, generation)) return;
      this.resetTerminal(pane);
    }
    await this.startSession(pane, generation, launch, profile, buffer);
  }

  private async startSession(
    pane: PaneTerminal,
    generation: number,
    launch: LaunchSpec,
    profile?: ProfileDefinition,
    buffer?: Promise<string | null>,
  ): Promise<void> {
    const { paneId } = pane;
    pane.profile = profile;

    // Register the launch before the first await. A close or restart while
    // reading scrollback must never recreate a removed pane or start two PTYs.
    const restoredBuffer = buffer ? await buffer.catch(() => null) : null;
    if (!this.current(pane, generation)) return;
    if (restoredBuffer && !pane.opened && this.hooks.isPaneVisible(paneId)) {
      // Let React mount before parsing large histories. A hidden or stalled
      // view must never prevent a startup command from running.
      await new Promise<void>((resolve) => {
        const ready = () => {
          window.clearTimeout(timer);
          if (pane.firstFit === ready) pane.firstFit = undefined;
          resolve();
        };
        const timer = window.setTimeout(ready, 150);
        pane.firstFit = ready;
      });
      if (!this.current(pane, generation)) return;
    }
    const size = this.currentSize(pane);
    if (pane.term.cols !== size.cols || pane.term.rows !== size.rows) {
      pane.term.resize(size.cols, size.rows);
    }

    let spawnLaunch = launch;
    if (restoredBuffer) {
      // Write the previous session, then let ConPTY inherit the cursor so the new
      // shell continues right below it (like VS Code) instead of clearing it.
      let restoredText = `${restoredBuffer}\x1b[0m\r\n\x1b[2m\x1b[38;5;244m── restored · ${new Date().toLocaleString()} ──\x1b[0m\r\n`;
      await new Promise<void>((resolve) => pane.term.write(restoredText, resolve));
      if (!this.current(pane, generation)) return;
      // Measure actual wrapped rows, including wide glyphs and styled text.
      // A full screen of hard lines already anchors the cursor at any width.
      const history = pane.term.buffer.normal;
      let padding = history.cursorY + 1;
      for (let y = history.baseY + history.cursorY; y > 0 && padding; y--) {
        if (!history.getLine(y)?.isWrapped) padding--;
      }
      padding = Math.min(padding, this.settings.terminal.scrollback);
      if (padding || pane.term.cols !== size.cols || pane.term.rows !== size.rows) {
        // A mount may also have changed the grid during the first parse.
        // Replay at the final size and defer any further fits until binding.
        pane.restoringGrid = generation;
        this.resetTerminal(pane);
        restoredText = anchorHistory(restoredText, padding);
        await new Promise<void>((resolve) => pane.term.write(restoredText, resolve));
        if (!this.current(pane, generation)) return;
        pane.restoringGrid = undefined;
      }
      // The host mirror gets the identical text, so reattach snapshots match exactly.
      spawnLaunch = { ...launch, inheritCursor: true, restoredBuffer: restoredText };
      patchRuntime(paneId, { restored: true });
    }

    pane.startedAt = Date.now();
    // The first fit can run while xterm is parsing the restored buffer.
    // Use its actual grid so the mirror reports the same cursor to ConPTY.
    const creating = this.host.create(paneId, spawnLaunch, pane.term.cols, pane.term.rows, pane.sixel);
    pane.creating = creating;
    const result = await creating;
    if (pane.creating === creating) pane.creating = undefined;
    if (!this.current(pane, generation)) {
      if (result.ok) {
        this.host.kill(result.session.sessionId);
      }
      return;
    }

    if (!result.ok) {
      pane.term.write(`\r\n\x1b[31m✖ Could not start the shell:\x1b[0m ${result.error}\r\n\x1b[2mPress Enter to try again.\x1b[0m\r\n`);
      patchRuntime(paneId, { status: 'error', error: result.error });
      return;
    }

    if (result.session.unicodeVersion) this.loadUnicode(pane.term, result.session.unicodeVersion);
    this.bindSession(pane, result.session);
  }

  /** Attaches an existing host session (renderer reload, moved tab, handoff). */
  async adopt(
    paneId: string,
    sessionId: string,
    profile?: ProfileDefinition,
    previousSize?: TerminalSize,
  ): Promise<'attached' | 'missing' | 'cancelled'> {
    this.reserved.delete(paneId);
    const pane = this.ensure(paneId, profile);
    const generation = ++pane.generation;
    pane.adopting = sessionId;
    pane.profile = profile;
    // Do not reflow hidden scrollback to an arbitrary default size. The
    // first mounted view will fit it to the real container.
    const size = !pane.opened && previousSize ? previousSize : this.currentSize(pane);
    const result = await this.host.attach(sessionId, paneId, size.cols, size.rows, pane.sixel);
    if (!this.current(pane, generation)) return 'cancelled';
    if (!result.ok && result.unconfirmed) {
      // Ownership may have transferred even if the snapshot timed out.
      // Retain its id for a subsequent close, explicit restart or tear-off.
      patchRuntime(paneId, { status: 'error', error: result.error });
      return 'cancelled';
    }
    pane.adopting = undefined;
    if (!result.ok) return 'missing';

    const { session, snapshot, tailChars, target } = result;
    const reused = Boolean(pane.sessionId || generation > 1);
    const replay = { tailChars, target };
    pane.replay = replay;
    const reset = () => {
      if (!this.current(pane, generation)) return;
      this.resetTerminal(pane);
      pane.term.resize(session.cols, session.rows);
      if (session.unicodeVersion) this.loadUnicode(pane.term, session.unicodeVersion);
      pane.win32 = !pane.exited && Boolean(session.win32Input);
    };
    // Reset after any writes still queued on a reused xterm. Bind immediately
    // so the ordered tail cannot arrive while the listener is absent.
    if (reused) {
      this.clearPendingPresentation(pane);
      pane.win32 = false;
      pane.encoder.releaseAll();
      this.drainWrites(pane, reset);
    } else {
      reset();
    }
    this.bindSession(pane, session, !reused, reused);
    pane.term.write(snapshot, tailChars ? undefined : () => this.finishReplay(pane, replay));
    // The host still sends buffered data and then exit, even if the shell
    // exited during the snapshot. Stay subscribed until that ordered exit.
    return 'attached';
  }

  private bindSession(pane: PaneTerminal, session: SessionInfo, preserveCwd = false, resetTransient = false): void {
    pane.exited = false;
    pane.startedAt = Date.now();
    this.listen(pane, session.sessionId);
    pane.lastSent = { cols: session.cols, rows: session.rows };
    patchRuntime(pane.paneId, {
      ...(resetTransient ? CLEAN_TRANSIENT_RUNTIME : {}),
      sessionId: session.sessionId,
      status: 'running',
      error: undefined,
      exitCode: undefined,
      shellKind: session.shellKind,
      integrated: session.integrated,
      cwd: preserveCwd ? (getState().runtime[pane.paneId]?.cwd ?? (session.cwd || undefined)) : (session.cwd || undefined),
      kind: session.kind,
    });
    this.layout(pane.paneId, getState().runtime[pane.paneId]?.restored ? 'commit' : 'fit');
  }

  private handleExit(pane: PaneTerminal, exitCode: number): 'retain' | void {
    if (pane.exited) {
      return;
    }
    pane.exited = true;
    const sessionId = pane.sessionId;
    pane.stopListening?.();
    pane.stopListening = undefined;
    pane.sessionId = undefined;
    pane.win32 = false;
    pane.encoder.releaseAll();

    const runtime = getState().runtime[pane.paneId];
    const policy = pane.profile?.closeOnExit ?? this.settings.terminal.closeOnExit;
    const close = policy === 'always' || (policy === 'graceful' && exitCode === 0) || runtime?.kind === 'handoff';
    // A pane kept open on exit still owns the mirror. Reuse the regular
    // attach path for reload and tear-off, without copying VT through main.
    if (!close && sessionId) this.reserve(pane.paneId, sessionId);
    this.flushPendingPresentation(pane, {
      status: 'exited',
      exitCode,
      sessionId: undefined,
      commandRunning: false,
      currentCommand: undefined,
      commandStartedAt: undefined,
      inputSincePrompt: false,
      progress: undefined,
    });

    if (close) {
      this.hooks.closePane(pane.paneId);
      return;
    }

    pane.term.write(
      `\r\n\x1b[2m\x1b[38;5;244m[process exited with code ${exitCode}${exitCode > 255 ? ` (0x${exitCode.toString(16)})` : ''}]  Press Enter to restart.\x1b[0m\r\n`,
    );
    return 'retain';
  }

  async showStoppedShell(paneId: string, profile: ProfileDefinition, buffer?: Promise<string | null>): Promise<void> {
    const pane = this.ensure(paneId, profile);
    const generation = ++pane.generation;
    pane.replay = undefined;
    pane.stopListening?.();
    pane.stopListening = undefined;
    pane.sessionId = pane.adopting = undefined;
    pane.win32 = false;
    pane.encoder.releaseAll();
    pane.exited = true;
    this.clearPendingPresentation(pane);
    if (generation > 1) this.drainWrites(pane);
    patchRuntime(paneId, {
      status: 'exited',
      sessionId: undefined,
      progress: undefined,
      commandRunning: false,
      currentCommand: undefined,
      commandStartedAt: undefined,
      inputSincePrompt: false,
    });
    const history = buffer ? await buffer.catch(() => null) : null;
    if (!this.current(pane, generation)) return;
    if (history) {
      pane.term.write(history);
      patchRuntime(paneId, { restored: true });
    }
    pane.term.write('\r\n\x1b[2m[The original shell is no longer available.] Press Enter to restart.\x1b[0m\r\n');
  }

  /** Drop all references to the old host, publishing one runtime update. */
  hostRestarted(): void {
    const runtime = { ...getState().runtime };
    let changed = false;
    for (const pane of this.panes.values()) {
      const previous = runtime[pane.paneId];
      if (!previous || (!pane.sessionId && !pane.adopting && previous.status !== 'starting')) continue;
      pane.generation++;
      pane.replay = undefined;
      pane.stopListening?.();
      pane.stopListening = undefined;
      pane.sessionId = pane.adopting = undefined;
      pane.win32 = false;
      pane.encoder.releaseAll();
      pane.exited = true;
      this.clearPendingPresentation(pane);
      this.drainWrites(pane);
      runtime[pane.paneId] = {
        ...previous, status: 'exited', exitCode: -1, sessionId: undefined, error: undefined, progress: undefined,
        commandRunning: false, currentCommand: undefined, commandStartedAt: undefined, inputSincePrompt: false,
      };
      changed = true;
    }
    for (const id of this.reserved.keys()) {
      if (!runtime[id] || runtime[id].status === 'exited') continue;
      runtime[id] = {
        ...runtime[id], status: 'exited', exitCode: -1, sessionId: undefined, error: undefined, progress: undefined,
        commandRunning: false, currentCommand: undefined, commandStartedAt: undefined, inputSincePrompt: false,
      };
      changed = true;
    }
    this.reserved.clear();
    if (changed) setState({ runtime });
  }

  async restart(paneId: string, launch: LaunchSpec, profile?: ProfileDefinition): Promise<void> {
    const pane = this.ensure(paneId, profile);
    const generation = ++pane.generation;
    const sessionId = this.sessionIdOf(paneId);
    this.reserved.delete(paneId);
    pane.replay = undefined;
    pane.stopListening?.();
    pane.stopListening = undefined;
    pane.sessionId = pane.adopting = undefined;
    pane.win32 = false;
    pane.encoder.releaseAll();
    pane.exited = false;
    pane.startedAt = Date.now();
    if (sessionId) this.host.kill(sessionId);
    this.clearPendingPresentation(pane);
    patchRuntime(paneId, {
      ...CLEAN_TRANSIENT_RUNTIME,
      status: 'starting',
      sessionId: undefined,
      ...(launch.cwd !== undefined ? { cwd: launch.cwd } : {}),
    });
    // xterm reset() is synchronous. Drain previously queued writes first so
    // old scrollback and control sequences cannot bleed into the new session.
    await new Promise<void>((resolve) => this.drainWrites(pane, resolve));
    if (!this.current(pane, generation)) return;
    this.resetTerminal(pane);
    await this.startSession(pane, generation, launch, profile);
  }

  /** Kills the pane's session and disposes its terminal. */
  destroy(paneId: string, killSession = true): void {
    const sessionId = this.sessionIdOf(paneId);
    this.reserved.delete(paneId);
    if (killSession && sessionId) this.host.kill(sessionId);
    const pane = this.panes.get(paneId);
    if (!pane) return;
    pane.firstFit?.();
    this.cancelFindTimer(pane);
    if (pane.resizeTimer !== null) window.clearTimeout(pane.resizeTimer);
    if (pane.copyOnSelectTimer !== null) window.clearTimeout(pane.copyOnSelectTimer);
    this.clearPendingPresentation(pane);
    pane.stickyListeners.clear();
    pane.stopListening?.();
    pane.disposables.forEach((disposable) => {
      try {
        disposable.dispose();
      } catch {
        // ignore
      }
    });
    pane.tracker.clear();
    if (pane.opened) pane.term.blur();
    this.clearWebglTimers(pane);
    // Terminal.dispose owns its addons. Disposing WebGL first would build a
    // replacement DOM renderer just to tear it down again.
    if (pane.webgl) {
      this.webglCount--;
      pane.webgl = null;
    }
    pane.term.dispose();
    pane.host.remove();
    this.panes.delete(paneId);
  }

  sessionIdOf(paneId: string): string | null | undefined {
    const pane = this.panes.get(paneId);
    return pane?.sessionId ?? pane?.adopting ?? this.reserved.get(paneId);
  }

  // ---------------------------------------------------------------------------
  // View attachment, sizing, rendering
  // ---------------------------------------------------------------------------

  attach(paneId: string, container: HTMLElement): void {
    const pane = this.panes.get(paneId);
    if (!pane) {
      return;
    }

    if (pane.host.parentElement !== container) {
      container.appendChild(pane.host);
    }

    if (!pane.opened) {
      pane.opened = true;
      this.registerFileLinks(pane);
      pane.term.open(pane.host);
      // Focus moving to a dialog or the palette mid-chord (Ctrl+V → paste dialog) means the
      // modifier's key-up never reaches xterm; release held keys whenever the terminal loses focus.
      pane.term.textarea?.addEventListener('blur', () => this.releaseKeys(pane));
      pane.host.addEventListener('contextmenu', (event) => this.handleContextMenu(pane, event));
      pane.host.addEventListener('auxclick', (event) => {
        if (event.button === 1 && this.settings.terminal.middleClickPaste) {
          event.preventDefault();
          void this.paste(paneId);
        }
      });
    }

    pane.tracker.materializeDecorations();
    this.enableWebgl(pane);
    this.layout(paneId);
    pane.term.refresh(0, Math.max(0, pane.term.rows - 1));
  }

  detach(paneId: string): void {
    const pane = this.panes.get(paneId);
    if (!pane) {
      return;
    }
    // Blur *before* removing the host. xterm's WebGL cursor blink timer
    // otherwise keeps the old renderer and its canvases alive after disposal.
    pane.term.blur();
    pane.host.remove();
    this.clearWebglTimers(pane);
    if (pane.webgl) {
      this.idleWebgl.set(pane, window.setTimeout(() => this.releaseWebgl(pane), IDLE_WEBGL_MS));
    }
  }

  private clearWebglTimers(pane: PaneTerminal): void {
    window.clearTimeout(pane.webglRetry);
    pane.webglRetry = undefined;
    window.clearTimeout(this.idleWebgl.get(pane));
    this.idleWebgl.delete(pane);
  }

  private enableWebgl(pane: PaneTerminal, immediate = false): void {
    this.clearWebglTimers(pane);
    if (pane.webgl || !pane.opened || !pane.host.isConnected || this.settings.terminal.gpuAcceleration === 'off') return;
    // While cycling through more tabs than fit in the cache, let xterm use
    // its DOM renderer until the user stops on a pane. Keep visible splits.
    if (this.webglCount >= WARM_WEBGL_CONTEXTS && this.idleWebgl.size) {
      if (!immediate) {
        pane.webglRetry = window.setTimeout(() => this.enableWebgl(pane, true), 120);
        return;
      }
      const oldest = this.idleWebgl.keys().next().value;
      if (oldest) this.releaseWebgl(oldest);
    }
    if (this.webglCount >= MAX_WEBGL_CONTEXTS) return;

    let addon: WebglAddon | undefined;
    try {
      addon = new WebglAddon();
      addon.onContextLoss(() => {
        if (pane.webgl !== addon) return;
        this.releaseWebgl(pane);
        // GPU reset / driver update / sleep: retry if still visible.
        if (pane.host.isConnected) {
          pane.webglRetry = window.setTimeout(() => this.enableWebgl(pane), 1500);
        }
      });
      pane.term.loadAddon(addon);
      pane.webgl = addon;
      this.webglCount++;
    } catch {
      // xterm registers the addon before activation can fail.
      addon?.dispose();
    }
  }

  private releaseWebgl(pane: PaneTerminal): void {
    this.clearWebglTimers(pane);
    if (!pane.webgl) return;
    const focused = pane.term.textarea && pane.term.textarea === document.activeElement;
    if (focused) pane.term.blur();
    try {
      pane.webgl.dispose();
    } catch {
      // The GPU may already be gone.
    }
    pane.webgl = null;
    this.webglCount--;
    if (focused) pane.term.focus();
  }

  /** Measure a pane and fit its terminal. During a divider drag the badge
   * previews the grid even when reflow must wait until pointer release. */
  layout(paneId: string, mode: 'fit' | 'preview' | 'commit' = 'fit'): TerminalSize | undefined {
    const pane = this.panes.get(paneId);
    if (!pane || pane.replay || pane.restoringGrid === pane.generation || !pane.opened ||
        !pane.host.isConnected || pane.host.clientWidth < 10 || pane.host.clientHeight < 10) {
      return;
    }

    let dims: TerminalSize | undefined;
    try {
      dims = pane.fit.proposeDimensions();
    } catch {
      return;
    }
    if (!dims || dims.cols < 2 || dims.rows < 1 || !Number.isFinite(dims.cols) || !Number.isFinite(dims.rows)) {
      return;
    }

    const history = pane.term.buffer.normal;
    const longHistory = history.length > 200;
    if (mode === 'preview' && dims.cols !== pane.term.cols) {
      // Narrowing can wrap old rows past the scrollback limit. Widening
      // again won't get them back, even if the final grid fits every row.
      // xterm resizes the normal buffer even on the alternate screen.
      const mayTrim = history.baseY > 0 &&
        history.length * Math.ceil(pane.term.cols / dims.cols) > this.settings.terminal.scrollback + dims.rows;
      if (longHistory || mayTrim) return dims;
    }
    if (dims.cols !== pane.term.cols || dims.rows !== pane.term.rows) {
      pane.term.resize(dims.cols, dims.rows);
    }
    this.lastKnownSize = dims;
    pane.firstFit?.();

    if (!pane.sessionId) return dims;

    const rowsOnly = dims.cols === pane.lastSent.cols;
    if (pane.resizeTimer !== null) {
      window.clearTimeout(pane.resizeTimer);
    }
    const generation = pane.generation;
    const send = () => {
      pane.resizeTimer = null;
      if (!pane.sessionId || pane.generation !== generation || pane.replay) {
        return;
      }
      const { cols, rows } = pane.term;
      if (cols === pane.lastSent.cols && rows === pane.lastSent.rows) {
        return;
      }
      pane.lastSent = { cols, rows };
      this.host.resize(pane.sessionId, cols, rows);
    };

    // Coalesce width changes during OS window resizing. The divider's
    // release already represents the final size and can go straight through.
    if (rowsOnly || mode === 'commit') send();
    else pane.resizeTimer = window.setTimeout(send, longHistory ? 100 : 30);
    return dims;
  }

  focus(paneId: string): void {
    const pane = this.panes.get(paneId);
    pane?.term.focus();
  }

  blurAll(): void {
    for (const pane of this.panes.values()) {
      this.releaseKeys(pane);
    }
  }

  /** Sends key-ups for everything still held, so no modifier sticks once focus leaves the terminal. */
  private releaseKeys(pane: PaneTerminal): void {
    if (!pane.win32) {
      return;
    }
    const release = pane.encoder.releaseAll();
    if (release && pane.sessionId) {
      this.host.input(pane.sessionId, release);
    }
  }

  // ---------------------------------------------------------------------------
  // Settings
  // ---------------------------------------------------------------------------

  applySettings(settings: LookoutSettings, profileOf: (paneId: string) => ProfileDefinition | undefined): void {
    const previous = this.settings?.terminal;
    this.settings = settings;
    const appTheme = resolveAppTheme(settings);
    const gpuChanged = previous?.gpuAcceleration !== settings.terminal.gpuAcceleration;
    for (const pane of this.panes.values()) {
      pane.profile = profileOf(pane.paneId) ?? pane.profile;
      const next = this.displayOptions(pane.profile, pane.fontDelta, appTheme);
      const active = pane.term.options;
      let layout = false;
      for (const key of Object.keys(next) as Array<keyof ITerminalOptions>) {
        if (next[key] === active[key]) continue;
        // Settings arrive via IPC, so even an unchanged custom scheme can
        // have new object identity. Reapplying it rebuilds xterm's palette.
        if (key === 'theme' && sameTheme(active.theme, next.theme)) continue;
        if (key === 'scrollback' && pane.search) this.clearFind(pane.paneId);
        pane.term.options = { [key]: next[key] };
        if (LAYOUT_OPTIONS.has(key)) layout = true;
      }
      // Running sessions receive ordered width changes on their output port.
      if (!pane.sessionId && previous?.unicodeVersion !== settings.terminal.unicodeVersion) this.loadUnicode(pane.term);
      if (gpuChanged) {
        if (settings.terminal.gpuAcceleration === 'off') this.releaseWebgl(pane);
        else if (pane.host.isConnected) this.enableWebgl(pane);
      }
      if (layout || gpuChanged) this.layout(pane.paneId);
    }
  }

  changeFontSize(paneId: string, delta: number | 'reset'): void {
    const pane = this.panes.get(paneId);
    if (!pane) {
      return;
    }
    pane.fontDelta = delta === 'reset' ? 0 : Math.max(-6, Math.min(40, pane.fontDelta + delta));
    const font = { ...this.settings.font, ...pane.profile?.font };
    const size = Math.max(6, Math.min(72, font.size + pane.fontDelta));
    if (pane.term.options.fontSize === size) return;
    pane.term.options.fontSize = size;
    this.layout(paneId);
  }

  // ---------------------------------------------------------------------------
  // Clipboard
  // ---------------------------------------------------------------------------

  hasSelection(paneId: string): boolean {
    return Boolean(this.panes.get(paneId)?.term.hasSelection());
  }

  async copySelection(paneId: string, clear = true): Promise<boolean> {
    const pane = this.panes.get(paneId);
    if (!pane || !pane.term.hasSelection()) {
      return false;
    }

    const text = formatCopiedText(pane.term.getSelection(), this.settings.terminal.trimTrailingWhitespace);

    try {
      if (this.settings.terminal.copyFormatting && typeof ClipboardItem !== 'undefined') {
        const html = this.ensureSerialize(pane).serializeAsHTML({ onlySelection: true, includeGlobalBackground: true });
        await navigator.clipboard.write([
          new ClipboardItem({
            'text/plain': new Blob([text], { type: 'text/plain' }),
            'text/html': new Blob([html], { type: 'text/html' }),
          }),
        ]);
      } else {
        await navigator.clipboard.writeText(text);
      }
    } catch {
      return false;
    }

    if (clear) {
      pane.term.clearSelection();
    }
    return true;
  }

  async paste(paneId: string, provided?: string): Promise<void> {
    const pane = this.panes.get(paneId);
    if (!pane) {
      return;
    }

    let text = provided;
    if (text === undefined) {
      try {
        text = await navigator.clipboard.readText();
      } catch {
        text = '';
      }
    }

    if (!text) {
      // No text (e.g. an image): forward a literal Ctrl+V so TUIs can read the clipboard themselves.
      this.sendInput(paneId, '\x16', true);
      return;
    }

    // Strip escape sequences so a paste can never inject terminal control codes.
    let safe = text.replace(ESCAPE_CHARS, '');
    const large = exceedsPasteLimit(safe, this.settings.terminal.warnLargePasteBytes);
    const needsMultilineWarning = this.settings.terminal.warnMultilinePaste && !pane.term.modes.bracketedPasteMode && isMultilinePaste(safe);

    if (needsMultilineWarning || large) {
      const confirmed = await this.hooks.confirmPaste(paneId, safe, needsMultilineWarning && large ? 'both' : large ? 'large' : 'multiline');
      if (confirmed === null) {
        return;
      }
      safe = confirmed;
    }

    pane.term.paste(preparePaste(safe, this.settings.terminal.autoSubmitSingleLinePaste));
    pane.term.focus();
  }

  selectAll(paneId: string): void {
    this.panes.get(paneId)?.term.selectAll();
  }

  clear(paneId: string): void {
    const pane = this.panes.get(paneId);
    if (!pane) {
      return;
    }
    this.clearFind(paneId);
    pane.term.clear();
    pane.tracker.maintain();
    // Ask the shell to redraw its prompt (Ctrl+L) when nothing is running.
    const runtime = getState().runtime[paneId];
    if (pane.sessionId && runtime && !runtime.commandRunning && pane.term.buffer.active.type === 'normal') {
      this.host.input(pane.sessionId, pane.win32 ? '\x1b[76;38;12;1;8;1_\x1b[76;38;12;0;8;1_' : '\x0c');
    }
  }

  private handleContextMenu(pane: PaneTerminal, event: MouseEvent): void {
    event.preventDefault();
    const mouseApp = pane.term.modes.mouseTrackingMode !== 'none';
    if (event.shiftKey || this.settings.terminal.rightClick === 'menu') {
      this.hooks.openContextMenu(pane.paneId, event.clientX, event.clientY);
      return;
    }
    if (mouseApp) {
      return;
    }
    if (pane.term.hasSelection()) {
      void this.copySelection(pane.paneId);
    } else {
      void this.paste(pane.paneId);
    }
  }

  // ---------------------------------------------------------------------------
  // Scrolling & command navigation
  // ---------------------------------------------------------------------------

  scroll(paneId: string, kind: 'lineUp' | 'lineDown' | 'pageUp' | 'pageDown' | 'top' | 'bottom'): void {
    const term = this.panes.get(paneId)?.term;
    if (!term) {
      return;
    }
    switch (kind) {
      case 'lineUp':
        term.scrollLines(-1);
        break;
      case 'lineDown':
        term.scrollLines(1);
        break;
      case 'pageUp':
        term.scrollPages(-1);
        break;
      case 'pageDown':
        term.scrollPages(1);
        break;
      case 'top':
        term.scrollToTop();
        break;
      case 'bottom':
        term.scrollToBottom();
        break;
    }
  }

  /** Jumps to the previous/next command prompt. Returns false when unavailable (lets the key through). */
  jumpToCommand(paneId: string, direction: -1 | 1): boolean {
    const pane = this.panes.get(paneId);
    if (!pane || pane.term.buffer.active.type !== 'normal') {
      return false;
    }

    const { hasCommands, targetLine } = pane.tracker.findJumpTarget(pane.term.buffer.active.viewportY, direction);
    if (!hasCommands) return false;
    if (targetLine !== undefined) pane.term.scrollToLine(targetLine);
    else if (direction > 0) pane.term.scrollToBottom();
    return true;
  }

  outputOf(paneId: string, record?: CommandRecord, newline: '\n' | '\r\n' = '\n'): string | null {
    const pane = this.panes.get(paneId);
    if (!pane) {
      return null;
    }
    const target = record ?? pane.tracker.lastCompleted();
    if (!target?.output || !target.end || target.output.line < 0 || target.end.line < 0 || pane.term.buffer.active.type !== 'normal') {
      return null;
    }

    const buffer = pane.term.buffer.active;
    const start = target.output.line;
    const end = target.end.line;
    const chunks: string[] = [];
    let current = start < end ? buffer.getLine(start) : undefined;
    for (let line = start; line < end; line += 1) {
      const next = buffer.getLine(line + 1);
      if (current) {
        chunks.push(current.translateToString(!next?.isWrapped));
        if (!next?.isWrapped) chunks.push(newline);
      }
      current = next;
    }
    while (chunks.length && (chunks.at(-1) === newline || chunks.at(-1) === '')) chunks.pop();
    return chunks.join('');
  }

  async copyLastOutput(paneId: string): Promise<boolean> {
    const output = this.outputOf(paneId, undefined, '\r\n');
    if (output === null) {
      return false;
    }
    await navigator.clipboard.writeText(output);
    return true;
  }

  selectLastOutput(paneId: string): boolean {
    const pane = this.panes.get(paneId);
    const record = pane?.tracker.lastCompleted();
    if (!pane || !record?.output || !record.end || pane.term.buffer.active.type !== 'normal') {
      return false;
    }
    pane.term.selectLines(record.output.line, Math.max(record.output.line, record.end.line - 1));
    return true;
  }

  private updateSticky(pane: PaneTerminal): void {
    if (!pane.stickyListeners.size) {
      return;
    }

    const buffer = pane.term.buffer.active;
    const sticky = buffer.type === 'normal' && buffer.viewportY < buffer.baseY
      ? pane.tracker.findSticky(buffer.viewportY)
      : null;
    const last = pane.lastSticky;
    if (last === sticky || (last && sticky && last.promptLine === sticky.promptLine && last.command === sticky.command
      && last.exitCode === sticky.exitCode && last.running === sticky.running)) return;
    pane.lastSticky = sticky;
    pane.stickyListeners.forEach((listener) => listener(sticky));
  }

  onSticky(paneId: string, listener: (sticky: StickyCommand | null) => void): () => void {
    const pane = this.panes.get(paneId);
    if (!pane) {
      return () => {};
    }
    // A remounted pane may still be scrolled to exactly the same command.
    if (!pane.stickyListeners.size) pane.lastSticky = null;
    pane.stickyListeners.add(listener);
    if (pane.stickyListeners.size === 1) {
      pane.stickyDirty = false;
      this.updateSticky(pane);
    } else {
      listener(pane.lastSticky);
    }
    return () => pane.stickyListeners.delete(listener);
  }

  onBellFlash(paneId: string, listener: () => void): () => void {
    const pane = this.panes.get(paneId);
    if (!pane) {
      return () => {};
    }
    pane.bellListeners.add(listener);
    return () => pane.bellListeners.delete(listener);
  }

  scrollToLine(paneId: string, line: number): void {
    this.panes.get(paneId)?.term.scrollToLine(line);
  }

  // ---------------------------------------------------------------------------
  // Find
  // ---------------------------------------------------------------------------

  private cancelFindTimer(pane: PaneTerminal): void {
    if (pane.pendingFind === undefined) return;
    window.clearTimeout(pane.pendingFind);
    pane.pendingFind = undefined;
  }

  /** Avoid scanning a large history once for every intermediate keystroke. */
  findAsYouType(paneId: string, query: string, options: FindOptions): void {
    const pane = this.panes.get(paneId);
    if (!pane) return;
    if (!query || pane.term.buffer.active.length <= 5000) {
      this.find(paneId, query, options, 1, true);
      return;
    }
    this.cancelFindTimer(pane);
    pane.pendingFind = window.setTimeout(() => this.find(paneId, query, options, 1, true), 40);
    pane.findListeners.forEach((listener) => listener({ resultIndex: -1, resultCount: 0, pending: true }));
  }

  find(paneId: string, query: string, options: FindOptions, direction: 1 | -1, incremental = false): boolean {
    const pane = this.panes.get(paneId);
    if (!pane) {
      return false;
    }
    this.cancelFindTimer(pane);
    if (!query) {
      this.clearFind(paneId);
      return false;
    }

    const searchOptions: ISearchOptions = {
      ...options,
      incremental,
      decorations: {
        matchBackground: '#f0883e33',
        matchBorder: '#f0883e66',
        matchOverviewRuler: '#f0883e99',
        activeMatchBackground: '#f0883e88',
        activeMatchBorder: '#f0883e',
        activeMatchColorOverviewRuler: '#f0883e',
      },
    };
    try {
      const search = this.ensureSearch(pane, options);
      return direction > 0 ? search.findNext(query, searchOptions) : search.findPrevious(query, searchOptions);
    } catch {
      this.clearFind(paneId); // Invalid regex, including incomplete input.
      return false;
    }
  }

  clearFind(paneId: string): void {
    const pane = this.panes.get(paneId);
    if (!pane) return;
    this.cancelFindTimer(pane);
    if (pane.search) {
      const { addon, selection } = pane.search;
      pane.search = undefined;
      // clearDecorations alone leaves the 200 ms refresh timer running.
      addon.dispose();
      const current = pane.term.getSelectionPosition();
      if (selection && current && selection.start.x === current.start.x && selection.start.y === current.start.y
        && selection.end.x === current.end.x && selection.end.y === current.end.y) pane.term.clearSelection();
    }
    pane.findListeners.forEach((listener) => listener({ resultIndex: -1, resultCount: 0 }));
  }

  onFindResults(paneId: string, listener: (state: FindState) => void): () => void {
    const pane = this.panes.get(paneId);
    if (!pane) {
      return () => {};
    }
    pane.findListeners.add(listener);
    // A full reset or alternate-screen switch replaces the search buffer.
    const changed = pane.term.buffer.onBufferChange(() => {
      if (pane.search || pane.pendingFind !== undefined) this.clearFind(paneId);
    });
    return () => {
      changed.dispose();
      if (pane.findListeners.delete(listener) && !pane.findListeners.size && this.panes.get(paneId) === pane) this.clearFind(paneId);
    };
  }

  /** Serialized screen + scrollback, e.g. for "duplicate tab". */
  snapshot(paneId: string): string {
    const pane = this.panes.get(paneId);
    return pane ? this.ensureSerialize(pane).serialize({ scrollback: 2000 }) : '';
  }

  /** Plain text of the whole buffer (used by automated UI tests). */
  bufferText(paneId: string): string {
    const term = this.panes.get(paneId)?.term;
    if (!term) {
      return '';
    }
    const buffer = term.buffer.active;
    const lines: string[] = [];
    for (let index = 0; index < buffer.length; index += 1) {
      lines.push(buffer.getLine(index)?.translateToString(true) ?? '');
    }
    return lines.join('\n');
  }

  debugInfo(paneId: string): { win32: boolean; sessionId?: string; commands: number; webgl: boolean; cols: number; rows: number; bracketedPaste: boolean } | null {
    const pane = this.panes.get(paneId);
    return pane
      ? {
          win32: pane.win32,
          sessionId: pane.sessionId,
          commands: pane.tracker.count,
          webgl: Boolean(pane.webgl),
          cols: pane.term.cols,
          rows: pane.term.rows,
          bracketedPaste: pane.term.modes.bracketedPasteMode,
        }
      : null;
  }
}

export function formatDuration(ms: number): string {
  if (ms < 1000) {
    return `${ms} ms`;
  }
  const seconds = ms / 1000;
  if (seconds < 60) {
    return `${seconds.toFixed(seconds < 10 ? 1 : 0)} s`;
  }
  const minutes = Math.floor(seconds / 60);
  const rest = Math.round(seconds % 60);
  if (minutes < 60) {
    return `${minutes}m ${rest}s`;
  }
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

export const terminals = new TerminalManager();

export function initRuntime(paneId: string, kind: 'shell' | 'handoff' = 'shell', patch: Partial<PaneRuntime> = {}): void {
  setState((state) => (state.runtime[paneId] ? state : { runtime: { ...state.runtime, [paneId]: { ...createRuntime(kind), ...patch } } }));
}
