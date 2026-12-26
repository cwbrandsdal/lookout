import { afterEach, describe, expect, it, vi } from 'vitest';
import { killProcessTree } from './process-tree';

const execFile = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', () => ({ execFile }));
afterEach(() => { execFile.mockReset(); });

describe.skipIf(process.platform !== 'win32')('Windows process cleanup', () => {
  it('joins roots requested together and waits for the entire tree walk, even on partial failure', async () => {
    const done = vi.fn();
    const waiting = Promise.all([17, 42, 17, -1, NaN, 0, 1.5].map(killProcessTree)).then(done);
    await Promise.resolve();
    expect(execFile).toHaveBeenCalledExactlyOnceWith(
      expect.stringMatching(/taskkill\.exe$/i), ['/PID', '17', '/PID', '42', '/T', '/F'],
      expect.objectContaining({ windowsHide: true }), expect.any(Function),
    );
    expect(done).not.toHaveBeenCalled();
    execFile.mock.calls[0][3](new Error('one process already exited'));
    await waiting;
    expect(done).toHaveBeenCalledOnce();
  });

  it('bounds command length and lets each session fall back to its native kill if launching fails', async () => {
    execFile.mockImplementation(() => { throw new Error('unavailable'); });
    await Promise.all(Array.from({ length: 65 }, (_, i) => killProcessTree(i + 1)));
    expect(execFile).toHaveBeenCalledTimes(2);
    expect(execFile.mock.calls[0][1]).toHaveLength(64 * 2 + 2);
    expect(execFile.mock.calls[1][1]).toEqual(['/PID', '65', '/T', '/F']);
    await killProcessTree(1);
    expect(execFile).toHaveBeenCalledTimes(3);
  });
});
