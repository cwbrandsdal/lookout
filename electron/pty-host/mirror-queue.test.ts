import type { Terminal } from '@xterm/headless';
import { describe, expect, it, vi } from 'vitest';
import { MirrorQueue } from './mirror-queue';

function queue(write: Terminal['write'], progress = () => {}) {
  const failures: unknown[] = [];
  const mirror = new MirrorQueue({ write } as Terminal, progress, (error) => failures.push(error));
  return { mirror, failures };
}

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

describe('MirrorQueue', () => {
  it('removes stopped snapshots while preserving a pending write and later cuts', async () => {
    let release!: () => void;
    const events: string[] = [];
    const { mirror } = queue((data, done) => {
      events.push(String(data));
      if (data === 'A') release = done!;
      else done!();
    });
    const abandoned = vi.fn();
    mirror.enqueue({ data: 'A', delivery: 'detached' });
    mirror.enqueue(abandoned);
    await tick();
    for (let i = 0; i < 64; i++) {
      mirror.cancel(abandoned);
      mirror.enqueue(abandoned);
    }
    mirror.enqueue({ data: 'B', delivery: 'detached' });
    mirror.cancel(abandoned);
    expect(mirror.pending).toBe(2);
    const saved = new Promise<void>((resolve) => mirror.enqueue(resolve));
    release();
    await saved;
    expect(events).toEqual(['A', 'B']);
    expect(mirror.pending).toBe(0);
    expect(abandoned).not.toHaveBeenCalled();
    mirror.dispose();
  });

  it('runs other terminals while one write stalls, and drops late callbacks after disposal', async () => {
    let release!: () => void;
    const stall = queue((_, done) => { release = done!; });
    const other = queue((_, done) => done!());
    try {
      const stale = vi.fn();
      stall.mirror.enqueue({ data: 'wait', delivery: 'detached' });
      stall.mirror.enqueue(stale);
      await tick();
      expect(stall.mirror.delivery).toBe('detached');
      expect(stall.mirror.pending).toBe(4);
      other.mirror.enqueue({ data: 'sibling', delivery: 'renderer' });
      await new Promise<void>((resolve) => other.mirror.enqueue(resolve));
      expect(other.mirror.pending).toBe(0);
      stall.mirror.dispose();
      release();
      await tick();
      expect(stale).not.toHaveBeenCalled();
      expect(stall.mirror.pending).toBe(0);
      expect(stall.mirror.delivery).toBeUndefined();
    } finally {
      stall.mirror.dispose();
      other.mirror.dispose();
    }
  });

  it('keeps one outstanding write and FIFO order when resuming a pty produces more work', async () => {
    const events: string[] = [];
    const callbacks: Array<() => void> = [];
    const { mirror } = queue((data, done) => {
      events.push(String(data));
      callbacks.push(done!);
    }, () => mirror.enqueue(() => events.push('resume')));
    mirror.enqueue({ data: 'A', delivery: 'renderer' });
    mirror.enqueue(() => events.push('cut'));
    mirror.enqueue({ data: 'B', delivery: 'detached' });
    await tick();
    expect(events).toEqual(['A']);
    expect(mirror.pending).toBe(2);
    expect(mirror.delivery).toBe('renderer');
    callbacks.shift()!();
    await tick();
    expect(events).toEqual(['A', 'cut', 'B']);
    expect(mirror.pending).toBe(1);
    expect(mirror.delivery).toBe('detached');
    callbacks.shift()!();
    await new Promise<void>((resolve) => mirror.enqueue(resolve));
    expect(events).toEqual(['A', 'cut', 'B', 'resume', 'resume']);
    expect(mirror.pending).toBe(0);
    mirror.dispose();
  });

  it('marks the mirror invalid on failure and continues to settle queued operations', async () => {
    const { mirror, failures } = queue((data, done) => {
      if (data === 'lost') throw new Error('write');
      setImmediate(done!);
    }, vi.fn().mockImplementationOnce(() => {}).mockImplementationOnce(() => { throw new Error('resume'); }));
    mirror.enqueue({ data: 'lost', delivery: 'detached' });
    mirror.enqueue({ data: 'valid', delivery: 'renderer' });
    mirror.enqueue(() => { throw new Error('resize'); });
    await new Promise<void>((resolve) => mirror.enqueue(resolve));
    expect(mirror.failed).toBe(true);
    expect(mirror.delivery).toBeUndefined();
    expect(mirror.pending).toBe(0);
    expect(failures.map(String)).toEqual(['Error: write', 'Error: resume', 'Error: resize']);
    mirror.dispose();
  });

  it('uses bounded stack space even with synchronous callbacks and thousands of barriers', async () => {
    let parsed = 0;
    let last = -1;
    const { mirror, failures } = queue((_, done) => { parsed++; done!(); });
    for (let i = 0; i < 10_000; i++) {
      mirror.enqueue({ data: 'z', delivery: 'renderer' });
      mirror.enqueue(() => {
        if (parsed !== i + 1 || last !== i - 1) throw new Error('out of order');
        last = i;
      });
    }
    await new Promise<void>((resolve) => mirror.enqueue(resolve));
    expect(failures).toEqual([]);
    expect(last).toBe(9_999);
    expect(mirror.pending).toBe(0);
    mirror.dispose();
  });
});
