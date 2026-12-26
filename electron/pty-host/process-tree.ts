import { execFile } from 'node:child_process';
import path from 'node:path';

const TASKKILL_TIMEOUT_MS = 5_000;
const MAX_ROOTS = 64;
const pending = new Map<number, Array<() => void>>();

function systemExecutable(name: string): string {
  return path.join(process.env.SystemRoot ?? process.env.windir ?? 'C:\\Windows', 'System32', name);
}

// Quit requests all outstanding trees in one turn. Let Windows walk the
// process list once per bounded group instead of launching a tool per pane.
function flush(): void {
  const roots = [...pending];
  pending.clear();
  for (let i = 0; i < roots.length; i += MAX_ROOTS) {
    const group = roots.slice(i, i + MAX_ROOTS);
    const done = () => {
      for (const [, waiters] of group) for (const resolve of waiters) resolve();
    };
    try {
      execFile(
        systemExecutable('taskkill.exe'),
        [...group.flatMap(([pid]) => ['/PID', String(pid)]), '/T', '/F'],
        { windowsHide: true, timeout: TASKKILL_TIMEOUT_MS },
        done,
      );
    } catch {
      done();
    }
  }
}

/** Kill the shell and all descendants. A root that already exited is fine. */
export function killProcessTree(pid: number): Promise<void> {
  if (process.platform !== 'win32' || !Number.isSafeInteger(pid) || pid <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    if (!pending.size) queueMicrotask(flush);
    const waiters = pending.get(pid);
    if (waiters) waiters.push(resolve);
    else pending.set(pid, [resolve]);
  });
}
