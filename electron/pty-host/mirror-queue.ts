import type { Terminal } from '@xterm/headless';

/** Capture delivery and image capability at the output boundary. The
 * current owner can change before the mirror actually parses these bytes. */
export interface OutputBatch {
  data: string;
  delivery: 'restored' | 'detached' | 'renderer' | 'sixel';
}

type Operation = OutputBatch | (() => void);

// Each xterm has its own 12 ms write loop. Limit starts per turn, not the
// global number in flight: a stalled terminal must never block its siblings.
const STARTS_PER_TURN = 2;
const SLICE_MS = 4;
const ready = new Set<MirrorQueue>();
let scheduled = false;

function schedule(queue: MirrorQueue): void {
  ready.add(queue);
  if (scheduled) return;
  scheduled = true;
  setImmediate(pump);
}

function pump(): void {
  const deadline = performance.now() + SLICE_MS;
  let count = Math.min(STARTS_PER_TURN, ready.size);
  for (const queue of ready) {
    ready.delete(queue);
    queue.drain(deadline);
    if (--count === 0 || performance.now() >= deadline) break;
  }
  if (ready.size) setImmediate(pump);
  else scheduled = false;
}

/**
 * One FIFO per headless xterm. Only one write is ever outstanding, so a
 * synchronous resize or snapshot cannot overtake an asynchronous write.
 */
export class MirrorQueue {
  private readonly terminal: Terminal;
  private readonly progress: () => void;
  private readonly fail: (error: unknown) => void;
  private readonly operations: Array<Operation | undefined> = [];
  private head = 0;
  private draining = false;
  private writing = false;
  private disposed = false;
  pending = 0;
  delivery?: OutputBatch['delivery'];
  failed = false;

  constructor(terminal: Terminal, progress: () => void, fail: (error: unknown) => void) {
    this.terminal = terminal;
    this.progress = progress;
    this.fail = fail;
  }

  enqueue(op: Operation): void {
    if (this.disposed) return;
    if (typeof op !== 'function') this.pending += op.data.length;
    this.operations.push(op);
    if (!this.draining && !this.writing) schedule(this);
  }

  /** Remove an abandoned snapshot without dropping any of its ordered output. */
  cancel(snapshot: () => void): void {
    const index = this.operations.lastIndexOf(snapshot);
    if (index < this.head) return;
    this.operations.splice(index, 1);
    if (this.head === this.operations.length) {
      this.operations.length = this.head = 0;
      ready.delete(this);
    }
  }

  dispose(): void {
    ready.delete(this);
    this.disposed = true;
    this.operations.length = 0;
    this.pending = 0;
    this.delivery = undefined;
  }

  /** Called by the shared pump, or the previous write within its time slice. */
  drain(deadline: number): void {
    if (this.disposed || this.draining || this.writing) return;
    this.draining = true;
    try {
      while (this.head < this.operations.length) {
        const op = this.operations[this.head]!;
        this.operations[this.head++] = undefined;
        if (this.head === this.operations.length) {
          this.operations.length = 0;
          this.head = 0;
        } else if (this.head >= 64 && this.head * 2 >= this.operations.length) {
          // A busy session may never fully empty between writes.
          this.operations.splice(0, this.head);
          this.head = 0;
        }
        if (typeof op === 'function') {
          op();
        } else {
          this.write(op, deadline);
        }
        if (this.writing || this.disposed || performance.now() >= deadline) break;
      }
    } catch (error) {
      this.failed = true;
      this.fail(error);
    } finally {
      this.draining = false;
      if (this.operations.length && !this.writing) schedule(this);
    }
  }

  private write(batch: OutputBatch, deadline: number): void {
    this.delivery = batch.delivery;
    this.writing = true;
    const length = batch.data.length;
    let completed = false;
    const done = () => {
      if (this.disposed || completed) return;
      completed = true;
      this.pending -= length;
      this.delivery = undefined;
      // Keep the busy flag set while progress may synchronously resume a pty.
      try {
        this.progress();
      } catch (error) {
        this.failed = true;
        this.fail(error);
      } finally {
        this.writing = false;
      }
      if (this.draining || !this.operations.length) return;
      if (!ready.size && performance.now() < deadline) this.drain(deadline);
      else schedule(this);
    };
    try {
      this.terminal.write(batch.data, done);
    } catch (error) {
      // A partial mirror must never replace a good persisted snapshot.
      this.failed = true;
      this.fail(error);
      done();
    }
  }
}
