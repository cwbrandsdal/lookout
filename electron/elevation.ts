import { execFile, execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { joinCommandLine } from '../src/shared/commandline';

const SYSTEM32 = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32');

/**
 * The main process can read its own integrity level before app readiness.
 * Retain the token query for older Electron builds and unclassified levels
 * (including System). Never infer elevation from command-line arguments.
 */
export function isProcessElevated(readIntegrity: () => string | undefined, fallback = queryElevation): boolean {
  if (process.platform !== 'win32') return false;
  try {
    switch (readIntegrity()) {
      case 'high': return true;
      case 'medium':
      case 'low':
      case 'untrusted': return false;
    }
  } catch {
    // The browser process may not yet appear in the process metrics.
  }
  return fallback();
}

function queryElevation(): boolean {
  try {
    const output = execFileSync(path.join(SYSTEM32, 'whoami.exe'), ['/groups'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 3000,
    });
    return /S-1-16-12288|S-1-16-16384/.test(output);
  } catch {
    return false;
  }
}

const psQuote = (value: string) => `'${value.replace(/'/g, "''")}'`;

/**
 * The PowerShell command that starts `exe` elevated. It passes one pre-quoted command
 * line: Windows PowerShell joins an -ArgumentList array with bare spaces, which would
 * split a folder like "C:\My Projects" into two arguments.
 */
export function elevatedLaunchScript(exe: string, args: string[]): string {
  return `Start-Process -FilePath ${psQuote(exe)} -ArgumentList ${psQuote(joinCommandLine([...args, '--elevated']))} -Verb RunAs`;
}

/**
 * The administrator instance keeps its pid in this file (in its data folder) while it
 * runs. The normal instance then holds updates back: the installer can't close an
 * elevated Lookout.
 */
export const INSTANCE_MARKER_FILE = 'running.pid';

export function writeInstanceMarker(file: string, pid = process.pid): void {
  try {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, String(pid));
  } catch {
    // Best effort: without the marker an update just isn't held back.
  }
}

/** Removes the marker if it is still this process's. */
export function removeInstanceMarker(file: string, pid = process.pid): void {
  try {
    if (readFileSync(file, 'utf8').trim() === String(pid)) {
      unlinkSync(file);
    }
  } catch {
    // Already gone.
  }
}

/**
 * True when the marker names a running process. A normal process can't open an
 * elevated one (EPERM), which still means it is alive; a crash leaves a dead pid.
 */
export function isInstanceMarkerLive(file: string): boolean {
  let pid: number;
  try {
    pid = Number.parseInt(readFileSync(file, 'utf8').trim(), 10);
  } catch {
    return false;
  }
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'EPERM' || code === 'EACCES';
  }
}

/** Starts an elevated copy of Lookout through UAC (one prompt per launch, like Windows Terminal). */
export function launchElevated(exe: string, args: string[]): Promise<boolean> {
  const script = elevatedLaunchScript(exe, args);

  return new Promise((resolve) => {
    execFile(
      path.join(SYSTEM32, 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      ['-NoProfile', '-NonInteractive', '-Command', script],
      { windowsHide: true },
      (error) => resolve(!error),
    );
  });
}
