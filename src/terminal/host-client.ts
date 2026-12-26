// Renderer side of the pty host protocol (see src/shared/host-protocol.ts).

import { FLOW_ACK_BATCH, type AttachSnapshot, type HostToRenderer, type LaunchSpec, type RendererToHost, type SessionInfo } from '../shared/host-protocol';
import type { UnicodeVersion } from '../shared/settings';
import { HOST_PORT_MESSAGE } from '../shared/ipc';

export interface SessionListener {
  onData(data: string, done: () => void): void;
  /** Keep the stopped session for replay until its pane closes or restarts. */
  onExit(exitCode: number): 'retain' | void;
  onUnicodeVersion?(version: UnicodeVersion): void;
}

interface Pending {
  resolve: (message: HostToRenderer) => void;
  list: boolean;
}

const REQUEST_TIMEOUT_MS = 15_000;

export class HostClient {
  private port: MessagePort | null = null;
  private readonly queue: RendererToHost[] = [];
  private readonly pending = new Map<string, Pending>();
  private readonly listeners = new Map<string, SessionListener>();
  private readonly unacked = new Map<string, { stream: number; chars: number }>();
  private ackTimer: number | null = null;
  private counter = 0;
  /** Fired whenever a (new) port is connected; the first call is the initial connection. */
  onConnected: (isReconnect: boolean) => void = () => {};
  private connectedOnce = false;

  constructor() {
    window.addEventListener('message', (event) => {
      if (event.data === HOST_PORT_MESSAGE && event.ports[0]) {
        this.connect(event.ports[0]);
      }
    });
  }

  private connect(port: MessagePort): void {
    if (this.port) {
      this.port.onmessage = null;
      this.port.close();
    }
    this.port = port;
    port.onmessage = (event: MessageEvent<HostToRenderer>) => {
      if (this.port === port) this.handle(event.data);
    };
    port.start();

    const isReconnect = this.connectedOnce;
    this.connectedOnce = true;
    if (isReconnect) {
      // Old sessions and their flow-control counters belonged to the previous host.
      this.listeners.clear();
      this.unacked.clear();
      if (this.ackTimer !== null) window.clearTimeout(this.ackTimer);
      this.ackTimer = null;
      // Only listing is read-only and safe to replay. Keep its original
      // timeout across restarts. Never retry a launch or an attach blindly.
      for (const [requestId, pending] of this.pending) {
        if (pending.list) {
          port.postMessage({ type: 'list', requestId });
        } else {
          this.pending.delete(requestId);
          pending.resolve({ type: 'create-result', requestId, ok: false, error: 'The terminal host restarted.' });
        }
      }
    }

    for (const message of this.queue) {
      if (!('requestId' in message) || this.pending.has(message.requestId)) port.postMessage(message);
    }
    this.queue.length = 0;
    this.onConnected(isReconnect);
  }

  private send(message: RendererToHost): void {
    if (this.port) {
      this.port.postMessage(message);
    } else {
      this.queue.push(message);
    }
  }

  private request<T extends HostToRenderer>(build: (requestId: string) => RendererToHost): Promise<T> {
    const requestId = `r${++this.counter}`;
    return new Promise<T>((resolve) => {
      const timer = window.setTimeout(() => {
        this.pending.delete(requestId);
        resolve({ type: 'create-result', requestId, ok: false, error: 'The terminal host did not respond.' } as T);
      }, REQUEST_TIMEOUT_MS);
      const request = build(requestId);
      this.pending.set(requestId, {
        list: request.type === 'list',
        resolve: (message) => {
          window.clearTimeout(timer);
          resolve(message as T);
        },
      });
      this.send(request);
    });
  }

  private handle(message: HostToRenderer): void {
    if (!message || typeof message !== 'object') {
      return;
    }

    switch (message.type) {
      case 'data': {
        const listener = this.listeners.get(message.sessionId);
        if (!listener) {
          // Nobody renders it (pane closing); ack immediately so the pty never stalls.
          this.ack(message.sessionId, message.data.length, message.stream);
          return;
        }
        const { sessionId, data, stream } = message;
        const length = data.length;
        const port = this.port;
        listener.onData(data, () => {
          if (this.port === port) this.ack(sessionId, length, stream);
        });
        return;
      }
      case 'unicode':
        this.listeners.get(message.sessionId)?.onUnicodeVersion?.(message.version);
        return;
      case 'exit': {
        const listener = this.listeners.get(message.sessionId);
        if (!listener) return; // A moved pane still needs this exit on its new port.
        const port = this.port;
        if (listener.onExit(message.exitCode) === 'retain') return;
        if (this.port === port) this.send({ type: 'exit-ack', sessionId: message.sessionId, stream: message.stream });
        return;
      }
      case 'create-result':
      case 'attach-result':
      case 'list-result': {
        const pending = this.pending.get(message.requestId);
        if (pending) {
          this.pending.delete(message.requestId);
          pending.resolve(message);
        } else if (message.type === 'create-result' && message.ok && !this.listeners.has(message.session.sessionId)) {
          // A slow spawn can outlive its request timeout. No view can bind this
          // new child now. Never do this for an attach (a transferred session).
          this.kill(message.session.sessionId);
        }
        return;
      }
      default:
        return;
    }
  }

  private ack(sessionId: string, chars: number, stream: number): void {
    const previous = this.unacked.get(sessionId);
    if (previous && previous.stream > stream) return;
    const total = (previous?.stream === stream ? previous.chars : 0) + chars;
    if (total >= FLOW_ACK_BATCH) {
      this.unacked.delete(sessionId);
      this.send({ type: 'ack', sessionId, stream, chars: total });
      return;
    }

    this.unacked.set(sessionId, { stream, chars: total });
    if (this.ackTimer === null) {
      this.ackTimer = window.setTimeout(() => {
        this.ackTimer = null;
        for (const [id, debt] of this.unacked) {
          this.send({ type: 'ack', sessionId: id, ...debt });
        }
        this.unacked.clear();
      }, 30);
    }
  }

  listen(sessionId: string, listener: SessionListener): () => void {
    this.listeners.set(sessionId, listener);
    return () => {
      if (this.listeners.get(sessionId) === listener) {
        this.listeners.delete(sessionId);
      }
    };
  }

  async create(paneId: string, launch: LaunchSpec, cols: number, rows: number, sixel = false): Promise<{ ok: true; session: SessionInfo } | { ok: false; error: string }> {
    const result = await this.request<Extract<HostToRenderer, { type: 'create-result' }>>((requestId) => ({
      type: 'create',
      requestId,
      paneId,
      launch,
      cols,
      rows,
      sixel,
    }));
    return result.ok ? { ok: true, session: result.session } : { ok: false, error: result.error };
  }

  async attach(
    sessionId: string,
    paneId: string,
    cols: number,
    rows: number,
    sixel = false,
  ): Promise<({ ok: true } & AttachSnapshot) | { ok: false; error: string; unconfirmed?: boolean }> {
    const result = await this.request<HostToRenderer>((requestId) => ({ type: 'attach', requestId, sessionId, paneId, cols, rows, sixel }));
    if (result.type === 'attach-result') return result;
    return { ok: false, unconfirmed: true, error: result.type === 'create-result' && !result.ok ? result.error : 'Attach failed.' };
  }

  async list(): Promise<SessionInfo[]> {
    const result = await this.request<HostToRenderer>((requestId) => ({ type: 'list', requestId }));
    if (result.type === 'list-result') return result.sessions;
    throw new Error(result.type === 'create-result' && !result.ok ? result.error : 'Could not list terminal sessions.');
  }

  input(sessionId: string, data: string): void {
    this.send({ type: 'input', sessionId, data });
  }

  resize(sessionId: string, cols: number, rows: number): void {
    this.send({ type: 'resize', sessionId, cols, rows });
  }

  kill(sessionId: string): void {
    this.listeners.delete(sessionId);
    this.send({ type: 'kill', sessionId });
  }
}
