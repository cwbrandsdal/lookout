import { describe, expect, it, vi } from 'vitest';
import * as headlessModule from '@xterm/headless';
import type { IDecoration, IDecorationOptions, IMarker } from '@xterm/xterm';

import { CommandTracker, type CommandRecord, type CommandTrackableTerminal } from './command-tracker';

type HeadlessCtor = typeof headlessModule.Terminal;
const HeadlessTerminal: HeadlessCtor =
  typeof headlessModule.Terminal === 'function'
    ? headlessModule.Terminal
    : (headlessModule as unknown as { default: { Terminal: HeadlessCtor } }).default.Terminal;

type HeadlessTerm = InstanceType<HeadlessCtor>;

function writeAndParse(term: HeadlessTerm, data: string): Promise<void> {
  return new Promise((resolve) => term.write(data, resolve));
}

function unescapeOsc633(value: string): string {
  if (!value.includes('\\')) return value;
  return value.replace(/\\(\\|x([0-9a-fA-F]{2}))/g, (_m, _e: string, hex?: string) =>
    hex ? String.fromCharCode(parseInt(hex, 16)) : '\\',
  );
}

interface FakeDecoration {
  marker: IMarker;
  options: IDecorationOptions;
  disposed: boolean;
  disposedAtLine: number | null;
  fireRender: (el: HTMLElement) => void;
  decoration: IDecoration;
}

function attachFakeDecorations(term: HeadlessTerm) {
  const created: FakeDecoration[] = [];
  const trackable = term as CommandTrackableTerminal;
  trackable.registerDecoration = ((options: IDecorationOptions): IDecoration | undefined => {
    if (options.marker.isDisposed) return undefined;
    const renderListeners: Array<(el: HTMLElement) => void> = [];
    const disposeListeners: Array<() => void> = [];
    const entry: FakeDecoration = {
      marker: options.marker,
      options,
      disposed: false,
      disposedAtLine: null,
      fireRender(el: HTMLElement) {
        for (const fn of renderListeners) fn(el);
      },
      decoration: null as unknown as IDecoration,
    };
    const decoration: IDecoration = {
      marker: options.marker,
      element: undefined,
      options: { overviewRulerOptions: options.overviewRulerOptions },
      get isDisposed() {
        return entry.disposed;
      },
      onRender(listener) {
        renderListeners.push(listener);
        return {
          dispose: () => {
            const idx = renderListeners.indexOf(listener);
            if (idx >= 0) renderListeners.splice(idx, 1);
          },
        };
      },
      onDispose(listener) {
        disposeListeners.push(listener);
        return {
          dispose: () => {
            const idx = disposeListeners.indexOf(listener);
            if (idx >= 0) disposeListeners.splice(idx, 1);
          },
        };
      },
      dispose() {
        if (entry.disposed) return;
        entry.disposed = true;
        entry.disposedAtLine = options.marker.line;
        for (const fn of disposeListeners.splice(0)) fn();
      },
    };
    entry.decoration = decoration;
    options.marker.onDispose(() => decoration.dispose());
    created.push(entry);
    return decoration;
  }) as CommandTrackableTerminal['registerDecoration'];
  return { trackable, created };
}

/** Reference oracle using raw independent native @xterm/headless markers. */
function createNativeOracle(term: HeadlessTerm, maxCommands = 2000) {
  const records: CommandRecord[] = [];
  let current: CommandRecord | null = null;
  let seq = 0;

  term.parser.registerOscHandler(633, (data) => {
    if (term.buffer.active.type !== 'normal') return true;
    seq += 1;
    const sep = data.indexOf(';');
    const kind = sep === -1 ? data : data.slice(0, sep);
    const rest = sep === -1 ? '' : data.slice(sep + 1);
    if (kind === 'A') {
      const abs = term.buffer.active.baseY + term.buffer.active.cursorY;
      const isEmptyRedraw = Boolean(
        current && !current.end && !current.output && !current.command && !current.prompt.isDisposed && current.prompt.line === abs,
      );
      if (isEmptyRedraw) return true;
      if (current && !current.end) {
        const end = term.registerMarker(0);
        if (end) {
          current.end = end;
          current.endedAt = seq;
        }
      }
      if (current?.prompt.isDisposed) {
        current.output?.dispose();
        current.end?.dispose();
      }
      const prompt = term.registerMarker(0);
      if (!prompt) return true;
      const rec: CommandRecord = { prompt };
      prompt.onDispose(() => {
        const idx = records.indexOf(rec);
        if (idx >= 0) records.splice(idx, 1);
        if (rec !== current) {
          rec.output?.dispose();
          rec.end?.dispose();
        }
      });
      current = rec;
      records.push(rec);
      while (records.length > maxCommands) {
        const old = records.shift()!;
        if (current === old) current = null;
        old.output?.dispose();
        old.end?.dispose();
        old.prompt.dispose();
      }
    } else if (kind === 'E' && current) {
      const s = rest.indexOf(';');
      current.command = unescapeOsc633(s === -1 ? rest : rest.slice(0, s));
    } else if (kind === 'C' && current) {
      const out = term.registerMarker(0);
      if (out) {
        current.output?.dispose();
        current.output = out;
        current.startedAt = seq;
      }
    } else if (kind === 'D' && current && !current.end) {
      const s = rest.indexOf(';');
      const raw = s === -1 ? rest : rest.slice(0, s);
      const code = raw !== '' ? Number(raw) : undefined;
      const end = term.registerMarker(0);
      if (end) {
        current.end = end;
        if (code !== undefined && Number.isFinite(code)) current.exitCode = code;
        current.endedAt = seq;
      }
    }
    return true;
  });

  return {
    records,
    findSticky(top: number) {
      for (let i = records.length - 1; i >= 0; i -= 1) {
        const r = records[i];
        if (r.prompt.line < 0 || r.prompt.line >= top) continue;
        const endLine = r.end?.line ?? Number.POSITIVE_INFINITY;
        if (r.command && endLine > top) {
          return { command: r.command, exitCode: r.exitCode, running: !r.end, promptLine: r.prompt.line };
        }
        break;
      }
      return null;
    },
    findJump(top: number, dir: -1 | 1) {
      const lines = records.map((r) => r.prompt.line).filter((l) => l >= 0);
      if (!lines.length) return { hasCommands: false, targetLine: undefined };
      const target = dir < 0 ? [...lines].reverse().find((l) => l < top) : lines.find((l) => l > top);
      return { hasCommands: true, targetLine: target };
    },
    lastCompleted() {
      return [...records].reverse().find((r) => r.output && r.end && r.output.line >= 0 && r.end.line >= 0);
    },
  };
}

function wireTracker(term: HeadlessTerm, tracker: CommandTracker, decorate = false) {
  const allRecords: CommandRecord[] = [];
  let seq = 0;
  term.parser.registerOscHandler(633, (data) => {
    seq += 1;
    const sep = data.indexOf(';');
    const kind = sep === -1 ? data : data.slice(0, sep);
    const rest = sep === -1 ? '' : data.slice(sep + 1);
    if (kind === 'A') {
      const cur = tracker.current;
      const active = term.buffer.active;
      const abs = active.baseY + active.cursorY;
      const isEmptyRedraw = Boolean(
        active.type === 'normal' && cur && !cur.end && !cur.output && !cur.command && !cur.prompt.isDisposed && cur.prompt.line === abs,
      );
      if (cur && !cur.end && !isEmptyRedraw) {
        const closed = tracker.endCurrent(seq);
        if (decorate && closed && (closed.output || closed.command)) tracker.decorateCommand(closed, true);
      }
      const rec = tracker.beginPrompt();
      if (rec && !isEmptyRedraw) allRecords.push(rec);
    } else if (kind === 'E') {
      const s = rest.indexOf(';');
      tracker.setCommand(unescapeOsc633(s === -1 ? rest : rest.slice(0, s)));
    } else if (kind === 'C') {
      tracker.beginOutput(seq);
    } else if (kind === 'D') {
      const s = rest.indexOf(';');
      const raw = s === -1 ? rest : rest.slice(0, s);
      const code = raw !== '' ? Number(raw) : undefined;
      const rec = tracker.endCurrent(seq, code);
      if (decorate && rec && (rec.output || rec.command)) tracker.decorateCommand(rec, true);
    }
    return true;
  });
  term.onWriteParsed(() => tracker.maintain());
  return allRecords;
}

function createDifferentialPair(
  opts: {
    cols?: number;
    rows?: number;
    scrollback?: number;
    maxCommands?: number;
    windowsPty?: { backend: 'conpty'; buildNumber: number };
    scrollOnEraseInDisplay?: boolean;
  } = {},
) {
  const termOpts = {
    cols: opts.cols ?? 100,
    rows: opts.rows ?? 20,
    scrollback: opts.scrollback ?? 2000,
    allowProposedApi: true,
    ...(opts.windowsPty ? { windowsPty: opts.windowsPty } : {}),
    ...(opts.scrollOnEraseInDisplay !== undefined ? { scrollOnEraseInDisplay: opts.scrollOnEraseInDisplay } : {}),
  };
  const refTerm = new HeadlessTerminal(termOpts);
  const testTerm = new HeadlessTerminal(termOpts);
  const { created } = attachFakeDecorations(testTerm);
  const oracle = createNativeOracle(refTerm, opts.maxCommands ?? 2000);
  const tracker = new CommandTracker(testTerm, (ms) => `${ms} ms`, opts.maxCommands ?? 2000);
  const trackerRecords = wireTracker(testTerm, tracker, true);

  return {
    refTerm,
    testTerm,
    oracle,
    tracker,
    trackerRecords,
    created,
    async write(data: string) {
      await Promise.all([writeAndParse(refTerm, data), writeAndParse(testTerm, data)]);
    },
    resize(cols: number, rows: number) {
      refTerm.resize(cols, rows);
      testTerm.resize(cols, rows);
    },
    assertParity() {
      expect(tracker.count).toBe(oracle.records.length);
      if (testTerm.buffer.active.type === 'normal') {
        expect(testTerm.markers.length).toBe(tracker.nativeMarkerCount);
      }

      const liveTracker = trackerRecords.filter((r) => !r.prompt.isDisposed && r.prompt.line >= 0);
      expect(liveTracker.length).toBe(oracle.records.length);

      for (let i = 0; i < oracle.records.length; i += 1) {
        const a = liveTracker[i];
        const b = oracle.records[i];
        expect(a.prompt.line).toBe(b.prompt.line);
        expect(a.prompt.isDisposed).toBe(b.prompt.isDisposed);
        expect(a.output?.line).toBe(b.output?.line);
        expect(a.output?.isDisposed).toBe(b.output?.isDisposed);
        expect(a.end?.line).toBe(b.end?.line);
        expect(a.end?.isDisposed).toBe(b.end?.isDisposed);
        expect(a.command).toBe(b.command);
        expect(a.exitCode).toBe(b.exitCode);
      }

      const lastA = tracker.lastCompleted();
      const lastB = oracle.lastCompleted();
      expect(lastA?.prompt.line).toBe(lastB?.prompt.line);
      expect(lastA?.output?.line).toBe(lastB?.output?.line);
      expect(lastA?.end?.line).toBe(lastB?.end?.line);

      const bufLen = refTerm.buffer.normal.length;
      const step = Math.max(1, Math.floor(bufLen / 40));
      for (let v = 0; v <= bufLen; v += step) {
        expect(tracker.findSticky(v)).toEqual(oracle.findSticky(v));
        expect(tracker.findJumpTarget(v, -1)).toEqual(oracle.findJump(v, -1));
        expect(tracker.findJumpTarget(v, 1)).toEqual(oracle.findJump(v, 1));
      }
    },
    dispose() {
      refTerm.dispose();
      testTerm.dispose();
    },
  };
}

function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('CommandTracker', () => {
  it('caps at 2000 with zero leaks, deduplicates same-line markers, keeps exact lines, and trims cleanly', async () => {
    const term = new HeadlessTerminal({ cols: 80, rows: 20, scrollback: 6000, allowProposedApi: true });
    const { trackable, created } = attachFakeDecorations(term);
    const tracker = new CommandTracker(trackable, (ms) => `${ms} ms`, 2000);
    const records = wireTracker(term, tracker, true);

    const chunks: string[] = [];
    for (let i = 0; i < 2300; i += 1) {
      const code = i % 7 === 0 ? 1 : 0;
      chunks.push(`\x1b]633;A\x07\x1b]633;E;echo cmd-${i}\x07$ echo cmd-${i}\r\n\x1b]633;C\x07out-${i}\r\n\x1b]633;D;${code}\x07`);
    }
    await writeAndParse(term, chunks.join(''));
    tracker.maintain();

    expect(tracker.count).toBe(2000);
    // Same-line dedup shares prev.end with next.prompt -> 4001 native markers instead of 6000!
    expect(tracker.nativeMarkerCount).toBe(4001);
    expect(term.markers.length).toBe(4001);

    for (let i = 0; i < 300; i += 1) {
      expect(records[i].prompt.isDisposed).toBe(true);
      expect(records[i].prompt.line).toBe(-1);
      expect(created[i].disposed).toBe(true);
      // Decoration disposed while marker still held its valid non-negative SortedList key.
      expect(created[i].disposedAtLine).toBeGreaterThanOrEqual(0);
    }

    // Evicting record 299 must NOT dispose record 300's shared prompt marker.
    expect(records[299].end).toBe(records[300].prompt);
    expect(records[300].prompt.isDisposed).toBe(false);

    for (const idx of [300, 500, 1200, 1999, 2299]) {
      const rec = records[idx];
      expect(rec.prompt.isDisposed).toBe(false);
      expect(term.buffer.active.getLine(rec.prompt.line)?.translateToString(true)).toBe(`$ echo cmd-${idx}`);
      expect(term.buffer.active.getLine(rec.output!.line)?.translateToString(true)).toBe(`out-${idx}`);
      expect(rec.end!.line).toBe(rec.output!.line + 1);
    }

    const sample = 1000;
    const sampleLine = records[sample].prompt.line;
    expect(tracker.findSticky(sampleLine + 1)).toEqual({
      command: `echo cmd-${sample}`,
      exitCode: sample % 7 === 0 ? 1 : 0,
      running: false,
      promptLine: sampleLine,
    });
    expect(tracker.findJumpTarget(sampleLine, -1)).toEqual({ hasCommands: true, targetLine: records[999].prompt.line });
    expect(tracker.findJumpTarget(sampleLine, 1)).toEqual({ hasCommands: true, targetLine: records[1001].prompt.line });
    expect(tracker.lastCompleted()).toBe(records[2299]);

    // Flood scrollback to trim every surviving command off the top.
    await writeAndParse(term, 'flood\r\n'.repeat(6500));
    tracker.maintain();

    expect(tracker.count).toBe(0);
    expect(tracker.nativeMarkerCount).toBe(0);
    expect(term.markers.length).toBe(0);
    expect(created.every((d) => d.disposed)).toBe(true);

    term.dispose();
  });

  it('matches native xterm exactly across column shrink/grow reflow, wrapped prompts, wide CJK chars, and clipping', async () => {
    // 1. ConPTY Win11 wrapped output + wrapped prompt + shrink + grow
    const pair = createDifferentialPair({
      cols: 120,
      rows: 20,
      scrollback: 2000,
      windowsPty: { backend: 'conpty', buildNumber: 22621 },
    });
    const chunks: string[] = [];
    for (let i = 0; i < 60; i += 1) {
      const longPrompt = `$ cmd-${i} ` + '--option=val '.repeat(i % 3 === 0 ? 11 : 1);
      const longOut = i % 2 === 0 ? `out-${i}-` + 'X'.repeat(180) : `中文テスト-${i}-` + '漢字'.repeat(45);
      chunks.push(`\x1b]633;A\x07\x1b]633;E;cmd-${i}\x07${longPrompt}\r\n\x1b]633;C\x07${longOut}\r\n\x1b]633;D;${i % 4}\x07`);
    }
    await pair.write(chunks.join(''));
    pair.assertParity();

    pair.resize(45, 20);
    pair.assertParity();

    pair.resize(25, 20);
    pair.assertParity();

    pair.resize(130, 20);
    pair.assertParity();
    pair.dispose();

    // 2. Scrollback clipping caused by narrowing columns
    const clip = createDifferentialPair({ cols: 120, rows: 15, scrollback: 120 });
    const clipChunks: string[] = [];
    for (let i = 0; i < 55; i += 1) {
      clipChunks.push(`\x1b]633;A\x07\x1b]633;E;clip-${i}\x07$ clip-${i}\r\n\x1b]633;C\x07${'Z'.repeat(115)}\r\n\x1b]633;D;0\x07`);
    }
    await clip.write(clipChunks.join(''));
    clip.resize(30, 15);
    clip.assertParity();
    clip.dispose();
  });

  it('matches native xterm across row grow/shrink, CSI 0/1/2/3 J, DECSED, CSI L/M/S/T, DECSTBM, DECOM, and DECSTR', async () => {
    const pair = createDifferentialPair({ cols: 80, rows: 12, scrollback: 500 });
    const chunks: string[] = [];
    for (let i = 0; i < 50; i += 1) {
      chunks.push(`\x1b]633;A\x07\x1b]633;E;row-${i}\x07$ row-${i}\r\n\x1b]633;C\x07o1\r\no2\r\n\x1b]633;D;0\x07`);
    }
    await pair.write(chunks.join(''));
    pair.assertParity();

    // Grow viewport dramatically so scrollback lines re-enter viewport, then edit lines inside viewport.
    pair.resize(80, 60);
    pair.assertParity();
    await pair.write('\x1b[10;1H\x1b[3L\x1b[20;1H\x1b[2M');
    pair.assertParity();

    // DECSTBM scroll region + DECOM origin mode + SU/SD/IL/DL + DECSED + DECSTR soft reset.
    await pair.write('\x1b[5;25r\x1b[?6h\x1b[1;1H');
    await pair.write('\x1b]633;A\x07\x1b]633;E;in-reg\x07$ in-reg\r\n\x1b]633;C\x07r1\r\nr2\r\n\x1b]633;D;0\x07');
    await pair.write('\x1b[2S\x1b[1T\x1b[2;1H\x1b[2L\x1b[1M');
    await pair.write('\x1b[1"qprotected\x1b[0"q\x1b[?0J');
    await pair.write('\x1b[?6l\x1b[r\x1b[!p');
    pair.assertParity();

    // Shrink rows to trim scrollback, then CSI 3 J (clear scrollback) and CSI 2 J (erase viewport).
    pair.resize(80, 10);
    pair.assertParity();
    await pair.write('\x1b[3J');
    pair.assertParity();
    await pair.write('\x1b[2J');
    pair.assertParity();
    pair.dispose();
  });

  it('ignores OSC 633 on alternate screen without crashing or corrupting the outer normal-buffer command', async () => {
    const pair = createDifferentialPair({ cols: 80, rows: 20, scrollback: 500 });
    await pair.write('\x1b]633;A\x07\x1b]633;E;vim\x07$ vim\r\n\x1b]633;C\x07');
    // Enter alt screen (1049h), emit nested OSC 633 sequences, resize, exit alt screen (1049l).
    await pair.write('\x1b[?1049h\x1b]633;A\x07\x1b]633;E;nested\x07nested\r\n\x1b]633;C\x07alt\r\n\x1b]633;D;1\x07');
    pair.resize(60, 15);
    await pair.write('\x1b[?1049l');
    // Outer command completes on normal screen.
    await pair.write('done\r\n\x1b]633;D;0\x07');
    pair.assertParity();

    expect(pair.tracker.count).toBe(1);
    expect(pair.tracker.current?.command).toBe('vim');
    expect(pair.tracker.current?.exitCode).toBe(0);
    pair.dispose();
  });

  it('detects in-band ESC c (RIS), DECCOLM, and term.reset() in O(1) without leaving ghost commands', async () => {
    const term = new HeadlessTerminal({
      cols: 80,
      rows: 20,
      scrollback: 500,
      allowProposedApi: true,
      windowOptions: { setWinLines: true },
    });
    const { trackable, created } = attachFakeDecorations(term);
    const tracker = new CommandTracker(trackable, (ms) => `${ms} ms`);
    wireTracker(term, tracker, true);

    for (let i = 0; i < 30; i += 1) {
      await writeAndParse(term, `\x1b]633;A\x07\x1b]633;E;pre-${i}\x07$ pre-${i}\r\n\x1b]633;C\x07out\r\n\x1b]633;D;0\x07`);
    }
    expect(tracker.count).toBe(30);

    // In-band RIS (ESC c) replaces xterm's normal Buffer without firing old marker onDispose.
    await writeAndParse(term, '\x1bc');
    expect(tracker.count).toBe(0);
    expect(tracker.nativeMarkerCount).toBe(0);
    expect(tracker.current).toBeNull();
    expect(created.every((d) => d.disposed)).toBe(true);

    // Post-reset tracking resumes cleanly.
    await writeAndParse(term, '\x1b]633;A\x07\x1b]633;E;post-ris\x07$ post-ris\r\n\x1b]633;C\x07ok\r\n\x1b]633;D;0\x07');
    expect(tracker.count).toBe(1);
    expect(tracker.lastCompleted()?.command).toBe('post-ris');

    // DECCOLM (CSI ? 3 h) also triggers full reset when setWinLines is enabled.
    await writeAndParse(term, '\x1b[?3h');
    expect(tracker.count).toBe(0);
    expect(tracker.nativeMarkerCount).toBe(0);

    // Direct term.reset() without tracker.clear() is also caught cleanly.
    await writeAndParse(term, '\x1b]633;A\x07\x1b]633;E;before-js-reset\x07$ x\r\n\x1b]633;C\x07y\r\n\x1b]633;D;0\x07');
    expect(tracker.count).toBe(1);
    term.reset();
    expect(tracker.count).toBe(0);
    expect(tracker.nativeMarkerCount).toBe(0);
    expect(term.markers.length).toBe(0);

    term.dispose();
  });

  it('handles nonmonotonic prompts, same-line prompts, and long commands whose prompt scrolled off', async () => {
    // 1. Nonmonotonic prompts via CSI H jumping upward + same-line non-empty prompts
    const pair = createDifferentialPair({ cols: 80, rows: 20, scrollback: 500, maxCommands: 30 });
    await pair.write('\r\n'.repeat(10));
    await pair.write('\x1b]633;A\x07\x1b]633;E;lower\x07$ lower\r\n\x1b]633;C\x07lo\r\n\x1b]633;D;0\x07');
    await pair.write('\x1b[2;1H\x1b]633;A\x07\x1b]633;E;upper\x07$ upper\r\n\x1b]633;C\x07up\r\n\x1b]633;D;0\x07');
    // Same-line non-empty command overwrite
    await pair.write('\x1b[2;1H\x1b]633;A\x07\x1b]633;E;same-line\x07$ same\x1b]633;C\x07\x1b]633;D;0\x07');
    await pair.write('\x1b[18;1H');
    for (let i = 0; i < 35; i += 1) {
      await pair.write(`\x1b]633;A\x07\x1b]633;E;seq-${i}\x07$ seq-${i}\r\n\x1b]633;C\x07o\r\n\x1b]633;D;0\x07`);
    }
    pair.assertParity();
    pair.dispose();

    // 2. Long-running command whose prompt scrolled off still completes via D (for notifications) with zero leaks
    const term = new HeadlessTerminal({ cols: 80, rows: 10, scrollback: 50, allowProposedApi: true });
    const tracker = new CommandTracker(term, (ms) => `${ms} ms`);
    const rec = tracker.beginPrompt()!;
    tracker.setCommand('long-build');
    await writeAndParse(term, '$ long-build\r\n');
    tracker.beginOutput(100);
    await writeAndParse(term, 'build line\r\n'.repeat(80));
    expect(rec.prompt.isDisposed).toBe(true);
    expect(tracker.count).toBe(0);

    const finished = tracker.endCurrent(5000, 0);
    expect(finished).toBe(rec);
    expect(finished?.command).toBe('long-build');
    expect(finished?.exitCode).toBe(0);
    expect(finished?.endedAt).toBe(5000);

    // Next prompt on same line reuses finished.end cleanly without leaking detached markers.
    const next = tracker.beginPrompt()!;
    expect(next.prompt).toBe(finished?.end);
    expect(tracker.count).toBe(1);
    expect(tracker.nativeMarkerCount).toBe(1);
    expect(term.markers.length).toBe(1);
    term.dispose();
  });

  it('defers decorations while detached, styles each element once, and reuses empty same-line prompts', async () => {
    const term = new HeadlessTerminal({ cols: 80, rows: 10, scrollback: 100, allowProposedApi: true });
    const { trackable, created } = attachFakeDecorations(term);
    const formatDuration = vi.fn((ms: number) => `${ms} ms`);
    const tracker = new CommandTracker(trackable, formatDuration);

    // Same-line empty redraw reuses the exact same record and native marker.
    const a = tracker.beginPrompt();
    const b = tracker.beginPrompt();
    expect(b).toBe(a);
    expect(tracker.count).toBe(1);
    expect(tracker.nativeMarkerCount).toBe(1);

    tracker.setCommand('npm test');
    await writeAndParse(term, '$ npm test\r\n');
    tracker.beginOutput(100);
    await writeAndParse(term, 'pass\r\n');
    const done = tracker.endCurrent(250, 0)!;
    tracker.decorateCommand(done, false);

    expect(created).toHaveLength(0);

    tracker.materializeDecorations();
    expect(created).toHaveLength(1);
    expect(created[0].options.overviewRulerOptions).toEqual({ color: '#5fbf7a', position: 'left' });

    const addSpy = vi.fn();
    let titleSets = 0;
    let titleValue = '';
    const fakeEl = {
      classList: { add: addSpy },
      get title() {
        return titleValue;
      },
      set title(v: string) {
        titleSets += 1;
        titleValue = v;
      },
    } as unknown as HTMLElement;

    for (let f = 0; f < 50; f += 1) created[0].fireRender(fakeEl);

    expect(addSpy).toHaveBeenCalledTimes(1);
    expect(addSpy).toHaveBeenCalledWith('cmd-mark', 'cmd-mark--ok');
    expect(titleSets).toBe(1);
    expect(titleValue).toBe('npm test — exit 0 · 150 ms');
    expect(formatDuration).toHaveBeenCalledTimes(1);

    // Scrolled-off pending decorations are never materialized.
    const next = tracker.beginPrompt()!;
    tracker.setCommand('ephemeral');
    await writeAndParse(term, '$ ephemeral\r\n');
    tracker.beginOutput(300);
    tracker.endCurrent(310, 1);
    tracker.decorateCommand(next, false);
    await writeAndParse(term, 'pad\r\n'.repeat(150));
    tracker.materializeDecorations();
    expect(created).toHaveLength(1);

    term.dispose();
  });

  it('passes randomized differential fuzzing against native @xterm/headless markers across 30 seeds', async () => {
    for (let seed = 1; seed <= 30; seed += 1) {
      const rand = mulberry32(seed * 2654435761);
      const pair = createDifferentialPair({
        cols: 40 + Math.floor(rand() * 80),
        rows: 8 + Math.floor(rand() * 20),
        scrollback: 80 + Math.floor(rand() * 250),
        maxCommands: 60,
        windowsPty: seed % 2 === 0 ? { backend: 'conpty', buildNumber: 22621 } : undefined,
      });

      for (let step = 0; step < 50; step += 1) {
        const r = rand();
        if (r < 0.5) {
          const wide = rand() < 0.25;
          const unit = wide ? '漢字' : 'x';
          const lineLen = 5 + Math.floor(rand() * (wide ? 50 : 140));
          const outLines = Math.floor(rand() * 4);
          const sameLineC = rand() < 0.2;
          const cmd = `f-${seed}-${step}`;
          let chunk = `\x1b]633;A\x07\x1b]633;E;${cmd}\x07$ ${cmd}${sameLineC ? '' : '\r\n'}\x1b]633;C\x07`;
          for (let l = 0; l < outLines; l += 1) chunk += unit.repeat(lineLen) + '\r\n';
          if (rand() < 0.85) chunk += `\x1b]633;D;${step % 5 === 0 ? 2 : 0}\x07`;
          await pair.write(chunk);
        } else if (r < 0.68) {
          pair.resize(20 + Math.floor(rand() * 110), 6 + Math.floor(rand() * 30));
        } else if (r < 0.75) {
          await pair.write(rand() < 0.5 ? '\x1b[2J' : '\x1b[3J');
        } else if (r < 0.82) {
          const row = 1 + Math.floor(rand() * pair.refTerm.rows);
          const n = 1 + Math.floor(rand() * 3);
          const op = rand() < 0.5 ? 'L' : 'M';
          await pair.write(`\x1b[${row};1H\x1b[${n}${op}`);
        } else if (r < 0.88) {
          const row = 1 + Math.floor(rand() * pair.refTerm.rows);
          await pair.write(`\x1b[${row};1H\x1b]633;A\x07\x1b]633;E;nm-${step}\x07$ nm\r\n\x1b]633;C\x07v\r\n\x1b]633;D;0\x07`);
        } else if (r < 0.94) {
          await pair.write('\x1b[?1049h\x1b]633;A\x07\x1b]633;E;alt\x07alt\r\n\x1b]633;C\x07x\r\n\x1b]633;D;1\x07\x1b[?1049l');
        } else {
          await pair.write('\x1b[!p');
        }
        pair.assertParity();
      }

      pair.dispose();
    }
  });
});
