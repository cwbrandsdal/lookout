import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SessionInfo } from '../shared/host-protocol';
import { createDefaultSettings } from '../shared/settings-defaults';
import { createRuntime, getState, patchRuntime, setState, useApp } from '../state/store';
import type { ManagerHooks, TerminalManager } from './terminal-manager';

const launch = { profileId: 'test', commandline: 'cmd', shellIntegration: true };
let manager: TerminalManager;

function session(sessionId: string): SessionInfo {
  return {
    sessionId, paneId: 'p', kind: 'shell', pid: 234, shellKind: 'cmd', integrated: true,
    cwd: 'C:\\', cols: 120, rows: 30, createdAt: '', exited: false,
  };
}

function delayed<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

beforeEach(async () => {
  // Exercise a real, unopened xterm to cover the same path as background tabs.
  vi.stubGlobal('self', globalThis);
  vi.stubGlobal('window', { addEventListener: vi.fn(), clearTimeout, setTimeout, matchMedia: () => ({ matches: false, addEventListener: vi.fn() }) });
  const { TerminalManager } = await import('./terminal-manager');
  vi.stubGlobal('document', { createElement: () => ({ remove() {} }) });
  manager = new TerminalManager();
  manager.init({
    settings: createDefaultSettings(), windowsBuild: 26100,
    hooks: { isPaneVisible: () => true, closePane: vi.fn() } as unknown as ManagerHooks,
  });
  vi.spyOn(manager.host, 'kill').mockImplementation(() => {});
  vi.spyOn(manager.host, 'create').mockResolvedValue({ ok: true, session: session('new') });
  setState({ runtime: { p: createRuntime(), q: createRuntime() } });
});

afterEach(() => {
  manager?.destroy('p', false);
  manager?.destroy('q', false);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('shell launch ownership', () => {
  it('cannot resurrect a pane closed during a buffer read, even if its id is reused', async () => {
    const buffer = delayed<string>();
    const start = manager.start('p', launch, undefined, buffer.promise);
    manager.destroy('p');
    await manager.start('p', launch);
    buffer.resolve('obsolete');
    await start;
    expect(manager.host.create).toHaveBeenCalledOnce();
    expect(manager.sessionIdOf('p')).toBe('new');
    expect(manager.bufferText('p')).not.toContain('obsolete');
  });

  it('drains an outstanding xterm restore before restarting', async () => {
    const first = manager.start('p', launch, undefined, Promise.resolve('old text'));
    await Promise.resolve();
    await Promise.resolve();
    await Promise.all([first, manager.restart('p', launch)]);
    expect(manager.bufferText('p')).not.toContain('old text');
    expect(manager.host.create).toHaveBeenCalledOnce();
    expect(getState().runtime.p).toMatchObject({ sessionId: 'new', status: 'running', restored: false });
  });

  it('disposes a fresh shell that completes after a newer restart', async () => {
    const stale = delayed<{ ok: true; session: SessionInfo }>();
    vi.mocked(manager.host.create).mockReturnValueOnce(stale.promise);
    const earlier = manager.start('p', launch);
    await manager.restart('p', launch);
    stale.resolve({ ok: true, session: session('old') });
    await earlier;
    expect(manager.host.kill).toHaveBeenCalledExactlyOnceWith('old');
    expect(manager.sessionIdOf('p')).toBe('new');
    expect(getState().runtime.p.sessionId).toBe('new');
  });

  it.each([true, false])('does not bind late snapshots after removing a pane (kill = %s)', async (kill) => {
    const reply = delayed<{ ok: true; session: SessionInfo; snapshot: string }>();
    vi.spyOn(manager.host, 'attach').mockReturnValue(reply.promise);
    const attaching = manager.adopt('p', 'moved');
    expect(manager.sessionIdOf('p')).toBe('moved');
    manager.destroy('p', kill);
    reply.resolve({ ok: true, session: session('moved'), snapshot: 'stale' });
    expect(await attaching).toBe('cancelled');
    expect(manager.has('p')).toBe(false);
    expect(manager.host.kill).toHaveBeenCalledTimes(kill ? 1 : 0);
    expect(manager.host.create).not.toHaveBeenCalled();
  });

  it('only requests a replacement on confirmed attach failure', async () => {
    vi.spyOn(manager.host, 'attach')
      .mockResolvedValueOnce({ ok: false, error: 'gone' })
      .mockResolvedValueOnce({ ok: false, error: 'timeout', unconfirmed: true });
    expect(await manager.adopt('p', 'gone')).toBe('missing');
    expect(await manager.adopt('q', 'slow')).toBe('cancelled');
    expect(getState().runtime.q.status).toBe('error');
    manager.destroy('q');
    expect(manager.host.kill).toHaveBeenCalledExactlyOnceWith('slow');
  });

  it('clears stale session ids, progress and busy state in a single update on reconnect', async () => {
    await manager.start('p', launch);
    const buffer = delayed<string>();
    const starting = manager.start('q', launch, undefined, buffer.promise);
    patchRuntime('p', { commandRunning: true, progress: { state: 1, value: 80 } });
    const onChange = vi.fn();
    const unsubscribe = useApp.subscribe(onChange);
    manager.hostRestarted();
    unsubscribe();
    buffer.resolve('cancelled');
    await starting;
    expect(onChange).toHaveBeenCalledOnce();
    expect(manager.host.create).toHaveBeenCalledOnce();
    expect(manager.sessionIdOf('p')).toBeUndefined();
    expect(getState().runtime.p).toMatchObject({ status: 'exited', commandRunning: false, progress: undefined, sessionId: undefined });
    expect(getState().runtime.q.status).toBe('exited');
  });
});
