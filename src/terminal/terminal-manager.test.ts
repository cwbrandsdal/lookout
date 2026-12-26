import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { BUILTIN_SCHEMES } from '../shared/color-schemes';
import type { AttachSnapshot, SessionInfo } from '../shared/host-protocol';
import { createDefaultSettings } from '../shared/settings-defaults';
import { createRuntime, getState, patchRuntime, setState, useApp } from '../state/store';
import { formatCopiedText } from './copy';
import type { ManagerHooks, TerminalManager } from './terminal-manager';

const launch = { profileId: 'test', commandline: 'cmd', shellIntegration: true };
let manager: TerminalManager;
let onCommandFinished: ReturnType<typeof vi.fn>;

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
  onCommandFinished = vi.fn();
  manager.init({
    settings: createDefaultSettings(), windowsBuild: 26100,
    hooks: { isPaneVisible: () => true, closePane: vi.fn(), onCommandFinished, broadcastTargets: () => ['q'] } as unknown as ManagerHooks,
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

describe('terminal clipboard', () => {
  it.each(['restart', 'host loss'])('discards stale OSC 52 on %s and accepts fresh writes', async (mode) => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    const listen = vi.spyOn(manager.host, 'listen');
    await manager.start('p', launch);
    const pane = manager.ensure('p');
    const done = vi.fn();
    listen.mock.calls[0][1].onData('\x1b[?1049h\x1b[?2004h\x1b]52;c;b2xk\x07', done);
    if (mode === 'host loss') {
      manager.hostRestarted();
      await manager.start('p', launch);
    } else {
      await manager.restart('p', launch);
    }
    expect(done).toHaveBeenCalledOnce();
    expect(writeText).not.toHaveBeenCalled();
    expect(pane.term.buffer.active.type).toBe('normal');
    expect(pane.term.modes.bracketedPasteMode).toBe(false);
    await new Promise<void>((resolve) => listen.mock.calls[1][1].onData('\x1b]52;c;bmV3\x07', resolve));
    expect(writeText).toHaveBeenCalledExactlyOnceWith('new');
  });

  it('normalizes mixed line endings, preserving empty rows, internal tabs and standalone CR', () => {
    const text = 'a  \tb \t \r\nc   \n \n🧪 \rtest\r\n\r\nlast \t';
    expect(formatCopiedText(text, true)).toBe('a  \tb\r\nc\r\n\r\n🧪 \rtest\r\n\r\nlast');
    expect(formatCopiedText(text, false)).toBe(text.replace(/\r?\n/g, '\r\n'));
    expect(formatCopiedText('   ', true)).toBe('');
    expect(formatCopiedText('\r\n\n', true)).toBe('\r\n\r\n');
  });

  it('trims Windows selections and only clears a selection after a successful explicit copy', async () => {
    const pane = manager.ensure('p');
    const writeText = vi.fn().mockRejectedValueOnce(new Error('busy')).mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    vi.spyOn(pane.term, 'hasSelection').mockReturnValue(true);
    vi.spyOn(pane.term, 'getSelection').mockReturnValue('first   \r\nsecond\t \r\nthird  ');
    const clear = vi.spyOn(pane.term, 'clearSelection');
    expect(await manager.copySelection('p')).toBe(false);
    expect(await manager.copySelection('p', false)).toBe(true);
    expect(clear).not.toHaveBeenCalled();
    expect(await manager.copySelection('p')).toBe(true);
    expect(writeText).toHaveBeenLastCalledWith('first\r\nsecond\r\nthird');
    expect(clear).toHaveBeenCalledOnce();
  });

  it('joins wrapped output, keeps internal blank rows and strips trailing blank rows', async () => {
    const osc = (value: string) => '\x1b]633;' + value + '\x07';
    const pane = manager.ensure('p');
    pane.term.resize(12, 10);
    await new Promise<void>((done) => pane.term.write(
      osc('A') + osc('E;wrap') + '\r\n' + osc('C') + '0123456789ABCDEF\r\n\r\nsecond\r\n\r\n\r\n' + osc('D;0') + osc('A'),
      done,
    ));
    expect(manager.outputOf('p')).toBe('0123456789ABCDEF\n\nsecond');
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    expect(await manager.copyLastOutput('p')).toBe(true);
    expect(writeText).toHaveBeenCalledExactlyOnceWith('0123456789ABCDEF\r\n\r\nsecond');
  });

  it('retains bracketed paste, confirmation, cancellation and single-line submit behavior', async () => {
    const settings = createDefaultSettings();
    settings.terminal.warnLargePasteBytes = 4;
    settings.terminal.warnMultilinePaste = true;
    const confirmPaste = vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce('ok\n');
    manager.init({ settings, windowsBuild: 26100, hooks: { confirmPaste } as unknown as ManagerHooks });
    const pane = manager.ensure('p');
    const paste = vi.spyOn(pane.term, 'paste').mockImplementation(() => {});
    vi.spyOn(pane.term, 'focus').mockImplementation(() => {});
    await manager.paste('p', '📦\x1b\nb');
    expect(confirmPaste).toHaveBeenLastCalledWith('p', '📦\nb', 'both');
    expect(paste).not.toHaveBeenCalled();
    await new Promise<void>((done) => pane.term.write('\x1b[?2004h', done));
    await manager.paste('p', '📦\nb');
    expect(confirmPaste).toHaveBeenLastCalledWith('p', '📦\nb', 'large');
    expect(paste).toHaveBeenLastCalledWith('ok');
    await manager.paste('p', 'a\nb\n');
    expect(paste).toHaveBeenLastCalledWith('a\nb\n');
    expect(confirmPaste).toHaveBeenCalledTimes(2);
  });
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
    openPane('p');
    const first = manager.start('p', launch, undefined, Promise.resolve('old text'));
    await Promise.resolve();
    await Promise.resolve();
    await Promise.all([first, manager.restart('p', launch)]);
    expect(manager.bufferText('p')).not.toContain('old text');
    expect(manager.host.create).toHaveBeenCalledOnce();
    expect(getState().runtime.p).toMatchObject({ sessionId: 'new', status: 'running', restored: false });
  });

  it('waits for the first visible grid and immediately sends a fit made during shell creation', async () => {
    const pending = delayed<{ ok: true; session: SessionInfo }>();
    const resize = vi.spyOn(manager.host, 'resize');
    vi.mocked(manager.host.create).mockReturnValueOnce(pending.promise);
    const starting = manager.start('p', launch, undefined, Promise.resolve('history\r\n'.repeat(40)));
    await Promise.resolve();
    await Promise.resolve();
    const pane = manager.ensure('p');
    expect(pane.firstFit).toBeDefined();
    openPane('p');
    Object.assign(pane.host, { clientWidth: 600, clientHeight: 400 });
    const fit = vi.spyOn(pane.fit, 'proposeDimensions').mockReturnValue({ cols: 70, rows: 21 });
    manager.layout('p');
    await vi.waitFor(() => expect(manager.host.create).toHaveBeenCalledOnce());
    expect(vi.mocked(manager.host.create).mock.calls[0].slice(2, 4)).toEqual([70, 21]);
    fit.mockReturnValue({ cols: 62, rows: 21 });
    manager.layout('p');
    pending.resolve({ ok: true, session: { ...session('new'), cols: 70, rows: 21 } });
    await starting;
    expect(resize).toHaveBeenCalledExactlyOnceWith('new', 62, 21);
    expect(pane.resizeTimer).toBeNull();
  });

  it('cancels a pending first fit when the pane closes', async () => {
    const starting = manager.start('p', launch, undefined, Promise.resolve('old text'));
    await Promise.resolve();
    await Promise.resolve();
    const pane = manager.ensure('p');
    expect(pane.firstFit).toBeDefined();
    manager.destroy('p');
    await starting;
    expect(pane.firstFit).toBeUndefined();
    expect(manager.host.create).not.toHaveBeenCalled();
  });

  it('starts ConPTY on the fitted grid if the pane mounts during a scrollback write', async () => {
    const pane = manager.ensure('p');
    const write = pane.term.write.bind(pane.term);
    vi.spyOn(pane.term, 'write').mockImplementationOnce((data, done) => {
      // The initial read completed before React mounted the split. The
      // first fit runs before xterm parses the queued history.
      openPane('p');
      Object.assign(pane.host, { clientWidth: 600, clientHeight: 400 });
      vi.spyOn(pane.fit, 'proposeDimensions').mockReturnValue({ cols: 70, rows: 21 });
      manager.layout('p');
      write(data, done);
    });
    vi.mocked(manager.host.create).mockImplementationOnce(async (_id, _spec, cols, rows) => ({
      ok: true, session: { ...session('new'), cols, rows },
    }));
    const history = Array.from({ length: 7 }, (_, i) => 'line' + i + '-'.repeat(85)).join('\r\n');
    await manager.start('p', launch, undefined, Promise.resolve(history));

    const [, spec, cols, rows] = vi.mocked(manager.host.create).mock.calls[0];
    const mirror = manager.ensure('q').term;
    mirror.resize(cols, rows);
    await new Promise<void>((done) => mirror.write(spec.restoredBuffer!, done));
    expect(mirror.buffer.active.cursorY).toBe(pane.term.buffer.active.cursorY);
    expect([cols, rows]).toEqual([70, 21]);
    expect(spec.inheritCursor).toBe(true);
  });

  it.each([70, 120])('keeps the inherited prompt row when resizing history started at %i columns', async (initial) => {
    const { pane } = openPane('p');
    Object.assign(pane.host, { clientWidth: 700, clientHeight: 400 });
    const fit = vi.spyOn(pane.fit, 'proposeDimensions').mockReturnValue({ cols: initial, rows: 21 });
    vi.mocked(manager.host.create).mockImplementationOnce(async (_id, _spec, cols, rows) => ({
      ok: true, session: { ...session('new'), cols, rows },
    }));
    const rows = Array.from({ length: 7 }, (_, i) => 'row' + i + '-'.repeat(85));
    await manager.start('p', launch, undefined, Promise.resolve(rows.join('\r\n') + '\r\nlast row'));
    const term = pane.term;
    const write = (text: string) => new Promise<void>((done) => term.write(text, done));
    const inherited = term.buffer.normal.cursorY;
    expect(inherited).toBe(initial === 70 ? 16 : 9);
    await write('PS> ');
    for (const cols of [145, 70, 120, 60]) {
      fit.mockReturnValue({ cols, rows: 21 });
      manager.layout('p', 'commit');
      // ConPTY has no copy of the history above its inherited cursor.
      // PSReadLine redraws typed input at the same absolute row after resizing.
      expect(term.buffer.normal.cursorY).toBe(inherited);
      await write(`\x1b[${inherited + 1};5Htyped`);
      const text = manager.bufferText('p').replaceAll('\n', '');
      expect(text).toContain(rows.join('') + 'last row');
      expect(text).toMatch(/restored.*PS> typed$/);
    }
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
    const reply = delayed<{ ok: true } & AttachSnapshot>();
    vi.spyOn(manager.host, 'attach').mockReturnValue(reply.promise);
    const attaching = manager.adopt('p', 'moved');
    expect(manager.sessionIdOf('p')).toBe('moved');
    manager.destroy('p', kill);
    reply.resolve({ ok: true, session: session('moved'), snapshot: 'stale', tailChars: 0, target: { cols: 120, rows: 30 } });
    expect(await attaching).toBe('cancelled');
    expect(manager.has('p')).toBe(false);
    expect(manager.host.kill).toHaveBeenCalledTimes(kill ? 1 : 0);
    expect(manager.host.create).not.toHaveBeenCalled();
  });

  it('exposes only outstanding host creations while a tab transfer needs their ids', async () => {
    const pending = delayed<{ ok: true; session: SessionInfo }>();
    vi.mocked(manager.host.create).mockReturnValueOnce(pending.promise);
    const start = manager.start('p', launch);
    expect(manager.pendingCreate('p')).toBe(pending.promise);
    pending.resolve({ ok: true, session: session('moved') });
    await start;
    expect(manager.pendingCreate('p')).toBeUndefined();
    expect(manager.sessionIdOf('p')).toBe('moved');
  });

  it('keeps the ordered tail of a shell that exited while a snapshot was being built', async () => {
    const listen = vi.spyOn(manager.host, 'listen');
    vi.spyOn(manager.host, 'attach').mockResolvedValue({
      ok: true, session: { ...session('done'), exited: true, exitCode: 5 }, snapshot: 'before', tailChars: 0, target: { cols: 120, rows: 30 },
    });
    expect(await manager.adopt('p', 'done')).toBe('attached');
    expect(manager.sessionIdOf('p')).toBe('done');
    const listener = listen.mock.calls[0][1];
    const written = new Promise<void>((done) => listener.onData(' and after', done));
    expect(listener.onExit(5)).toBe('retain');
    await written;
    expect(manager.bufferText('p')).toContain('before and after');
    expect(getState().runtime.p).toMatchObject({ status: 'exited', exitCode: 5, sessionId: undefined });
    expect(manager.sessionIdOf('p')).toBe('done');
    await manager.restart('p', launch);
    expect(manager.host.kill).toHaveBeenCalledExactlyOnceWith('done');
    expect(manager.sessionIdOf('p')).toBe('new');
  });

  it('releases a stopped mirror on close but hands it off intact on move', async () => {
    const listen = vi.spyOn(manager.host, 'listen');
    for (const id of ['p', 'q']) {
      vi.mocked(manager.host.create).mockResolvedValueOnce({ ok: true, session: session(id + '-shell') });
      await manager.start(id, launch);
      expect(listen.mock.calls.at(-1)![1].onExit(2)).toBe('retain');
      expect(manager.sessionIdOf(id)).toBe(id + '-shell');
      manager.destroy(id, id === 'p');
    }
    expect(manager.host.kill).toHaveBeenCalledExactlyOnceWith('p-shell');
  });

  it('forgets the mirror after host loss without overwriting a known exit code', async () => {
    const listen = vi.spyOn(manager.host, 'listen');
    await manager.start('p', launch);
    expect(listen.mock.calls[0][1].onExit(27)).toBe('retain');
    manager.hostRestarted();
    expect(manager.sessionIdOf('p')).toBeUndefined();
    expect(getState().runtime.p).toMatchObject({ status: 'exited', exitCode: 27 });
  });

  it('does not retain a mirror for an auto-closed pane', async () => {
    const listen = vi.spyOn(manager.host, 'listen');
    await manager.start('p', launch, { name: 'Test', id: 'test', commandline: 'cmd', shellKind: 'cmd', closeOnExit: 'always' });
    expect(listen.mock.calls[0][1].onExit(27)).toBeUndefined();
    expect(manager.sessionIdOf('p')).toBeUndefined();
  });

  it('can close or move a reserved shell without constructing a terminal or killing a transferred shell', () => {
    manager.reserve('p', 'live-p');
    manager.reserve('q', 'live-q');
    expect(manager.has('p')).toBe(false);
    expect(manager.sessionIdOf('q')).toBe('live-q');
    manager.destroy('p', true);
    manager.destroy('q', false);
    expect(manager.sessionIdOf('p')).toBeUndefined();
    expect(manager.sessionIdOf('q')).toBeUndefined();
    expect(manager.host.kill).toHaveBeenCalledExactlyOnceWith('live-p');
  });

  it('restarts a reserved shell exactly once and forgets other reservations after host loss', async () => {
    manager.reserve('p', 'live-p');
    manager.reserve('q', 'live-q');
    await manager.restart('p', launch);
    expect(manager.host.kill).toHaveBeenCalledExactlyOnceWith('live-p');
    expect(manager.host.create).toHaveBeenCalledOnce();
    expect(manager.sessionIdOf('p')).toBe('new');
    manager.hostRestarted();
    expect(manager.sessionIdOf('q')).toBeUndefined();
    expect(getState().runtime.q.status).toBe('exited');
    manager.destroy('q');
    expect(manager.host.kill).toHaveBeenCalledOnce();
  });

  it('shows a restart prompt without launching a missing transferred session', async () => {
    const pane = manager.ensure('p');
    manager.showStoppedShell('p', { name: 'Test', id: 'test', commandline: 'cmd', shellKind: 'cmd' });
    await new Promise<void>((done) => pane.term.write('', done));
    expect(getState().runtime.p.status).toBe('exited');
    expect(manager.bufferText('p')).toContain('Press Enter to restart');
    expect(manager.host.create).not.toHaveBeenCalled();
    await manager.restart('p', launch);
    expect(manager.host.create).toHaveBeenCalledOnce();
    expect(manager.bufferText('p')).not.toContain('Press Enter');
  });

  it('restores a stopped mirror without a new shell and ignores old history after restart', async () => {
    const pane = manager.ensure('p');
    const profile = { name: 'Test', id: 'test', commandline: 'cmd', shellKind: 'cmd' as const };
    await manager.showStoppedShell('p', profile, Promise.resolve('last output'));
    await new Promise<void>((done) => pane.term.write('', done));
    expect(manager.bufferText('p')).toContain('last output');
    expect(getState().runtime.p).toMatchObject({ status: 'exited', restored: true });
    expect(manager.host.create).not.toHaveBeenCalled();

    let finish!: (data: string) => void;
    const stopped = manager.showStoppedShell('p', profile, new Promise((resolve) => { finish = resolve; }));
    await manager.restart('p', launch);
    finish('late history');
    await stopped;
    await new Promise<void>((done) => pane.term.write('', done));
    expect(manager.bufferText('p')).not.toContain('late history');
    expect(manager.bufferText('p')).not.toContain('Press Enter');
    expect(manager.host.create).toHaveBeenCalledOnce();
  });

  it('preserves the previous dimensions during hidden reattachment', async () => {
    manager.reserve('p', 'existing');
    const listed = { ...session('existing'), cols: 88, rows: 25 };
    vi.spyOn(manager.host, 'attach').mockResolvedValue({ ok: true, session: listed, snapshot: 'same layout', tailChars: 0, target: { cols: 88, rows: 25 } });
    expect(await manager.adopt('p', 'existing', undefined, listed)).toBe('attached');
    expect(manager.host.attach).toHaveBeenCalledExactlyOnceWith('existing', 'p', 88, 25, manager.ensure('p').sixel);
    manager.destroy('p');
    expect(manager.host.kill).toHaveBeenCalledExactlyOnceWith('existing');
  });

  it.each(['', 'FGH'])('parses the snapshot and old-size tail %j before fitting an adopted pane', async (tail) => {
    const { pane } = openPane('p');
    Object.assign(pane.host, { clientWidth: 100, clientHeight: 100 });
    vi.spyOn(pane.fit, 'proposeDimensions').mockReturnValue({ cols: 5, rows: 3 });
    const listen = vi.spyOn(manager.host, 'listen');
    const resize = vi.spyOn(pane.term, 'resize');
    vi.spyOn(manager.host, 'attach').mockResolvedValue({
      ok: true, session: { ...session('live'), win32Input: true, cols: 8, rows: 3 },
      snapshot: tail ? 'ABCDE' : 'ABCDEFGH', tailChars: tail.length, target: { cols: 5, rows: 3 },
    });
    await manager.adopt('p', 'live');
    manager.layout('p');
    expect(manager.debugInfo('p')).toMatchObject({ win32: true, cols: 8, rows: 3 });
    const listener = listen.mock.calls[0][1];
    if (tail) {
      await new Promise<void>((done) => listener.onData(tail.slice(0, 1), done));
      manager.layout('p');
      expect(pane.term.cols).toBe(8);
      await new Promise<void>((done) => listener.onData(tail.slice(1), done));
    } else {
      await new Promise<void>((done) => pane.term.write('', done));
    }
    expect(resize.mock.calls).toEqual([[8, 3], [5, 3]]);
    expect(manager.bufferText('p').trim()).toBe('ABCDE');
    await new Promise<void>((done) => listener.onData('\x1b[?9001l', done));
    expect(manager.debugInfo('p')?.win32).toBe(false);
  });

  it.each(['', 'A'])('switches a hidden pane to the negotiated grid before new output, even with snapshot %j', async (snapshot) => {
    const { pane } = openPane('p');
    Object.assign(pane.host, { clientWidth: 100, clientHeight: 100 });
    vi.spyOn(pane.fit, 'proposeDimensions').mockReturnValue({ cols: 6, rows: 4 });
    const listen = vi.spyOn(manager.host, 'listen');
    const resize = vi.spyOn(manager.host, 'resize');
    const target = { cols: 5, rows: 3 };
    vi.spyOn(manager.host, 'attach').mockResolvedValue({
      ok: true, session: { ...session('live'), cols: 8, rows: 4 },
      snapshot, tailChars: snapshot.length, target,
    });
    await manager.adopt('p', 'live');
    manager.detach('p');
    const listener = listen.mock.calls[0][1];
    if (snapshot) listener.onData('B', vi.fn());
    await new Promise<void>((done) => listener.onData('\x1b[1;7HZ', done));
    expect(pane.term.cols).toBe(5);
    expect(pane.term.rows).toBe(3);
    expect(pane.term.buffer.active.getLine(0)?.translateToString(true)).toBe(snapshot ? 'AB  Z' : '    Z');
    expect(pane.lastSent).toEqual(target);
    expect(resize).not.toHaveBeenCalled();
  });

  it('sends a fresh resize when a pane grows back to its snapshot width before replay finishes', async () => {
    const { pane } = openPane('p');
    Object.assign(pane.host, { clientWidth: 100, clientHeight: 100 });
    const fit = vi.spyOn(pane.fit, 'proposeDimensions').mockReturnValue({ cols: 5, rows: 4 });
    const resize = vi.spyOn(manager.host, 'resize');
    vi.spyOn(manager.host, 'attach').mockResolvedValue({
      ok: true, session: { ...session('live'), cols: 8, rows: 4 },
      snapshot: 'old', tailChars: 0, target: { cols: 5, rows: 4 },
    });
    await manager.adopt('p', 'live');
    fit.mockReturnValue({ cols: 8, rows: 4 });
    await vi.waitFor(() => expect(resize).toHaveBeenCalledExactlyOnceWith('live', 8, 4));
    expect(pane.term.cols).toBe(8);
  });

  it('drains previously queued writes before resetting a reused terminal for another snapshot', async () => {
    const listen = vi.spyOn(manager.host, 'listen');
    await manager.start('p', launch);
    const done = vi.fn();
    listen.mock.calls[0][1].onData('A', done);
    vi.spyOn(manager.host, 'attach').mockResolvedValue({
      ok: true, session: session('new'), snapshot: 'A', tailChars: 1, target: { cols: 120, rows: 30 },
    });
    await manager.adopt('p', 'new');
    await new Promise<void>((resolve) => listen.mock.calls[1][1].onData('B', resolve));
    expect(done).toHaveBeenCalledOnce();
    expect(manager.bufferText('p').trim()).toBe('AB');
  });

  it('leaves device queries to the host while passing through other replies and user input', async () => {
    const pane = manager.ensure('p');
    const input = vi.spyOn(manager.host, 'input').mockImplementation(() => {});
    await manager.start('p', launch);
    expect(manager.host.create).toHaveBeenCalledWith('p', launch, 120, 30, pane.sixel);
    const write = (data: string) => new Promise<void>((done) => pane.term.write(data, done));
    await write('\x1b[c\x1b[>c\x1b[5n\x1b[6n\x1b[?6n');
    expect(input).not.toHaveBeenCalled();
    await write('\x1bP$qm\x1b\\');
    expect(input).toHaveBeenCalledWith('new', expect.stringContaining('\x1bP1$r'));
    input.mockClear();
    pane.term.input('\x1b[?1;2c', true);
    expect(input).toHaveBeenCalledExactlyOnceWith('new', '\x1b[?1;2c');
  });

  it('marks ordinary console keys as user input for fast echoes without duplicating or broadcasting them', async () => {
    const sibling = manager.ensure('q');
    const prototype: typeof sibling.term = Object.getPrototypeOf(sibling.term);
    const keyboard = vi.spyOn(prototype, 'attachCustomKeyEventHandler');
    const hostInput = vi.spyOn(manager.host, 'input').mockImplementation(() => {});
    const listen = vi.spyOn(manager.host, 'listen');
    vi.mocked(manager.host.create).mockResolvedValueOnce({ ok: true, session: session('other') });
    await manager.start('q', launch);
    await manager.start('p', launch);
    const pane = manager.ensure('p');
    const input = vi.spyOn(pane.term, 'input');
    const listener = listen.mock.calls[1][1];
    await new Promise<void>((done) => listener.onData('\x1b[?9001h', done));
    const onKey = keyboard.mock.calls[0][0];
    const fire = (type: string) => onKey({
      type, key: 'a', keyCode: 65, code: 'KeyA', preventDefault: vi.fn(), getModifierState: () => false,
    } as unknown as KeyboardEvent);
    expect(fire('keydown')).toBe(false);
    expect(fire('keypress')).toBe(false);
    expect(fire('keyup')).toBe(false);
    expect(input).toHaveBeenCalledExactlyOnceWith('\x1b[65;30;97;1;0;1_');
    expect(hostInput.mock.calls).toEqual([
      ['new', '\x1b[65;30;97;1;0;1_'],
      ['new', '\x1b[65;30;97;0;0;1_'],
    ]);
    // xterm now parses the next echo without waiting for a timer.
    const done = vi.fn();
    listener.onData('a', done);
    expect(done).toHaveBeenCalledOnce();
    expect(manager.bufferText('p').trim()).toBe('a');
    pane.term.input('command\r');
    expect(hostInput.mock.calls.slice(2)).toEqual([['new', 'command\r'], ['other', 'command\r']]);
    expect(getState().runtime.q.inputSincePrompt).toBe(true);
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

// Keep xterm's real addon manager and event subscriptions. Only replace DOM
// attachment and GPU activation in this Node test environment.
function openPane(id: string) {
  const pane = manager.ensure(id);
  const events: string[] = [];
  const container = {
    appendChild: () => Object.assign(pane.host, { isConnected: true }),
  } as unknown as HTMLElement;
  Object.assign(pane.host, {
    addEventListener: vi.fn(), clientWidth: 0,
    remove: () => {
      events.push('remove');
      Object.assign(pane.host, { isConnected: false });
    },
  });
  vi.spyOn(pane.term, 'open').mockImplementation(() => {});
  vi.spyOn(pane.term, 'refresh').mockImplementation(() => {});
  vi.spyOn(pane.term, 'blur').mockImplementation(() => { events.push('blur'); });
  const load = pane.term.loadAddon.bind(pane.term);
  vi.spyOn(pane.term, 'loadAddon').mockImplementation((addon) => {
    vi.spyOn(addon, 'activate').mockImplementation(() => {});
    load(addon);
  });
  manager.attach(id, container);
  return { pane, container, events };
}

describe('divider resizing', () => {
  async function dragPane(scrollback = 10000, lines = 1000) {
    const settings = createDefaultSettings();
    settings.terminal.scrollback = scrollback;
    manager.applySettings(settings, () => undefined);
    const { pane, container } = openPane('p');
    Object.assign(pane.host, { clientWidth: 900, clientHeight: 500 });
    const fit = vi.spyOn(pane.fit, 'proposeDimensions').mockReturnValue({ cols: 120, rows: 30 });
    const hostResize = vi.spyOn(manager.host, 'resize');
    await manager.start('p', launch);
    const data = Array.from({ length: lines }, (_, i) => 'line ' + i + ' xyz'.repeat(12) + '\r\n').join('');
    await new Promise<void>((done) => pane.term.write(data, done));
    const resize = vi.spyOn(pane.term, 'resize');
    const layout = (cols: number, mode: 'preview' | 'commit' = 'preview', rows = 30) => {
      fit.mockReturnValue({ cols, rows });
      return manager.layout('p', mode);
    };
    return { pane, resize, hostResize, layout, container };
  }

  it.each([[10000, 1000], [80, 80]])('previews changing widths and preserves history at a scrollback limit of %i', async (limit, lines) => {
    const { pane, resize, hostResize, layout } = await dragPane(limit, lines);
    const original = manager.bufferText('p');
    for (const cols of [32, 25, 60, 70, 110]) {
      expect(layout(cols)).toEqual({ cols, rows: 30 });
      expect(pane.term.cols).toBe(120);
    }
    expect(resize).not.toHaveBeenCalled();
    expect(hostResize).not.toHaveBeenCalled();
    layout(90, 'commit');
    manager.layout('p');
    expect(resize).toHaveBeenCalledExactlyOnceWith(90, 30);
    expect(hostResize).toHaveBeenCalledExactlyOnceWith('new', 90, 30);
    expect(pane.resizeTimer).toBeNull();
    expect(manager.bufferText('p')).toBe(original);
  });

  it('reflows neither grid when the divider returns to its start, and fits row-only changes live', async () => {
    const { resize, hostResize, layout } = await dragPane();
    layout(10);
    layout(120, 'commit');
    expect(resize).not.toHaveBeenCalled();
    expect(hostResize).not.toHaveBeenCalled();
    layout(120, 'preview', 25);
    layout(120, 'commit', 25);
    expect(resize).toHaveBeenCalledExactlyOnceWith(120, 25);
    expect(hostResize).toHaveBeenCalledExactlyOnceWith('new', 120, 25);
  });

  it('keeps short buffers live and commits only the final pending width', async () => {
    const { pane, resize, hostResize, layout } = await dragPane(10000, 4);
    layout(70);
    layout(90);
    expect(resize.mock.calls).toEqual([[70, 30], [90, 30]]);
    expect(hostResize).not.toHaveBeenCalled();
    layout(90, 'commit');
    expect(hostResize).toHaveBeenCalledExactlyOnceWith('new', 90, 30);
    expect(pane.resizeTimer).toBeNull();
  });

  it('does not drop normal scrollback while dragging over an alternate screen', async () => {
    const { pane, resize, hostResize, layout } = await dragPane(1000);
    const original = manager.bufferText('p');
    await new Promise<void>((done) => pane.term.write('\x1b[?1049hALT', done));
    layout(10);
    expect(resize).not.toHaveBeenCalled();
    layout(90, 'commit');
    expect(hostResize).toHaveBeenCalledExactlyOnceWith('new', 90, 30);
    await new Promise<void>((done) => pane.term.write('\x1b[?1049l', done));
    expect(manager.bufferText('p')).toBe(original);
  });

  it('discards intermediate measurements across detach, restart, host loss and destruction', async () => {
    const { pane, resize, hostResize, layout, container } = await dragPane();
    layout(25);
    manager.detach('p');
    expect(layout(80, 'commit')).toBeUndefined();
    expect(resize).not.toHaveBeenCalled();
    manager.attach('p', container);
    expect(pane.term.cols).toBe(80);
    expect(pane.resizeTimer).not.toBeNull();
    await manager.restart('p', launch);
    manager.hostRestarted();
    manager.destroy('p', false);
    expect(manager.layout('p', 'commit')).toBeUndefined();
    expect(hostResize).not.toHaveBeenCalled();
  });
});

describe('terminal settings and optional addons', () => {
  it('skips layout and palette churn on unrelated edits, and only refits changed fonts', () => {
    const pane = manager.ensure('p');
    const settings = createDefaultSettings();
    settings.schemes = [{ ...BUILTIN_SCHEMES[0], name: 'Edited', foreground: '#fa3210' }];
    settings.colorScheme = 'Edited';
    manager.applySettings(settings, () => undefined);
    const oldTheme = pane.term.options.theme;
    const ruler = pane.term.options.overviewRuler;
    const layout = vi.spyOn(manager, 'layout');
    const update = structuredClone(settings);
    update.gitStatus = !settings.gitStatus;
    update.terminal.cursorBlink = !settings.terminal.cursorBlink;
    manager.applySettings(update, () => undefined);
    expect(pane.term.options.cursorBlink).toBe(update.terminal.cursorBlink);
    expect(pane.term.options.theme).toBe(oldTheme);
    expect(pane.term.options.overviewRuler).toBe(ruler);
    expect(layout).not.toHaveBeenCalled();

    const recolored = structuredClone(update);
    recolored.schemes[0].foreground = '#123456';
    manager.applySettings(recolored, () => undefined);
    expect(pane.term.options.theme?.foreground).toBe('#123456');
    expect(layout).not.toHaveBeenCalled();
    const larger = structuredClone(recolored);
    larger.font.size++;
    manager.applySettings(larger, () => undefined);
    expect(layout).toHaveBeenCalledExactlyOnceWith('p');
    expect(pane.term.options.fontSize).toBe(larger.font.size);
    manager.changeFontSize('p', 2);
    manager.applySettings(structuredClone(larger), () => undefined);
    expect(pane.term.options.fontSize).toBe(larger.font.size + 2);
    expect(layout).toHaveBeenCalledTimes(2);
  });

  it('loads each Unicode provider once across repeated changes', () => {
    const { term } = manager.ensure('p');
    const load = vi.spyOn(term, 'loadAddon');
    const settings = createDefaultSettings();
    settings.terminal.unicodeVersion = 'graphemes';
    for (let i = 0; i < 3; i++) {
      manager.applySettings(settings, () => undefined);
      expect(term.unicode.activeVersion).toBe('15-graphemes');
      manager.applySettings(createDefaultSettings(), () => undefined);
      expect(term.unicode.activeVersion).toBe('11');
    }
    expect(load).toHaveBeenCalledOnce();
  });

  it('switches a live renderer at exactly the same output boundary as the host', async () => {
    const listen = vi.spyOn(manager.host, 'listen');
    await manager.start('p', launch);
    const { term } = manager.ensure('p');
    const stream = listen.mock.calls[0][1];
    const widths: number[] = [];
    const record = () => widths.push(term.buffer.active.cursorX);
    stream.onData('👩‍💻', record);
    const settings = createDefaultSettings();
    settings.terminal.unicodeVersion = 'graphemes';
    manager.applySettings(settings, () => undefined);
    expect(term.unicode.activeVersion).toBe('11');
    stream.onUnicodeVersion!('graphemes');
    stream.onData('\r\n👩‍💻', record);
    stream.onUnicodeVersion!('11');
    stream.onData('\r\n👩‍💻', record);
    await new Promise<void>((done) => term.write('', done));
    expect(widths).toEqual([4, 2, 4]);
  });

  it('only installs a serializer or search listener on first use and reuses them', async () => {
    const pane = manager.ensure('p');
    const load = vi.spyOn(pane.term, 'loadAddon');
    const results = vi.fn();
    const stop = manager.onFindResults('p', results);
    const options = { regex: false, caseSensitive: false, wholeWord: false };
    expect(manager.find('p', '', options, 1)).toBe(false);
    expect(results).toHaveBeenCalledWith({ resultIndex: -1, resultCount: 0 });
    expect(load).not.toHaveBeenCalled();
    await new Promise<void>((done) => pane.term.write('normal text', done));
    expect(manager.snapshot('p')).toContain('normal text');
    expect(manager.snapshot('p')).toContain('normal text');
    expect(load).toHaveBeenCalledOnce();
    manager.find('p', 'unmatched', options, 1);
    manager.find('p', 'unmatched', options, -1);
    expect(load).toHaveBeenCalledTimes(2);
    stop();
    manager.find('p', '', options, 1);
    expect(pane.findListeners.size).toBe(0);
  });
});

describe('Find lifetime', () => {
  const options = { regex: false, caseSensitive: false, wholeWord: false };

  it('drops the addon on the last unsubscribe and does not accumulate pane listeners', () => {
    const pane = manager.ensure('p');
    const original = pane.disposables.length;
    const first = manager.onFindResults('p', vi.fn());
    const second = manager.onFindResults('p', vi.fn());
    manager.find('p', 'miss', options, 1);
    const disposed = vi.spyOn(pane.search!.addon, 'dispose');
    first();
    expect(disposed).not.toHaveBeenCalled();
    second();
    expect(disposed).toHaveBeenCalledOnce();
    for (let i = 0; i < 12; i++) {
      manager.find('p', 'miss', options, -1);
      manager.clearFind('p');
    }
    expect(pane.search).toBeUndefined();
    expect(pane.disposables).toHaveLength(original);
  });

  it('resets invalid expressions and drops cached results on a terminal reset', () => {
    const pane = manager.ensure('p');
    const results = vi.fn();
    const stop = manager.onFindResults('p', results);
    manager.find('p', 'miss', options, 1);
    expect(manager.find('p', '[', { ...options, regex: true }, 1)).toBe(false);
    expect(pane.search).toBeUndefined();
    expect(results).toHaveBeenLastCalledWith({ resultIndex: -1, resultCount: 0 });
    manager.find('p', 'miss', options, 1);
    expect(pane.search).toBeDefined();
    pane.term.reset();
    expect(pane.search).toBeUndefined();
    stop();
  });

  it('coalesces large-history typing, while navigation, clearing and disposal cancel pending work', async () => {
    const pane = manager.ensure('p');
    const find = vi.spyOn(manager, 'find').mockReturnValue(true);
    manager.findAsYouType('p', 'small', options);
    expect(find).toHaveBeenCalledOnce();
    find.mockClear();
    pane.term.options.scrollback = 6000;
    await new Promise<void>((done) => pane.term.write('\r\n'.repeat(5100), done));
    vi.useFakeTimers();
    Object.assign(window, { clearTimeout, setTimeout });
    try {
      for (const term of ['n', 'ne', 'needle']) manager.findAsYouType('p', term, options);
      expect(find).not.toHaveBeenCalled();
      vi.advanceTimersByTime(40);
      expect(find).toHaveBeenCalledExactlyOnceWith('p', 'needle', options, 1, true);
      find.mockRestore();
      const actual = vi.spyOn(manager, 'find');
      manager.findAsYouType('p', 'pending', options);
      manager.find('p', 'pending', options, -1);
      manager.findAsYouType('p', 'more', options);
      manager.clearFind('p');
      manager.findAsYouType('p', 'last', options);
      manager.destroy('p', false);
      vi.advanceTimersByTime(400);
      expect(actual).toHaveBeenCalledExactlyOnceWith('p', 'pending', options, -1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('WebGL lifecycle', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    Object.assign(window, { clearTimeout, setTimeout });
  });

  afterEach(() => {
    for (let i = 0; i <= 12; i++) manager.destroy(String(i), false);
    vi.useRealTimers();
  });

  it('pauses cursor blink before detaching and reuses recently visible renderers', () => {
    const { pane, container, events } = openPane('p');
    const addon = pane.webgl!;
    const dispose = vi.spyOn(addon, 'dispose');
    manager.detach('p');
    expect(events).toEqual(['blur', 'remove']);
    vi.advanceTimersByTime(1000);
    manager.attach('p', container);
    vi.advanceTimersByTime(20_000);
    expect(pane.webgl).toBe(addon);
    expect(dispose).not.toHaveBeenCalled();
    manager.detach('p');
    vi.advanceTimersByTime(20_000);
    expect(pane.webgl).toBeNull();
    expect(dispose).toHaveBeenCalledOnce();
  });

  it('destroys detached renderers without leaving a pending eviction', () => {
    const { pane } = openPane('q');
    const dispose = vi.spyOn(pane.webgl!, 'dispose');
    manager.detach('q');
    manager.destroy('q', false);
    expect(dispose).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('avoids churn when passing quickly through extra tabs, then evicts the oldest idle renderer', () => {
    const panes = Array.from({ length: 8 }, (_, i) => {
      const { pane } = openPane(String(i));
      manager.detach(String(i));
      return pane;
    });
    const skipped = openPane('p');
    expect(skipped.pane.webgl).toBeNull();
    manager.detach('p');
    const visible = openPane('q');
    vi.advanceTimersByTime(200);
    expect(visible.pane.webgl).toBeTruthy();
    expect(skipped.pane.webgl).toBeNull();
    expect(panes[0].webgl).toBeNull();
    expect(panes.slice(1).every((pane) => pane.webgl)).toBe(true);
  });

  it('protects visible splits and falls back to the DOM at the context limit', () => {
    const panes = Array.from({ length: 13 }, (_, i) => openPane(String(i)).pane);
    vi.advanceTimersByTime(20_000);
    expect(panes.slice(0, 12).every((pane) => pane.webgl)).toBe(true);
    expect(panes[12].webgl).toBeNull();
  });

  it('disables acceleration for both visible and hidden terminals without reviving either', () => {
    const visible = openPane('p').pane;
    const hidden = openPane('q').pane;
    manager.detach('q');
    const settings = createDefaultSettings();
    settings.terminal.gpuAcceleration = 'off';
    manager.applySettings(settings, () => undefined);
    vi.advanceTimersByTime(20_000);
    expect(visible.webgl).toBeNull();
    expect(hidden.webgl).toBeNull();
    manager.applySettings(createDefaultSettings(), () => undefined);
    expect(visible.webgl).toBeTruthy();
    expect(hidden.webgl).toBeNull();
  });
});

describe('shell integration with a real renderer terminal', () => {
  const osc = (value: string, code = 633) => '\x1b]' + code + ';' + value + '\x07';
  const write = (data: string) => new Promise<void>((done) => manager.ensure('p').term.write(data, done));

  it('preserves escaped commands and paths, ignores redraws and reports one completion', async () => {
    const start = osc('A') + osc('P;Cwd=C:\\\\test;dir') + osc('B');
    await write(start + start + osc('E;echo\\x3b more;nonce') + '> echo\r\n' + osc('C'));
    expect(manager.debugInfo('p')?.commands).toBe(1);
    expect(getState().runtime.p).toMatchObject({
      commandRunning: true, currentCommand: 'echo; more', cwd: 'C:\\test;dir', integrated: true,
    });
    await write('alpha\r\nbeta\r\n' + osc('D;12;nonce') + osc('D;1') + osc('A', 133));
    expect(onCommandFinished).toHaveBeenCalledOnce();
    expect(manager.outputOf('p')).toBe('alpha\nbeta');
    expect(getState().runtime.p).toMatchObject({
      commandRunning: false, inputSincePrompt: false, lastCommand: { exitCode: 12, command: 'echo; more' },
    });
    expect(manager.ensure('p').term.markers).toHaveLength(3);
    await write('\x1bc');
    expect(manager.debugInfo('p')?.commands).toBe(0);
    expect(manager.outputOf('p')).toBeNull();
  });

  it('keeps an outer command through alternate-screen prompts and across a scrollback trim', async () => {
    const pane = manager.ensure('p');
    pane.term.resize(80, 5);
    pane.term.options.scrollback = 10;
    await write(osc('A') + osc('E;build') + '\r\n' + osc('C') + '\x1b[?1049h');
    await write(osc('A') + osc('E;alt') + osc('C') + osc('D;123'));
    expect(getState().runtime.p.currentCommand).toBe('build');
    expect(onCommandFinished).not.toHaveBeenCalled();
    await write('\x1b[?1049l' + 'work\r\n'.repeat(30) + osc('D;0') + osc('A'));
    expect(onCommandFinished).toHaveBeenCalledOnce();
    expect(getState().runtime.p.lastCommand).toMatchObject({ command: 'build', exitCode: 0 });
    expect(manager.outputOf('p')).toBeNull();
    expect(manager.debugInfo('p')?.commands).toBe(1);
    expect(pane.term.markers).toHaveLength(1);
  });

  it('finishes an unterminated record on the next prompt and clears markers before restart', async () => {
    await write(osc('A', 133) + osc('E;first') + '\r\n' + osc('C', 133) + 'output\r\n' + osc('A', 133));
    expect(manager.outputOf('p')).toBe('output');
    expect(onCommandFinished).toHaveBeenCalledOnce();
    const term = manager.ensure('p').term;
    const old = [...term.markers];
    await manager.restart('p', launch);
    expect(manager.debugInfo('p')?.commands).toBe(0);
    expect(old.length).toBeGreaterThan(0);
    expect(old.every((marker) => marker.isDisposed)).toBe(true);
  });

  it('coalesces repeated OSC title and progress updates in one parse batch and preserves clear progress', async () => {
    manager.ensure('p');
    const onChange = vi.fn();
    const unsubscribe = useApp.subscribe(onChange);
    try {
      let burst = '';
      for (let i = 1; i <= 40; i++) {
        burst += `\x1b]0;Step ${i}\x07\x1b]9;4;1;${i}\x07`;
      }
      burst += '\x1b]2;Final Title\x07\x1b]9;4;2;88\x07';
      await write(burst);
      expect(onChange).toHaveBeenCalledOnce();
      expect(getState().runtime.p).toMatchObject({ title: 'Final Title', progress: { state: 2, value: 88 } });

      // Non-zero progress followed by clear (9;4;0) in the same batch clears progress in one update.
      onChange.mockClear();
      await write('\x1b]9;4;1;50\x07\x1b]9;4;1;75\x07\x1b]9;4;0\x07');
      expect(onChange).toHaveBeenCalledOnce();
      expect(getState().runtime.p.progress).toBeUndefined();

      // Already cleared: set + clear in one batch produces no store churn; empty title is preserved.
      onChange.mockClear();
      await write('\x1b]9;4;1;30\x07\x1b]9;4;0\x07');
      expect(onChange).not.toHaveBeenCalled();
      expect(getState().runtime.p.progress).toBeUndefined();

      await write('\x1b]9;4;1;45\x07');
      expect(getState().runtime.p.progress).toEqual({ state: 1, value: 45 });
      await write('\x1b]9;4;0\x07\x1b]0;\x07');
      expect(getState().runtime.p.progress).toBeUndefined();
      expect(getState().runtime.p.title).toBe('');
    } finally {
      unsubscribe();
    }
  });

  it('flushes pending title and progress before command finish, notification, and cwd boundaries', async () => {
    const observed: Array<{ event: string; title?: string; progress?: { state: number; value: number }; cwd?: string }> = [];
    const notify = vi.fn((paneId: string) => {
      const rt = getState().runtime[paneId];
      observed.push({ event: 'notify', title: rt.title, progress: rt.progress, cwd: rt.cwd });
    });
    const finished = vi.fn((paneId: string) => {
      const rt = getState().runtime[paneId];
      observed.push({ event: 'finished', title: rt.title, progress: rt.progress, cwd: rt.cwd });
    });
    manager.init({
      settings: createDefaultSettings(), windowsBuild: 26100,
      hooks: { isPaneVisible: () => true, closePane: vi.fn(), onCommandFinished: finished, notify, broadcastTargets: () => [] } as unknown as ManagerHooks,
    });

    await write(
      osc('A') + osc('E;cargo test') + '\r\n' + osc('C')
      + '\x1b]0;Ignored 1\x07\x1b]0;Title At Finish\x07\x1b]9;4;1;20\x07\x1b]9;4;1;95\x07'
      + osc('D;0')
      + '\x1b]0;Title Before Osc777\x07\x1b]777;notify;Build;Passed\x07'
      + '\x1b]0;Title Before Osc9\x07\x1b]9;Done message\x07'
      + '\x1b]0;Idle Title\x07\x1b]9;4;0\x07',
    );

    expect(finished).toHaveBeenCalledOnce();
    expect(notify).toHaveBeenCalledTimes(2);
    expect(observed).toEqual([
      { event: 'finished', title: 'Title At Finish', progress: { state: 1, value: 95 }, cwd: undefined },
      { event: 'notify', title: 'Title Before Osc777', progress: { state: 1, value: 95 }, cwd: undefined },
      { event: 'notify', title: 'Title Before Osc9', progress: { state: 1, value: 95 }, cwd: undefined },
    ]);
    expect(getState().runtime.p).toMatchObject({
      title: 'Idle Title',
      progress: undefined,
      commandRunning: false,
      lastCommand: { command: 'cargo test', exitCode: 0 },
    });
  });

  it('keeps queued progress cleared after exit and still delivers the final title and acknowledgement', async () => {
    const listen = vi.spyOn(manager.host, 'listen');
    await manager.start('p', launch);
    const listener = listen.mock.calls[0][1];
    const done = vi.fn();
    listener.onData(osc('last output', 2) + osc('4;1;92', 9), done);
    expect(listener.onExit(3)).toBe('retain');
    await write('');
    expect(done).toHaveBeenCalledOnce();
    expect(getState().runtime.p).toMatchObject({ title: 'last output', status: 'exited', exitCode: 3, commandRunning: false });
    expect(getState().runtime.p.progress).toBeUndefined();
  });

  it('keeps each bell in order with the title, working directory and progress reported at that point', async () => {
    const settings = createDefaultSettings();
    settings.terminal.bell.taskbar = false;
    manager.init({
      settings, windowsBuild: 26100,
      hooks: { isPaneVisible: () => false } as unknown as ManagerHooks,
    });
    manager.ensure('p').startedAt = Date.now() - 4000;
    const events: Array<[string | undefined, string | undefined, number | undefined]> = [];
    const off = manager.onBellFlash('p', () => {
      const { title, cwd, progress } = getState().runtime.p;
      events.push([title, cwd, progress?.value]);
    });
    try {
      await write(osc('Build', 2) + osc('9;C:\\work', 9) + osc('4;1;21', 9) + '\x07'
        + osc('Test', 0) + osc('4;1;75', 9) + '\x07' + osc('Idle', 2) + osc('4;0', 9));
      expect(events).toEqual([['Build', 'C:\\work', 21], ['Test', 'C:\\work', 75]]);
      expect(getState().runtime.p).toMatchObject({ title: 'Idle', activity: true, bell: true, progress: undefined });
      expect(getState().runtime.q).toEqual(createRuntime());
    } finally {
      off();
    }
  });

  it('coalesces repeated scroll-driven sticky updates per parse batch while tracking interactive scroll', async () => {
    const pane = manager.ensure('p');
    pane.term.resize(80, 5);
    pane.term.options.scrollback = 30;
    await write('pad\r\n'.repeat(12) + osc('A') + osc('E;long-job') + '\r\n' + osc('C') + 'line\r\n'.repeat(20));
    const initialPromptLine = pane.tracker.current!.prompt.line;
    pane.term.scrollToLine(initialPromptLine + 2);

    const seen: Array<{ command: string; promptLine: number } | null> = [];
    const off = manager.onSticky('p', (sticky) => {
      seen.push(sticky ? { command: sticky.command, promptLine: sticky.promptLine } : null);
    });
    expect(seen).toEqual([{ command: 'long-job', promptLine: initialPromptLine }]);
    seen.length = 0;

    // 6 lines trim scrollback while scrolled up: promptLine shifts internally per trimmed line, emitted once for the batch.
    const beforeLine = pane.tracker.current!.prompt.line;
    await write('more\r\n'.repeat(6));
    const afterLine = pane.tracker.current!.prompt.line;
    expect(afterLine).toBeLessThan(beforeLine);
    expect(seen).toEqual([{ command: 'long-job', promptLine: afterLine }]);

    // Interactive scroll to bottom flushes via microtask and clears the sticky header.
    seen.length = 0;
    manager.scroll('p', 'bottom');
    await Promise.resolve();
    expect(seen).toEqual([null]);
    off();
  });

  it('keeps old presentation suppressed if host loss interrupts a restart while xterm drains', async () => {
    const listen = vi.spyOn(manager.host, 'listen');
    await manager.start('p', launch);
    const done = vi.fn();
    listen.mock.calls[0][1].onData(osc('Stale', 2) + osc('4;1;77', 9), done);
    const restarting = manager.restart('p', launch);
    manager.hostRestarted();
    await restarting;
    await write('');
    expect(done).toHaveBeenCalledOnce();
    expect(getState().runtime.p).toMatchObject({ status: 'exited', exitCode: -1 });
    expect(getState().runtime.p.title).toBeUndefined();
    expect(getState().runtime.p.progress).toBeUndefined();

    await manager.start('p', launch);
    await write(osc('Current', 2) + osc('4;1;23', 9));
    expect(getState().runtime.p).toMatchObject({ title: 'Current', progress: { state: 1, value: 23 } });
  });

  it('keeps overlapping restart barriers in order without swallowing the next session title', async () => {
    const listen = vi.spyOn(manager.host, 'listen');
    await manager.start('p', launch);
    const first = manager.restart('p', launch);
    const stale = write(osc('Obsolete', 0));
    const second = manager.restart('p', launch);
    await Promise.all([first, stale, second]);
    expect(getState().runtime.p.title).toBeUndefined();
    expect(listen).toHaveBeenCalledTimes(2);
    await write(osc('Fresh', 0));
    expect(getState().runtime.p.title).toBe('Fresh');
  });

  it('discards stale presentation updates across restart, adopt reset, exit, and pane disposal', async () => {
    const listen = vi.spyOn(manager.host, 'listen');
    await manager.start('p', launch);
    const listener = listen.mock.calls[0][1];

    // Queued old OSC progress/title must not bleed past restart().
    const done = vi.fn();
    listener.onData('\x1b]0;Stale Title\x07\x1b]9;4;1;77\x07old output\r\n', done);
    await manager.restart('p', launch);
    expect(done).toHaveBeenCalledOnce();
    expect(getState().runtime.p.progress).toBeUndefined();
    expect(getState().runtime.p.title).toBeUndefined();

    // Queued old write before adopt() still ACKs in order and discards old presentation on reset.
    const oldListener = listen.mock.calls[1][1];
    const oldDone = vi.fn();
    oldListener.onData('\x1b]0;Pre-Adopt\x07\x1b]9;4;1;60\x07', oldDone);
    vi.spyOn(manager.host, 'attach').mockResolvedValue({
      ok: true, session: session('moved'), snapshot: '\x1b]0;Adopted Title\x07hello', tailChars: 0, target: { cols: 120, rows: 30 },
    });
    expect(await manager.adopt('p', 'moved')).toBe('attached');
    await new Promise<void>((resolve) => manager.ensure('p').term.write('', resolve));
    expect(oldDone).toHaveBeenCalledOnce();
    expect(getState().runtime.p.title).toBe('Adopted Title');
    expect(getState().runtime.p.progress).toBeUndefined();

    // Synchronous fast-echo path flushes title before returning, and exit clears progress.
    const movedListener = listen.mock.calls[2][1];
    manager.ensure('p').term.input('x');
    const fastDone = vi.fn();
    movedListener.onData('\x1b]0;Fast Echo Title\x07\x1b]9;4;1;42\x07x', fastDone);
    expect(fastDone).toHaveBeenCalledOnce();
    expect(getState().runtime.p).toMatchObject({ title: 'Fast Echo Title', progress: { state: 1, value: 42 } });
    expect(movedListener.onExit(3)).toBe('retain');
    expect(getState().runtime.p).toMatchObject({ status: 'exited', exitCode: 3, title: 'Fast Echo Title', progress: undefined });

    // Disposal + id reuse never lets a pending microtask from the old pane affect the new one.
    const pane = manager.ensure('p');
    const offSticky = manager.onSticky('p', vi.fn());
    pane.term.scrollLines(-1);
    manager.destroy('p', false);
    offSticky();
    setState((state) => ({ runtime: { ...state.runtime, p: createRuntime() } }));
    manager.ensure('p');
    await Promise.resolve();
    expect(getState().runtime.p.title).toBeUndefined();
    expect(getState().runtime.p.progress).toBeUndefined();
  });

  function setupControlCallbacks(visible = false) {
    const notify = vi.fn();
    const finished = vi.fn();
    const beep = vi.fn();
    const flashFrame = vi.fn();
    const bellFlash = vi.fn();
    Object.assign(window, { lookout: { beep, flashFrame } });
    const settings = createDefaultSettings();
    settings.terminal.bell.sound = true;
    settings.terminal.bell.taskbar = true;
    settings.terminal.bell.visual = true;
    manager.init({
      settings, windowsBuild: 26200,
      hooks: {
        isPaneVisible: () => visible,
        closePane: vi.fn(),
        restartPane: vi.fn(),
        onCommandFinished: finished,
        notify,
        broadcastTargets: () => [],
      } as unknown as ManagerHooks,
    });
    const prevFlags = getState().flags;
    setState({ flags: { ...prevFlags, focused: false } });
    manager.ensure('p');
    const offBell = manager.onBellFlash('p', bellFlash);
    return {
      notify, finished, beep, flashFrame, bellFlash,
      cleanup: () => {
        offBell();
        setState({ flags: prevFlags });
      },
    };
  }

  it('suppresses queued control state when host loss interrupts a restart and restores fresh events afterwards', async () => {
    const spies = setupControlCallbacks(false);
    try {
      const create = vi.mocked(manager.host.create)
        .mockResolvedValueOnce({ ok: true, session: { ...session('s1'), cwd: 'C:\\work' } })
        .mockResolvedValueOnce({ ok: true, session: { ...session('s2'), cwd: 'C:\\fresh' } });
      const listen = vi.spyOn(manager.host, 'listen');
      await manager.start('p', launch);
      manager.ensure('p').startedAt = Date.now() - 4000;
      const done = vi.fn();
      listen.mock.calls[0][1].onData(
        osc('StaleTitle', 2) + osc('4;1;77', 9) + osc('A') + osc('E;dangerous-cmd') + osc('C')
        + osc('P;Cwd=C:\\stale-dir') + osc('file:///C:/stale-osc7', 7) + osc('9;C:\\stale-osc9', 9)
        + osc('notify;StaleTitle;StaleBody', 777) + '\x07\x1b[?9001h',
        done,
      );
      const restarting = manager.restart('p', launch);
      manager.hostRestarted();
      await restarting;
      await write('');

      expect(done).toHaveBeenCalledOnce();
      expect(create).toHaveBeenCalledOnce();
      const crashed = getState().runtime.p;
      expect(crashed).toMatchObject({
        status: 'exited', exitCode: -1, cwd: 'C:\\work',
        commandRunning: false, bell: false, activity: false,
      });
      expect(crashed.currentCommand).toBeUndefined();
      expect(crashed.commandStartedAt).toBeUndefined();
      expect(crashed.title).toBeUndefined();
      expect(crashed.progress).toBeUndefined();
      expect(crashed.lastCommand).toBeUndefined();
      expect(manager.debugInfo('p')).toMatchObject({ win32: false, commands: 0 });
      expect(spies.notify).not.toHaveBeenCalled();
      expect(spies.finished).not.toHaveBeenCalled();
      expect(spies.beep).not.toHaveBeenCalled();
      expect(spies.flashFrame).not.toHaveBeenCalled();
      expect(spies.bellFlash).not.toHaveBeenCalled();

      // Fresh launch afterwards must still process new control events normally.
      await manager.restart('p', launch);
      await write(
        osc('FreshTitle', 2) + osc('4;1;25', 9) + osc('A') + osc('E;fresh-cmd') + osc('C')
        + 'ok\r\n' + osc('D;0') + osc('file:///C:/fresh-live', 7) + osc('notify;Fresh;Done', 777) + '\x07\x1b[?9001h',
      );
      expect(getState().runtime.p).toMatchObject({
        sessionId: 's2', status: 'running', title: 'FreshTitle', progress: { state: 1, value: 25 },
        cwd: 'C:\\fresh-live', commandRunning: false, bell: true,
        lastCommand: { command: 'fresh-cmd', exitCode: 0 },
      });
      expect(manager.debugInfo('p')).toMatchObject({ win32: true, commands: 1 });
      expect(spies.notify).toHaveBeenCalledExactlyOnceWith('p', 'Fresh', 'Done');
      expect(spies.finished).toHaveBeenCalledOnce();
      expect(spies.beep).toHaveBeenCalledOnce();
      expect(spies.flashFrame).toHaveBeenCalledOnce();
      expect(spies.bellFlash).toHaveBeenCalledOnce();
    } finally {
      spies.cleanup();
    }
  });

  it('clears prior transient state and suppresses queued old writes across a normal restart', async () => {
    const spies = setupControlCallbacks(false);
    try {
      vi.mocked(manager.host.create)
        .mockResolvedValueOnce({ ok: true, session: { ...session('s1'), cwd: 'C:\\work' } })
        .mockResolvedValueOnce({ ok: true, session: { ...session('s2'), cwd: 'C:\\fresh' } });
      const listen = vi.spyOn(manager.host, 'listen');
      await manager.start('p', launch);
      manager.ensure('p').startedAt = Date.now() - 4000;

      // Commit real state in session 1 first to verify fresh launches start clean.
      await write(
        osc('OldTitle', 2) + osc('4;1;60', 9) + osc('A') + osc('E;prior-cmd') + osc('C')
        + 'prior\r\n' + osc('D;7') + osc('P;Cwd=C:\\prior') + '\x07\x1b[?9001h',
      );
      expect(getState().runtime.p).toMatchObject({
        title: 'OldTitle', bell: true, activity: true, cwd: 'C:\\prior',
        lastCommand: { command: 'prior-cmd', exitCode: 7 },
      });
      spies.notify.mockClear();
      spies.finished.mockClear();
      spies.beep.mockClear();
      spies.flashFrame.mockClear();
      spies.bellFlash.mockClear();

      // Queue additional old writes that have not been parsed yet when restart() runs.
      const done = vi.fn();
      listen.mock.calls[0][1].onData(
        osc('QueuedTitle', 2) + osc('A') + osc('E;old-cmd') + osc('C') + 'old output\r\n' + osc('D;42')
        + osc('P;Cwd=C:\\stale') + osc('file:///C:/stale7', 7) + osc('notify;Old;Done', 777)
        + osc('LateOsc9', 9) + '\x07\x1b[?9001h',
        done,
      );
      await manager.restart('p', launch);

      expect(done).toHaveBeenCalledOnce();
      const fresh = getState().runtime.p;
      expect(fresh).toMatchObject({
        sessionId: 's2', status: 'running', cwd: 'C:\\fresh',
        commandRunning: false, inputSincePrompt: false, bell: false, activity: false, restored: false,
      });
      expect(fresh.title).toBeUndefined();
      expect(fresh.progress).toBeUndefined();
      expect(fresh.currentCommand).toBeUndefined();
      expect(fresh.commandStartedAt).toBeUndefined();
      expect(fresh.lastCommand).toBeUndefined();
      expect(manager.debugInfo('p')).toMatchObject({ win32: false, commands: 0 });
      expect(manager.bufferText('p')).not.toContain('old output');
      expect(spies.finished).not.toHaveBeenCalled();
      expect(spies.notify).not.toHaveBeenCalled();
      expect(spies.beep).not.toHaveBeenCalled();
      expect(spies.flashFrame).not.toHaveBeenCalled();
      expect(spies.bellFlash).not.toHaveBeenCalled();
    } finally {
      spies.cleanup();
    }
  });

  it('suppresses queued writes after live host loss and cleans transient state on immediate start()', async () => {
    const spies = setupControlCallbacks(false);
    try {
      vi.mocked(manager.host.create)
        .mockResolvedValueOnce({ ok: true, session: { ...session('s1'), cwd: 'C:\\work' } })
        .mockResolvedValueOnce({ ok: true, session: { ...session('s2'), cwd: 'C:\\recovered' } });
      const listen = vi.spyOn(manager.host, 'listen');
      await manager.start('p', launch);
      manager.ensure('p').startedAt = Date.now() - 4000;

      const done = vi.fn();
      listen.mock.calls[0][1].onData(
        osc('StaleAfterCrash', 2) + osc('4;1;88', 9) + osc('A') + osc('E;crashed-cmd') + osc('C')
        + 'crash out\r\n' + osc('D;9') + osc('A') + osc('E;still-running') + osc('C')
        + osc('file:///C:/crashed', 7) + osc('notify;Crash;Msg', 777) + '\x07\x1b[?9001h',
        done,
      );
      manager.hostRestarted();
      await write('');

      expect(done).toHaveBeenCalledOnce();
      const crashed = getState().runtime.p;
      expect(crashed).toMatchObject({
        status: 'exited', exitCode: -1, cwd: 'C:\\work',
        commandRunning: false, bell: false, activity: false,
      });
      expect(crashed.title).toBeUndefined();
      expect(crashed.progress).toBeUndefined();
      expect(crashed.currentCommand).toBeUndefined();
      expect(crashed.lastCommand).toBeUndefined();
      expect(manager.debugInfo('p')).toMatchObject({ win32: false, commands: 0 });
      expect(spies.notify).not.toHaveBeenCalled();
      expect(spies.finished).not.toHaveBeenCalled();
      expect(spies.beep).not.toHaveBeenCalled();
      expect(spies.flashFrame).not.toHaveBeenCalled();
      expect(spies.bellFlash).not.toHaveBeenCalled();

      // Immediate start() after hostRestarted() without waiting for drain first still blocks old writes.
      const done2 = vi.fn();
      await manager.start('p', launch);
      listen.mock.calls[1][1].onData(osc('BeforeSecondCrash', 2) + osc('A') + osc('E;stale2') + osc('C') + '\x07', done2);
      manager.hostRestarted();
      vi.mocked(manager.host.create).mockResolvedValueOnce({ ok: true, session: { ...session('s3'), cwd: 'C:\\clean' } });
      await manager.start('p', launch);
      expect(done2).toHaveBeenCalledOnce();
      const recovered = getState().runtime.p;
      expect(recovered).toMatchObject({
        sessionId: 's3', status: 'running', cwd: 'C:\\clean',
        commandRunning: false, bell: false, activity: false,
      });
      expect(recovered.title).toBeUndefined();
      await write(osc('LiveAgain', 2));
      expect(getState().runtime.p.title).toBe('LiveAgain');
    } finally {
      spies.cleanup();
    }
  });

  it('suppresses queued adopt writes on host loss while preserving legitimate replay on reused xterms', async () => {
    const spies = setupControlCallbacks(false);
    try {
      vi.mocked(manager.host.create).mockResolvedValueOnce({ ok: true, session: { ...session('s1'), cwd: 'C:\\s1' } });
      const attach = vi.spyOn(manager.host, 'attach');
      const listen = vi.spyOn(manager.host, 'listen');
      await manager.start('p', launch);
      manager.ensure('p').startedAt = Date.now() - 4000;

      // Commit stale session-1 state, then queue stale session-1 writes before adopt().
      await write(osc('S1Title', 2) + osc('A') + osc('E;s1-done') + osc('C') + 'x\r\n' + osc('D;1') + '\x07');
      spies.notify.mockClear();
      spies.finished.mockClear();
      spies.beep.mockClear();
      spies.flashFrame.mockClear();
      spies.bellFlash.mockClear();

      const oldDone = vi.fn();
      listen.mock.calls[0][1].onData(
        osc('QueuedS1', 2) + osc('A') + osc('E;s1-queued') + osc('C') + osc('D;5')
        + osc('file:///C:/stale-s1', 7) + osc('notify;S1;Queued', 777) + '\x07',
        oldDone,
      );
      attach.mockResolvedValueOnce({
        ok: true,
        session: { ...session('s2'), cwd: 'C:\\s2', win32Input: true },
        snapshot: 'replayed history\r\n' + osc('AdoptedTitle', 2) + osc('P;Cwd=C:\\s2-live'),
        tailChars: 4,
        target: { cols: 120, rows: 30 },
      });
      expect(await manager.adopt('p', 's2')).toBe('attached');
      await new Promise<void>((resolve) =>
        listen.mock.calls[1][1].onData('tail' + osc('A') + osc('E;live-cmd') + osc('C'), resolve),
      );

      expect(oldDone).toHaveBeenCalledOnce();
      expect(manager.bufferText('p')).toContain('replayed history');
      expect(manager.bufferText('p')).toContain('tail');
      const adopted = getState().runtime.p;
      expect(adopted).toMatchObject({
        sessionId: 's2', status: 'running', title: 'AdoptedTitle', cwd: 'C:\\s2-live',
        commandRunning: true, currentCommand: 'live-cmd', bell: false, activity: false,
      });
      expect(adopted.lastCommand).toBeUndefined();
      expect(manager.debugInfo('p')?.win32).toBe(true);
      expect(spies.notify).not.toHaveBeenCalled();
      expect(spies.finished).not.toHaveBeenCalled();
      expect(spies.beep).not.toHaveBeenCalled();
      expect(spies.bellFlash).not.toHaveBeenCalled();

      // Now interrupt a reused-xterm adopt() with hostRestarted() before the barrier retires.
      listen.mock.calls[1][1].onData('old-s2', vi.fn());
      attach.mockResolvedValueOnce({
        ok: true,
        session: { ...session('s3'), cwd: 'C:\\s3', win32Input: true },
        snapshot: 'snap-s3',
        tailChars: 0,
        target: { cols: 120, rows: 30 },
      });
      expect(await manager.adopt('p', 's3')).toBe('attached');
      const adoptDone = vi.fn();
      listen.mock.calls[2][1].onData(
        osc('StaleAdoptTitle', 2) + osc('4;1;55', 9) + osc('A') + osc('E;adopt-cmd') + osc('C')
        + osc('file:///C:/stale-adopt', 7) + osc('notify;Adopt;Stale', 777) + '\x07\x1b[?9001h',
        adoptDone,
      );
      manager.hostRestarted();
      await write('');

      expect(adoptDone).toHaveBeenCalledOnce();
      const interrupted = getState().runtime.p;
      expect(interrupted).toMatchObject({
        status: 'exited', exitCode: -1, cwd: 'C:\\s3',
        commandRunning: false, bell: false, activity: false,
      });
      expect(interrupted.title).toBeUndefined();
      expect(interrupted.progress).toBeUndefined();
      expect(interrupted.currentCommand).toBeUndefined();
      expect(manager.debugInfo('p')).toMatchObject({ win32: false, commands: 1 });
      expect(manager.ensure('p').tracker.current?.command).toBe('live-cmd');
      expect(spies.notify).not.toHaveBeenCalled();
      expect(spies.beep).not.toHaveBeenCalled();
      expect(spies.flashFrame).not.toHaveBeenCalled();
      expect(spies.bellFlash).not.toHaveBeenCalled();
    } finally {
      spies.cleanup();
    }
  });

  it('prevents delayed natural exit writes from leaking commandRunning or side effects while keeping exit output and title', async () => {
    const spies = setupControlCallbacks(false);
    try {
      vi.mocked(manager.host.create)
        .mockResolvedValueOnce({ ok: true, session: { ...session('s1'), cwd: 'C:\\work' } })
        .mockResolvedValueOnce({ ok: true, session: { ...session('s2'), cwd: 'C:\\fresh' } });
      const listen = vi.spyOn(manager.host, 'listen');
      await manager.start('p', launch);
      manager.ensure('p').startedAt = Date.now() - 4000;

      const listener = listen.mock.calls[0][1];
      const done = vi.fn();
      listener.onData(
        osc('Final Title', 2) + osc('4;1;92', 9) + osc('A') + osc('E;exit 1') + osc('C') + 'bye'
        + osc('file:///C:/late', 7) + osc('notify;Late;Body', 777) + '\x07\x1b[?9001h',
        done,
      );
      expect(listener.onExit(1)).toBe('retain');
      await write('');

      expect(done).toHaveBeenCalledOnce();
      expect(manager.bufferText('p')).toContain('bye');
      expect(manager.bufferText('p')).toContain('[process exited with code 1]');
      const exited = getState().runtime.p;
      expect(exited).toMatchObject({
        status: 'exited', exitCode: 1, title: 'Final Title', cwd: 'C:\\work',
        commandRunning: false, inputSincePrompt: false, bell: false, activity: false,
      });
      expect(exited.progress).toBeUndefined();
      expect(exited.currentCommand).toBeUndefined();
      expect(exited.commandStartedAt).toBeUndefined();
      expect(exited.lastCommand).toBeUndefined();
      expect(manager.debugInfo('p')).toMatchObject({ win32: false, commands: 0 });
      expect(spies.notify).not.toHaveBeenCalled();
      expect(spies.finished).not.toHaveBeenCalled();
      expect(spies.beep).not.toHaveBeenCalled();
      expect(spies.flashFrame).not.toHaveBeenCalled();
      expect(spies.bellFlash).not.toHaveBeenCalled();

      // Restarting after natural exit clears the old final title and exit status cleanly.
      await manager.restart('p', launch);
      const restarted = getState().runtime.p;
      expect(restarted).toMatchObject({
        sessionId: 's2', status: 'running', cwd: 'C:\\fresh',
        commandRunning: false, bell: false, activity: false,
      });
      expect(restarted.title).toBeUndefined();
      expect(restarted.exitCode).toBeUndefined();

      // Exiting while a command was already parsed as running also clears running command metadata.
      await write(osc('A') + osc('E;sleep 60') + osc('C'));
      expect(getState().runtime.p).toMatchObject({ commandRunning: true, currentCommand: 'sleep 60' });
      expect(listen.mock.calls[1][1].onExit(2)).toBe('retain');
      const exitedAfterRun = getState().runtime.p;
      expect(exitedAfterRun).toMatchObject({
        status: 'exited', exitCode: 2, commandRunning: false, inputSincePrompt: false,
      });
      expect(exitedAfterRun.currentCommand).toBeUndefined();
      expect(exitedAfterRun.commandStartedAt).toBeUndefined();
      expect(exitedAfterRun.progress).toBeUndefined();
    } finally {
      spies.cleanup();
    }
  });
});
