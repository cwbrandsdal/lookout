// Message protocol of the pty host (an Electron utilityProcess that owns every
// shell). Renderers talk to it over a dedicated MessagePort per window; the
// main process talks to it over `process.parentPort`.
//
// Ownership: every session belongs to a window id. A session created over a
// window's port is owned by that window. Main transfers ownership before
// disconnecting a source window. The destination attaches over its own port.
// Sessions survive renderer reloads. A natural exit remains available for
// reattachment until acknowledged. Panes left open on exit retain their
// mirror until the pane is closed or restarted.
//
// Flow control: the host counts characters sent to the owner that the owner
// has not yet acknowledged. The renderer acks after xterm has parsed the data
// (`terminal.write(data, callback)`). Above FLOW_HIGH_WATERMARK the pty is
// paused; it resumes below FLOW_LOW_WATERMARK. Allow three 64 KiB batches
// in flight before pausing.

import type { ShellKind, UnicodeVersion } from './settings';

export const FLOW_HIGH_WATERMARK = 3 * 64 * 1024;
export const FLOW_LOW_WATERMARK = 5_000;
export const FLOW_ACK_BATCH = 5_000;
/** Allow healthy panes to finish saving even when a sibling parser stalls. */
export const SERIALIZE_TIMEOUT_MS = 3_500;

// ConPTY can block on DA1 even while a window is reloading or moving.
// Only the host responds to primary/secondary device attributes and status
// reports. The renderer still handles display-specific requests itself.
export const HOST_DEVICE_QUERIES = [
  { final: 'c' }, { prefix: '>', final: 'c' }, { final: 'n' }, { prefix: '?', final: 'n' },
] as const;

export interface LaunchSpec {
  profileId: string;
  /** Full Windows command line; %VAR% expanded by the host. */
  commandline: string;
  startupCommand?: string;
  /** Requested working directory; the host validates it and falls back to the user's home. */
  cwd?: string;
  /** Extra environment (profile env); merged over a freshly read system/user environment. */
  env?: Record<string, string>;
  shellIntegration: boolean;
  /**
   * Start ConPTY at the terminal's current cursor position instead of a blank
   * screen (used after restoring scrollback, so the new shell continues below it).
   */
  inheritCursor?: boolean;
  /** Restored scrollback the renderer already shows; written to the host's mirror so later snapshots include it. */
  restoredBuffer?: string;
  /** Part of paced session restoration; allows reusing a recent fallback registry read without caching interactive launches. */
  restored?: boolean;
}

export interface TerminalSize {
  cols: number;
  rows: number;
}

export interface SessionInfo extends TerminalSize {
  sessionId: string;
  paneId: string | null;
  kind: 'shell' | 'handoff';
  pid: number;
  shellKind: ShellKind;
  integrated: boolean;
  /** Launch directory (the renderer tracks the live cwd via shell integration). */
  cwd: string;
  title?: string;
  commandLine?: string;
  createdAt: string;
  win32Input?: boolean;
  unicodeVersion?: UnicodeVersion;
  exited: boolean;
  exitCode?: number;
}

export interface AttachSnapshot {
  /** Snapshot and `tailChars` UTF-16 units of live data use this session's original grid. */
  session: SessionInfo;
  snapshot: string;
  tailChars: number;
  /** Grid for the rest of the stream, even if the pane becomes hidden during replay. */
  target: TerminalSize;
}

// ---- Renderer -> host -------------------------------------------------------

export type RendererToHost =
  | { type: 'create'; requestId: string; paneId: string; launch: LaunchSpec; cols: number; rows: number; sixel?: boolean }
  | { type: 'attach'; requestId: string; sessionId: string; paneId: string; cols: number; rows: number; sixel?: boolean }
  | { type: 'input'; sessionId: string; data: string }
  | { type: 'resize'; sessionId: string; cols: number; rows: number }
  | { type: 'ack'; sessionId: string; stream: number; chars: number }
  | { type: 'exit-ack'; sessionId: string; stream: number }
  | { type: 'kill'; sessionId: string }
  | { type: 'list'; requestId: string };

// ---- Host -> renderer -------------------------------------------------------

export type HostToRenderer =
  | { type: 'create-result'; requestId: string; ok: true; session: SessionInfo }
  | { type: 'create-result'; requestId: string; ok: false; error: string }
  | ({ type: 'attach-result'; requestId: string; ok: true } & AttachSnapshot)
  | { type: 'attach-result'; requestId: string; ok: false; error: string; unconfirmed?: boolean }
  /** A fresh stream number invalidates late ACKs, even on a reused port. */
  | { type: 'data'; sessionId: string; stream: number; data: string }
  /** Ordered between output batches so both parsers change character widths at the same byte. */
  | { type: 'unicode'; sessionId: string; version: UnicodeVersion }
  | { type: 'exit'; sessionId: string; stream: number; exitCode: number }
  | { type: 'list-result'; requestId: string; sessions: SessionInfo[] };

// ---- Main -> host -----------------------------------------------------------

export type MainToHost =
  | { type: 'init'; shellIntegrationDir: string; handoffPipeName: string | null; windowsBuild: number; scrollback: number; unicodeVersion?: UnicodeVersion }
  /** `ports[0]` of the message event is the window's MessagePort. Replaces any previous port for that window. */
  | { type: 'connect-window'; windowId: string }
  /** Record the target before it boots so closing it also retires an unclaimed offer. */
  | { type: 'assign-handoff'; sessionId: string; windowId: string }
  /** The window is gone. `killSessions: false` keeps its sessions alive (e.g. tab moved / app quitting with serialization done). */
  | { type: 'disconnect-window'; windowId: string; killSessions: boolean }
  | { type: 'transfer-sessions'; fromWindowId: string; windowId: string; sessionIds: string[] }
  /** After the final snapshot, retire these panes and report which were still running. */
  | { type: 'retire-transfers'; requestId: string; windowIds: string[]; paneIds: readonly string[] }
  | { type: 'serialize'; requestId: string; scrollbackLines: number; windowIds?: string[]; paneIds?: string[]; deadlineMs?: number }
  | { type: 'list'; requestId: string }
  | { type: 'kill-all'; requestId: string }
  | { type: 'set-scrollback'; scrollback: number }
  | { type: 'set-unicode'; version: UnicodeVersion };

// ---- Host -> main -----------------------------------------------------------

export interface SerializedBuffer {
  sessionId: string;
  paneId: string | null;
  ownerWindowId: string | null;
  data: string;
}

export interface RunningTransfer {
  ownerWindowId: string;
  paneId: string;
}

export type HostToMain =
  | { type: 'ready' }
  | { type: 'serialize-result'; requestId: string; buffers: SerializedBuffer[] }
  | { type: 'transfers-retired'; requestId: string; running: RunningTransfer[] }
  | { type: 'list-result'; requestId: string; sessions: Array<SessionInfo & { ownerWindowId: string | null }> }
  | { type: 'kill-all-result'; requestId: string }
  /** A console was handed to Lookout by Windows; main picks a window, which then sends `attach`. */
  | { type: 'handoff-arrived'; session: SessionInfo }
  | { type: 'log'; level: 'info' | 'warn' | 'error'; message: string };
