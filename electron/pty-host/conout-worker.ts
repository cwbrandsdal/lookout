// Drain every ConPTY on a separate event loop from ClosePseudoConsole.
// Each relay has its own backpressure. Leave decoding to node-pty's socket.
import { createServer, Socket } from 'node:net';
import { parentPort } from 'node:worker_threads';
import { CONNECTING, FAILED, PENDING, READY, type RelayRequest } from './conout-channel.ts';

const relays = new Map<string, { close(): void; drain(): void }>();

function open({ pipe, conout, state }: Extract<RelayRequest, { type: 'open' }>): void {
  const source = new Socket();
  const server = createServer();
  let destination: Socket | undefined;
  let connected = false;
  let draining = false;

  function signal(value: number): void {
    Atomics.store(state, 0, value);
    Atomics.notify(state, 0);
  }

  function close(): void {
    if (!relays.delete(pipe)) return;
    if (!connected) signal(FAILED);
    clearTimeout(orphan);
    server.close();
    destination?.destroy();
    source.destroy();
    parentPort!.postMessage(pipe);
  }

  // Spawn may fail after node-pty has created the console but before it
  // connects the reader. Never leave its pipe server listening indefinitely.
  const orphan = setTimeout(close, 30_000);
  relays.set(pipe, {
    close,
    drain() {
      // The user explicitly closed this pane. A paused reader must not
      // prevent ClosePseudoConsole from draining output on its own thread.
      draining = true;
      if (destination) source.unpipe(destination);
      source.resume();
    },
  });
  server.on('error', close);
  server.on('connection', (socket) => {
    if (destination || !relays.has(pipe)) {
      socket.destroy();
      return;
    }
    destination = socket;
    clearTimeout(orphan);
    server.close();
    socket.on('error', close);
    socket.on('close', close);
    if (source.destroyed || source.readableEnded) socket.end();
    else if (!draining) source.pipe(socket);
  });
  source.on('end', () => { if (draining) destination?.end(); });
  source.on('error', () => {
    if (!connected) close();
    else destination?.end();
  });
  try {
    server.listen(pipe, () => {
      if (Atomics.compareExchange(state, 0, PENDING, CONNECTING) !== PENDING) {
        close();
        return;
      }
      try {
        source.connect(conout, () => {
          connected = true;
          signal(READY);
        });
      } catch {
        close();
      }
    });
  } catch {
    close();
  }
}

parentPort!.on('message', (message: RelayRequest) => {
  if (message.type === 'open') open(message);
  else relays.get(message.pipe)?.[message.type]();
});
