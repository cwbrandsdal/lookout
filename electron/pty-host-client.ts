import { MessageChannelMain, utilityProcess, type UtilityProcess, type WebContents } from 'electron';

import { HOST_PORT_MESSAGE } from '../src/shared/ipc';
import { SERIALIZE_TIMEOUT_MS } from '../src/shared/host-protocol';
import type { HostToMain, MainToHost, RunningTransfer, SerializedBuffer, SessionInfo } from '../src/shared/host-protocol';
import type { UnicodeVersion } from '../src/shared/settings';
import { paths } from './paths';

type InitMessage = Extract<MainToHost, { type: 'init' }>;
type ListedSession = SessionInfo & { ownerWindowId: string | null };

const REQUEST_TIMEOUT_MS = 5000;
// Keep capture under 4 s including the reply. The 5 s app shutdown budget
// also covers a pending settings write (up to 750 ms) and saving the files.
const SERIALIZE_REPLY_MS = 500;

/**
 * Owns the pty host utility process: forks it, plumbs one MessagePort per
 * window straight to the renderer, and restarts it if it crashes (windows are
 * re-connected; their sessions are gone, which the renderers surface as exits).
 */
export class PtyHostClient {
  private child: UtilityProcess | null = null;
  private stopping = false;
  private requestCounter = 0;
  private readonly pending = new Map<string, { resolve: (message: HostToMain | null) => void; timer: NodeJS.Timeout }>();
  private readonly windows = new Map<string, WebContents>();
  private restartAttempts = 0;

  onHandoff: (session: SessionInfo) => void = () => {};
  onLog: (level: string, message: string) => void = (level, message) => {
    console.log(`[pty-host:${level}] ${message}`);
  };

  private init: InitMessage;

  constructor(init: InitMessage) {
    this.init = init;
    this.start();
  }

  private start(): void {
    const child = utilityProcess.fork(paths.ptyHost, [], {
      serviceName: 'Lookout Pty Host',
      stdio: 'inherit',
    });
    this.child = child;

    child.on('message', (message: HostToMain) => this.handleMessage(message));
    child.on('exit', (code) => {
      if (this.child !== child) {
        return;
      }

      this.child = null;
      this.cancelRequests();

      if (this.stopping) {
        return;
      }

      this.onLog('error', `pty host exited with code ${code}; restarting`);
      const delay = Math.min(5000, 250 * 2 ** this.restartAttempts);
      this.restartAttempts += 1;
      setTimeout(() => {
        if (this.stopping) {
          return;
        }
        this.start();
        for (const [windowId, webContents] of this.windows) {
          if (!webContents.isDestroyed()) {
            this.connectWindow(windowId, webContents);
          }
        }
      }, delay);
    });

    if (!this.post(this.init)) child.kill();
  }

  private handleMessage(message: HostToMain): void {
    if (!message || typeof message !== 'object') {
      return;
    }

    switch (message.type) {
      case 'ready':
        this.restartAttempts = 0;
        return;
      case 'log':
        this.onLog(message.level, message.message);
        return;
      case 'handoff-arrived':
        this.onHandoff(message.session);
        return;
      case 'serialize-result':
      case 'transfers-retired':
      case 'list-result':
      case 'kill-all-result': {
        const entry = this.pending.get(message.requestId);
        if (entry) {
          clearTimeout(entry.timer);
          this.pending.delete(message.requestId);
          entry.resolve(message);
        }
        return;
      }
      default:
        return;
    }
  }

  private post(message: MainToHost, transfer?: Electron.MessagePortMain[]): boolean {
    if (!this.child) return false;
    try {
      this.child.postMessage(message, transfer);
      return true;
    } catch {
      // The child can already be gone before its exit event is delivered.
      return false;
    }
  }

  private cancelRequests(): void {
    for (const { timer, resolve } of this.pending.values()) {
      clearTimeout(timer);
      resolve(null);
    }
    this.pending.clear();
  }

  private request(build: (requestId: string) => MainToHost, timeoutMs = REQUEST_TIMEOUT_MS): Promise<HostToMain | null> {
    if (!this.child) {
      return Promise.resolve(null);
    }

    const requestId = `main-${++this.requestCounter}`;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        resolve(null);
      }, timeoutMs);
      this.pending.set(requestId, { resolve, timer });
      if (!this.post(build(requestId))) {
        clearTimeout(timer);
        this.pending.delete(requestId);
        resolve(null);
      }
    });
  }

  hasWindow(windowId: string): boolean {
    return this.windows.has(windowId);
  }

  /** Creates a fresh MessageChannel between the host and a window's renderer. */
  connectWindow(windowId: string, webContents: WebContents): void {
    this.windows.set(windowId, webContents);
    if (!this.child || webContents.isDestroyed()) {
      return;
    }

    const { port1, port2 } = new MessageChannelMain();
    if (!this.post({ type: 'connect-window', windowId }, [port1])) {
      port1.close();
      port2.close();
      return; // Keep the window registered for the replacement host.
    }
    try {
      webContents.postMessage(HOST_PORT_MESSAGE, null, [port2]);
    } catch {
      // A renderer teardown can race the transfer. The host owns port1.
      port2.close();
    }
  }

  assignHandoff(sessionId: string, windowId: string): void {
    this.post({ type: 'assign-handoff', sessionId, windowId });
  }

  transferSessions(fromWindowId: string, windowId: string, sessionIds: string[]): void {
    // Ordered with disconnect-window on the same main → host port.
    this.post({ type: 'transfer-sessions', fromWindowId, windowId, sessionIds });
  }

  async retireTransfers(windowIds: string[], paneIds: readonly string[]): Promise<RunningTransfer[]> {
    const result = await this.request((requestId) => ({ type: 'retire-transfers', requestId, windowIds, paneIds }), 150);
    return result?.type === 'transfers-retired' ? result.running : [];
  }

  disconnectWindow(windowId: string, killSessions: boolean): void {
    this.windows.delete(windowId);
    this.post({ type: 'disconnect-window', windowId, killSessions });
  }

  async serialize(scrollbackLines: number, windowIds: string[], paneIds: string[]): Promise<SerializedBuffer[] | null> {
    // Queue delay counts against the host's wait. Reserve time for the reply
    // so a stalled mirror cannot discard healthy siblings on a busy channel.
    const deadlineMs = Date.now() + SERIALIZE_TIMEOUT_MS;
    const result = await this.request((requestId) => ({ type: 'serialize', requestId, scrollbackLines, windowIds, paneIds, deadlineMs }),
      SERIALIZE_TIMEOUT_MS + SERIALIZE_REPLY_MS);
    return result?.type === 'serialize-result' ? result.buffers : null;
  }

  async list(): Promise<ListedSession[]> {
    const result = await this.request((requestId) => ({ type: 'list', requestId }));
    return result?.type === 'list-result' ? result.sessions : [];
  }

  /** Keep the current host for final replies, but don't restart during quit. */
  beginShutdown(): void {
    this.stopping = true;
  }

  async killAll(): Promise<void> {
    this.beginShutdown();
    await this.request((requestId) => ({ type: 'kill-all', requestId }));
  }

  setScrollback(scrollback: number): void {
    this.init = { ...this.init, scrollback };
    this.post({ type: 'set-scrollback', scrollback });
  }

  setUnicodeVersion(version: UnicodeVersion): void {
    this.init = { ...this.init, unicodeVersion: version };
    this.post({ type: 'set-unicode', version });
  }

  dispose(): void {
    this.stopping = true;
    this.cancelRequests();
    this.child?.kill();
    this.child = null;
  }
}
