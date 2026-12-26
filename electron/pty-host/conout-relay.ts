// node-pty 1.1.0 starts a full worker_threads isolate per Windows shell to
// drain its console pipe. Those workers also survive many natural exits.
// Use a single, prestarted relay for Lookout's own synchronous spawns.
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { Socket } from 'node:net';
import { Worker } from 'node:worker_threads';
import type { PtyLike } from '../../src/shared/pty';
import { CANCELLED, CONNECTING, FAILED, PENDING, READY, type RelayRequest } from './conout-channel';
import type { PtySpawn } from './host-core';
import type { Logger } from './session';

// The internal interface used by node-pty/lib/windowsPtyAgent.js in 1.1.0.
// Guard the version below. Upgrades should use the stock implementation until
// we have checked its pipe handshake, native close behavior and exit events.
interface Connection {
  onReady(callback: () => void): void;
  connectSocket(socket: Socket): void;
  dispose(): void;
}

interface RelayConnection extends Connection {
  abort(): void;
  drain(): void;
}

interface ConoutModule {
  ConoutConnection: new (name: string, bundled: boolean) => Connection;
}

const START_TIMEOUT_MS = 1500;

function send(worker: Worker, message: RelayRequest): void {
  worker.postMessage(message);
}

// In node-pty 1.1.0 the write-only pipe never sees EOF. An explicit kill
// destroys it, but a natural exit leaves the handle open. Let all existing
// exit listeners run first. Never call kill on a PID that may have been reused.
function releaseInputOnExit(pty: PtyLike): void {
  const input = (pty as { _agent?: { inSocket?: unknown } })._agent?.inSocket;
  if (!(input instanceof Socket)) return;
  const subscription = pty.onExit(() => queueMicrotask(() => {
    subscription.dispose();
    if (input.destroyed) return;
    input.once('error', () => {}); // A pending write may fail as the pipe closes.
    input.destroy();
  }));
}

// WindowsTerminal 1.1.0 defers kill() until the first decoded output.
// Unpiping earlier can strand its fallback kill if tree cleanup fails.
function drainOnClose(pty: PtyLike, relay: RelayConnection): void | Promise<void> {
  if ((pty as { _isReady?: boolean })._isReady !== false) return relay.drain();
  return new Promise<void>((resolve) => {
    // Run the tree walk immediately. Bound the extra wait on a completely
    // silent console, but still drain its pipe if the prompt arrives late.
    const timer = setTimeout(resolve, 250);
    timer.unref();
    const done = () => {
      clearTimeout(timer);
      data.dispose();
      exit.dispose();
      resolve();
    };
    const data = pty.onData(() => {
      done();
      relay.drain();
    });
    const exit = pty.onExit(done);
  });
}

/** @internal A late worker must not open a pipe already given to node-pty. */
export function awaitConnection(state: Int32Array, timeout = START_TIMEOUT_MS): boolean {
  const deadline = performance.now() + timeout;
  for (;;) {
    const status = Atomics.load(state, 0);
    if (status === READY) return true;
    if (status !== PENDING && status !== CONNECTING) return false;
    const remaining = deadline - performance.now();
    if (remaining <= 0) {
      const previous = Atomics.compareExchange(state, 0, PENDING, CANCELLED);
      if (previous === CONNECTING) {
        // A second reader could block forever on this single-instance pipe.
        throw new Error('Timed out while connecting to the console output pipe');
      }
      return previous === READY;
    }
    Atomics.wait(state, 0, status, remaining);
  }
}

export class ConoutRelay {
  private readonly worker: Worker;
  private readonly log: Logger;
  private readonly active = new Set<string>();
  private available = true;

  constructor(entry: string | URL, log: Logger) {
    this.log = log;
    const worker = this.worker = new Worker(entry);
    worker.on('message', (pipe: string) => this.active.delete(pipe));
    worker.on('error', (error) => this.disable(error));
    worker.on('exit', (code) => {
      this.active.clear();
      if (this.available) this.disable(new Error('Relay worker exited with code ' + code));
    });
    worker.unref();
  }

  private disable(error: unknown): void {
    if (!this.available) return;
    this.available = false;
    this.log('warn', 'Falling back to node-pty workers for new shells: ' + String(error));
  }

  /** @internal Number of pipes still waiting for EOF or a socket close. */
  get activeCount(): number { return this.active.size; }

  /** @internal Shut down after the last session. */
  async dispose(): Promise<void> {
    this.available = false;
    await this.worker.terminate();
  }

  open(conout: string): RelayConnection | null {
    if (!this.available) return null;
    const state = new Int32Array(new SharedArrayBuffer(4));
    const pipe = '\\\\.\\pipe\\lookout-' + randomUUID();
    const worker = this.worker;
    try {
      send(worker, { type: 'open', pipe, conout, state });
    } catch (error) {
      this.disable(error);
      return null;
    }
    try {
      if (!awaitConnection(state)) {
        // One missing pipe does not mean the shared worker is unhealthy.
        if (Atomics.load(state, 0) === FAILED) this.log('warn', 'Falling back to node-pty for this console pipe');
        else this.disable(new Error('Console relay did not start'));
        return null;
      }
    } catch (error) {
      this.disable(error);
      send(worker, { type: 'close', pipe });
      throw error;
    }
    this.active.add(pipe);
    let timer: NodeJS.Timeout | undefined;
    let aborted = false;
    const close = () => {
      aborted = true;
      clearTimeout(timer);
      if (this.active.has(pipe)) send(worker, { type: 'close', pipe });
    };
    return {
      abort: close,
      drain: () => {
        if (this.active.has(pipe)) send(worker, { type: 'drain', pipe });
      },
      onReady: (callback) => queueMicrotask(() => {
        if (!aborted) callback();
      }),
      connectSocket: (socket) => {
        // node-pty installs its normal error handler only after connect.
        let connected = false;
        const failed = (error: Error) => {
          this.log('error', 'Console relay socket failed: ' + error.message);
          close();
          if (!connected) socket.emit('exit', 1);
        };
        socket.on('error', failed);
        socket.once('connect', () => { connected = true; });
        try {
          socket.connect(pipe);
        } catch (error) {
          failed(error as Error);
        }
      },
      dispose: () => {
        // Keep node-pty's one second drain grace for the inbox backend.
        clearTimeout(timer);
        timer = setTimeout(close, 1000);
        timer.unref();
      },
    };
  }

  wrap(spawn: PtySpawn, module: ConoutModule): PtySpawn {
    // Scope the adapter to exactly the synchronous node-pty call. Never
    // replace Node's Worker constructor or change unrelated modules.
    const original = module.ConoutConnection;
    return (file, args, options) => {
      if (!this.available || module.ConoutConnection !== original) return spawn(file, args, options);
      const current: { relay?: RelayConnection } = {};
      module.ConoutConnection = new Proxy(original, {
        construct: (target, params: [string, boolean]) => {
          const relay = this.open(params[0]);
          if (!relay) return new target(...params);
          current.relay = relay;
          return relay;
        },
      });
      try {
        const pty = spawn(file, args, options);
        const relay = current.relay;
        if (relay) {
          pty.drainOnClose = () => drainOnClose(pty, relay);
          releaseInputOnExit(pty);
        }
        return pty;
      } catch (error) {
        current.relay?.abort();
        throw error;
      } finally {
        module.ConoutConnection = original;
      }
    };
  }
}

export function withConoutRelay(spawn: PtySpawn, entry: string | URL, log: Logger): PtySpawn {
  if (process.platform !== 'win32') return spawn;
  try {
    const require = createRequire(entry);
    if (require('node-pty/package.json').version !== '1.1.0') return spawn;
    const module = require('node-pty/lib/windowsConoutConnection') as ConoutModule;
    if (typeof module.ConoutConnection !== 'function'
      || !Object.getOwnPropertyDescriptor(module, 'ConoutConnection')?.writable) return spawn;
    return new ConoutRelay(entry, log).wrap(spawn, module);
  } catch (error) {
    log('warn', 'Using node-pty console workers: ' + String(error));
    return spawn;
  }
}
