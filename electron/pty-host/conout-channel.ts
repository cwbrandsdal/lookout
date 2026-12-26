// node-pty calls ConnectNamedPipe synchronously on the host thread. The
// worker has to be able to open conout before any host JS can run again.
// A timed-out open can use the original worker only before this one claims it.
export const PENDING = 0;
export const CONNECTING = 1;
export const READY = 2;
export const FAILED = -1;
export const CANCELLED = -2;

export type RelayRequest =
  | { type: 'open'; pipe: string; conout: string; state: Int32Array }
  | { type: 'close' | 'drain'; pipe: string };
