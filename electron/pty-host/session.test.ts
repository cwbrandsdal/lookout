import * as unicode11Module from '@xterm/addon-unicode11';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FLOW_HIGH_WATERMARK, HOST_DEVICE_QUERIES } from '../../src/shared/host-protocol';
import { anchorHistory } from '../../src/shared/restored-history';
import { HeadlessTerminal, OUTPUT_FLUSH_CHARS, SerializeAddon, Session } from './session';
import { FakePort, FakePty, until } from './test/pty-fixtures';

const DA1_QUERY = '\x1b[c';
const DA1_REPLY = '\x1b[?1;2c';

const Unicode11Addon = typeof unicode11Module.Unicode11Addon === 'function'
  ? unicode11Module.Unicode11Addon
  : (unicode11Module as unknown as { default: typeof unicode11Module }).default.Unicode11Addon;

const sessions: Session[] = [];

function setup() {
  const pty = new FakePty();
  const port = new FakePort();
  const session = new Session({
    id: 'session', kind: 'shell', pty, paneId: 'pane',
    shellKind: 'cmd', integrated: false, cwd: process.cwd(),
    cols: 80, rows: 24, scrollback: 200, windowsBuild: 26200,
    killTree: async () => {}, log: vi.fn(), onExit: vi.fn(),
  });
  sessions.push(session);
  return { session, pty, port };
}

afterEach(() => {
  for (const session of sessions.splice(0)) session.dispose();
  vi.restoreAllMocks();
});

function reference() {
  const term = new HeadlessTerminal({
    cols: 80, rows: 24, scrollback: 200, allowProposedApi: true, logLevel: 'off',
    windowsPty: { backend: 'conpty', buildNumber: 26200 },
  });
  const serializer = new SerializeAddon();
  term.loadAddon(serializer as unknown as Parameters<typeof term.loadAddon>[0]);
  term.loadAddon(new Unicode11Addon() as unknown as Parameters<typeof term.loadAddon>[0]);
  term.unicode.activeVersion = '11';
  const write = (data: string) => new Promise<void>((done) => term.write(data, done));
  return { term, serializer, write };
}

describe('ordered headless mirror', () => {
  it('keeps restored rows aligned through reattach and omits only synthetic rows on disk', async () => {
    const { session, pty, port } = setup();
    const persist = { scrollback: 200, excludeAltBuffer: true, excludeModes: true };
    const rows = Array.from({ length: 7 }, (_, i) => 'row' + i + '-'.repeat(85));
    const history = '\r\n' + rows.join('\r\n') + '\r\nlast row\r\nrestored\r\n';
    session.primeMirror(anchorHistory(history, 8));
    pty.emitData('\x1b[6nPS> ');
    expect(await session.serialize(persist)).toBe(history + 'PS> ');
    expect(pty.writes).toEqual(['\x1b[18;1R']);

    session.resize(145, 24);
    expect(await session.serialize(persist)).toBe(history + 'PS> ');
    session.attach(port, 'window', 'pane', 'move', 60, 24);
    pty.emitData('\x1b[18;5Htyped');
    expect(await session.serialize(persist)).toBe(history + 'PS> typed');
    const reply = port.messages[0];
    if (reply.type !== 'attach-result' || !reply.ok) throw new Error('attach failed');
    const { term, write } = reference();
    try {
      term.resize(reply.session.cols, reply.session.rows);
      await write(reply.snapshot);
      term.resize(reply.target.cols, reply.target.rows);
      expect(term.buffer.normal.cursorY).toBe(17);
      expect(term.buffer.normal.getLine(term.buffer.normal.baseY + 17)?.translateToString(true)).toBe('PS> ');
    } finally {
      term.dispose();
    }
  });

  it('tracks partial and complete trimming of the restore padding without losing real blank lines', async () => {
    const { session, pty } = setup();
    const history = '\r\nreal history\r\nrestored\r\nPS> ';
    session.primeMirror(anchorHistory(history, 8));
    for (const scrollback of [8, 2, 0, 12]) {
      session.setScrollback(scrollback);
      expect(await session.serialize({ scrollback })).toBe(history);
    }
    pty.emitData('\x1b[Hfirst row');
    expect(await session.serialize({ scrollback: 12 })).toContain('first row\r\nreal history');
  });

  it('keeps output written into an exposed spacer before it scrolls out of view', async () => {
    const { session, pty } = setup();
    session.primeMirror(anchorHistory('x'.repeat(90) + '\r\nrestored\r\n', 2));
    session.resize(120, 24);
    pty.emitData('\x1b[1;1Hreal output\x1b[24;1H\r\n\r\n');
    expect(await session.serialize({ scrollback: 200 })).toContain('real output\r\n' + 'x'.repeat(90));
  });

  it('starts cleanup immediately but lets the relay deliver a pending kill before acknowledging it', async () => {
    const { session, pty } = setup();
    let ready!: () => void;
    Object.assign(pty, { drainOnClose: () => new Promise<void>((resolve) => { ready = resolve; }) });
    const done = vi.fn();
    const closing = session.kill().then(done);
    await Promise.resolve();
    expect(pty.kills).toBe(1);
    expect(done).not.toHaveBeenCalled();
    ready();
    await closing;
    expect(done).toHaveBeenCalledOnce();
  });

  it('expires only the abandoned save and disposes after the last accepted snapshot', async () => {
    const { session, pty } = setup();
    pty.emitData('first');
    const abandoned = session.serialize({}, Promise.resolve(null));
    pty.emitData(' second');
    const retained = session.serialize({});
    pty.emitData(' after');
    session.dispose(true);
    expect(await abandoned).toBeNull();
    expect(await retained).toBe('first second');
    expect(await session.serialize({})).toBeNull();
  });

  it('disposes a retired mirror as soon as its last wait expires', async () => {
    const { session, pty } = setup();
    pty.emitData('pending');
    const saves = Array.from({ length: 12 }, () => session.serialize({}, Promise.resolve(null)));
    session.dispose(true);
    expect(await Promise.all(saves)).toEqual(Array(12).fill(null));
    expect(session.flowState.mirrorPending).toBe(0);
    expect(await session.serialize({})).toBeNull();
  });

  it('preserves intervening saves when a series of reattaches is superseded', async () => {
    const { session, pty, port } = setup();
    pty.emitData('first');
    session.attach(port, 'w', 'pane', 'old', 80, 24);
    const first = session.serialize({});
    pty.emitData(' second');
    const next = new FakePort();
    session.attach(next, 'w', 'pane', 'next', 80, 24);
    pty.emitData(' third');
    const second = session.serialize({});
    session.detach();
    const current = new FakePort();
    session.attach(current, 'w', 'pane', 'current', 80, 24);
    pty.emitData(' tail');
    expect(await Promise.all([first, second, session.serialize({})])).toEqual(['first', 'first second third', 'first second third tail']);
    expect(port.messages).toMatchObject([{ type: 'attach-result', ok: false, requestId: 'old' }]);
    expect(next.messages).toMatchObject([{ type: 'attach-result', ok: false, requestId: 'next' }]);
    expect(current.messages).toMatchObject([
      { type: 'attach-result', ok: true, requestId: 'current', snapshot: 'first second third' },
      { type: 'data', data: ' tail' },
    ]);
  });

  it('distinguishes an empty screen from an unavailable or abandoned cut', async () => {
    const { session, pty } = setup();
    const options = { excludeAltBuffer: true, excludeModes: true };
    session.primeMirror('old history');
    pty.emitData('\x1b[2J\x1b[3J\x1b[H');
    expect(await session.serialize(options)).toBe('');
    const pending = session.serialize(options);
    session.dispose();
    expect(await pending).toBeNull();
    expect(await session.serialize(options)).toBeNull();
  });

  it('answers cursor reports with the width configured at each output boundary', async () => {
    const { session, pty } = setup();
    const query = '\x1b[H👩‍💻\x1b[6n';
    pty.emitData(query);
    session.setUnicodeVersion('graphemes');
    pty.emitData(query);
    session.setUnicodeVersion('11');
    pty.emitData(query);
    await session.serialize({});
    expect(pty.writes).toEqual(['\x1b[1;5R', '\x1b[1;3R', '\x1b[1;5R']);
  });

  it('uses two cells for supplementary characters and family emoji in the grapheme mirror', async () => {
    const { session, pty } = setup();
    session.setUnicodeVersion('graphemes');
    for (const text of ['😀', '𠀀', '👨‍👩‍👧‍👦']) pty.emitData('\x1b[H' + text + '\x1b[6n');
    await session.serialize({});
    expect(pty.writes).toEqual(Array(3).fill('\x1b[1;3R'));
  });

  it('keeps Unicode changes in the attached tail after its snapshot and excludes them from flow credit', async () => {
    const { session, pty, port } = setup();
    session.setUnicodeVersion('graphemes');
    pty.emitData('before');
    session.attach(port, 'w', 'p', 'snap', 80, 24);
    pty.emitData('abc');
    session.setUnicodeVersion('11');
    pty.emitData('def');
    await session.serialize({});
    expect(port.messages).toMatchObject([
      { type: 'attach-result', session: { unicodeVersion: 'graphemes' }, snapshot: 'before', tailChars: 6 },
      { type: 'data', data: 'abc' },
      { type: 'unicode', version: '11' },
      { type: 'data', data: 'def' },
    ]);
    expect(session.info().unicodeVersion).toBe('11');
    expect(session.flowState.unacked).toBe(6);
  });

  it('matches serial xterm at every overlapping snapshot, resize and scrollback change', async () => {
    const { session, pty } = setup();
    const ref = reference();
    const initial = '\x1b[31mrestored\r\n';
    const persist = { scrollback: 45, excludeAltBuffer: true, excludeModes: true };
    const streams = [
      'x'.repeat(OUTPUT_FLUSH_CHARS - 1) + '🚀' + '\x1b[0;92m行🚀 e\u0301 café\r\n'.repeat(1200),
      '\x1b7\x1b(0lqqqk\r\nx   x\r\n\x1b(B\x1b8\x1b[38;2;12;34;56m' + 'truecolor\r\n'.repeat(7200),
      '\x1b]8;;https://example.com\x07Link\x1b]8;;\x07\x1b[4hABC\x1b[2DXY\x1b[4l',
      '\x1b[1;1HHEADER\x1b[15;1HFOOTER\x1b[2;14r\x1b[2;1H' + 'scroll\r\n'.repeat(100),
      '\x1b[?1049h\x1b[?2004h\x1b[?7l' + 'W'.repeat(180) + '\x1b[?7h',
      'tail\x1b[?1049l\x1b[0mnormal',
    ];
    try {
      // Issue all host operations synchronously. The reference alone waits
      // for each preceding write before changing dimensions or serializing.
      session.primeMirror(initial);
      const cuts = streams.map((stream, i) => {
        pty.emitData(stream);
        const full = session.serialize({});
        session.resize(72 - i * 4, 20 - i);
        session.setScrollback(160 - i * 10);
        return { full, saved: session.serialize(persist) };
      });

      await ref.write(initial);
      for (const [i, stream] of streams.entries()) {
        await ref.write(stream);
        expect(await cuts[i].full).toBe(ref.serializer.serialize({}));
        ref.term.resize(72 - i * 4, 20 - i);
        ref.term.options.scrollback = 160 - i * 10;
        expect(await cuts[i].saved).toBe(ref.serializer.serialize(persist));
      }
      expect(session.flowState.mirrorPending).toBe(0);
    } finally {
      ref.term.dispose();
    }
  });

  it.each([
    ['\x1b', '[c', '', [DA1_REPLY]],
    ['\x1b[', 'c', '', [DA1_REPLY]],
    ['\x1b\0', '[c', '', [DA1_REPLY]],
    ['\x1b[\0', 'c', '', [DA1_REPLY]],
    ['\x1b[\x7f', 'c', '', [DA1_REPLY]],
    ['ABC\x1b[6\r', 'n', 'ABC', ['\x1b[1;1R']],
    ['ABC\x1b[\n6', 'n', 'ABC', ['\x1b[2;4R']],
    ['ABC\x1b[\x076', 'n', 'ABC', ['\x1b[1;4R']],
    ['\x1b[6\x18', 'n', 'n', []],
    ['\x1b[6\x1a', 'n', 'n', []],
    ['\x1b[6', 'n', '', ['\x1b[1;1R']],
    ['\x1b[38;2;0;', '32;64mTEXT', 'TEXT', []],
    ['\x1b[?9001', 'h', '', []],
    ['\ud83d', '\ude80', '🚀', []],
    ['\x1b[?9001h' + DA1_QUERY, 'after', 'after', [DA1_REPLY]],
  ] as const)('resumes a live VT stream split at %j on the new owner', async (before, after, visible, replies) => {
    const { session, pty, port } = setup();
    pty.emitData(before);
    session.attach(port, 'w', 'p', 'attach', 80, 24);
    pty.emitData(after);
    await session.serialize({});
    const reply = port.ofType('attach-result')[0];
    if (!reply.ok) throw new Error(reply.error);
    expect(reply.tailChars).toBe(after.length);
    expect(reply.session.win32Input ?? false).toBe(before.includes('9001h'));
    const renderer = reference();
    try {
      for (const id of HOST_DEVICE_QUERIES) renderer.term.parser.registerCsiHandler(id, () => true);
      const answers: string[] = [];
      renderer.term.onData((answer) => answers.push(answer));
      await renderer.write(reply.snapshot);
      await renderer.write(port.data());
      expect(renderer.term.buffer.active.getLine(0)?.translateToString(true)).toBe(visible);
      expect([...pty.writes, ...answers]).toEqual(replies);
      expect(renderer.serializer.serialize({})).toBe(await session.serialize({}));
    } finally {
      renderer.term.dispose();
    }
  });
});

describe('session delivery and flow control', () => {
  it('answers device queries once, with the posted SIXEL capability and no replies from restored text', async () => {
    const { session, pty, port } = setup();
    const queries = '\x1b[c\x1b[>c\x1b[5n\x1b[6n\x1b[?6n';
    session.primeMirror(queries);
    session.attachNew(port, 'w', true);
    pty.emitData(queries);
    const cut = session.serialize({});
    // Transfer before xterm parses the old batch.
    session.detach();
    await cut;
    expect(pty.writes).toEqual(['\x1b[?62;4;9;22c', '\x1b[>0;276;0c', '\x1b[0n', '\x1b[1;1R', '\x1b[?1;1R']);
    pty.emitData(DA1_QUERY);
    await session.serialize({});
    expect(pty.writes.slice(5)).toEqual([DA1_REPLY]);
    // A status-string request still belongs to an attached renderer.
    session.attach(port, 'b', 'p', 'attach', 80, 24);
    pty.emitData('\x1bP$qm\x1b\\' + DA1_QUERY);
    await session.serialize({});
    expect(pty.writes.slice(6)).toEqual([DA1_REPLY]);
  });

  it('answers posted, abandoned and failed queries, excluding primed output', async () => {
    const { session, pty, port } = setup();
    session.primeMirror(DA1_QUERY);
    session.attachNew(port, 'w');
    pty.emitData(DA1_QUERY);
    const cut = session.serialize({}); // actually posted before detach
    pty.emitData(DA1_QUERY);
    session.detach();
    await cut;
    await session.serialize({});
    expect(port.data()).toBe(DA1_QUERY);
    expect(pty.writes).toEqual([DA1_REPLY, DA1_REPLY]);
    session.attachNew({ post() { throw new Error('closed'); } }, 'w');
    pty.emitData(DA1_QUERY);
    await session.serialize({});
    expect(session.attached).toBe(false);
    expect(session.flowState.unacked).toBe(0);
    expect(pty.writes).toEqual([DA1_REPLY, DA1_REPLY, DA1_REPLY]);
  });

  it('resolves each interrupted attach once and answers queries from abandoned tails', async () => {
    const { session, pty, port } = setup();
    session.attach(port, 'w', 'p', 'a', 80, 24);
    pty.emitData(DA1_QUERY);
    session.attach(port, 'w', 'p', 'b', 80, 24);
    session.detach();
    await session.serialize({});
    expect(port.ofType('attach-result')).toMatchObject([
      { requestId: 'a', ok: false, unconfirmed: true },
      { requestId: 'b', ok: false, unconfirmed: true },
    ]);
    expect(pty.writes).toEqual([DA1_REPLY]);
  });

  it('does not post or acknowledge reentrant output out of order', async () => {
    const { session, pty, port } = setup();
    const a = 'A'.repeat(OUTPUT_FLUSH_CHARS);
    const b = 'B'.repeat(OUTPUT_FLUSH_CHARS);
    const c = 'C'.repeat(OUTPUT_FLUSH_CHARS);
    const post = port.post.bind(port);
    vi.spyOn(port, 'post').mockImplementation((message) => {
      post(message);
      if (message.type !== 'data') return;
      session.ack(message.data.length);
      if (message.data === a) pty.emitData(c);
    });
    session.attachNew(port, 'w');
    pty.emitData(a + b);
    expect(port.data()).toBe(a + b + c);
    expect(session.flowState).toMatchObject({ unacked: 0, paused: false });
    expect(await session.serialize({})).toContain('CCCC');
  });

  it('installs the new snapshot boundary before resuming synchronous output', async () => {
    const { session, pty, port } = setup();
    session.attachNew(port, 'w1');
    pty.emitData('\0'.repeat(FLOW_HIGH_WATERMARK) + 'head');
    expect(pty.pauses).toBe(1);
    vi.spyOn(pty, 'resume').mockImplementationOnce(() => {
      pty.emitData('resume');
      pty.emitExit(7);
    });
    const next = new FakePort();
    session.attach(next, 'w2', 'p', 'snapshot', 80, 24);
    await session.serialize({});
    expect(next.messages).toMatchObject([
      { type: 'attach-result', ok: true, snapshot: 'head', tailChars: 6 },
      { type: 'data', data: 'resume' },
      { type: 'exit', exitCode: 7 },
    ]);
  });

  it('resizes before posting the snapshot and keeps reentrant data outside the old-width tail', async () => {
    const { session, pty, port } = setup();
    const post = port.post.bind(port);
    vi.spyOn(port, 'post').mockImplementation((message) => {
      post(message);
      if (message.type === 'attach-result') pty.emitData('ABCDEFG');
    });
    pty.emitData('Q');
    session.attach(port, 'w', 'p', 'snapshot', 6, 3);
    session.resize(5, 3);
    await until(() => port.ofType('attach-result').length);
    expect(port.messages).toMatchObject([
      { type: 'attach-result', snapshot: 'Q', tailChars: 0, session: { cols: 80, rows: 24 }, target: { cols: 5, rows: 3 } },
      { type: 'data', data: 'ABCDEFG' },
    ]);
    expect(pty.resizes).toEqual([[5, 3]]);
    expect((await session.serialize({}))?.replace(/\r\n/g, '')).toContain('QABCDEFG');
  });

  it('commits each native resize before a delivery callback can issue a newer one', async () => {
    const { session, pty, port } = setup();
    session.attachNew(port, 'w');
    vi.spyOn(port, 'post').mockImplementationOnce(() => { session.resize(60, 10); });
    pty.emitData('A');
    session.resize(70, 20);
    expect(pty.resizes).toEqual([[70, 20], [60, 10]]);
    expect(session.info()).toMatchObject({ cols: 60, rows: 10 });
    expect(await session.serialize({})).toContain('A');
  });

  it('counts early output while attaching and keeps outstanding credit on the same port', async () => {
    const { session, pty, port } = setup();
    session.attachNew(port, 'w');
    pty.emitData('a'.repeat(OUTPUT_FLUSH_CHARS));
    session.attach(port, 'w', 'p', 'snap', 80, 24);
    const tail = 'b'.repeat(FLOW_HIGH_WATERMARK - OUTPUT_FLUSH_CHARS + 1);
    pty.emitData(tail);
    expect(pty.pauses).toBe(1);
    expect(session.flowState.unacked).toBe(OUTPUT_FLUSH_CHARS);
    expect(port.ofType('data')).toHaveLength(1);
    session.ack(OUTPUT_FLUSH_CHARS);
    expect(pty.resumes).toBe(0);
    await session.serialize({});
    expect(session.flowState.unacked).toBe(tail.length);
    session.ack(tail.length);
    expect(pty.resumes).toBe(1);
  });

  it('promotes an already scheduled prompt flush on interactive echo', async () => {
    const { session, pty, port } = setup();
    const clock = vi.spyOn(performance, 'now').mockReturnValue(1);
    session.attachNew(port, 'w');
    clock.mockReturnValue(1000);
    pty.emitData('prompt');
    const immediate = vi.spyOn(globalThis, 'setImmediate');
    session.write('k');
    pty.emitData(' k');
    pty.emitData('!');
    expect(immediate).toHaveBeenCalledOnce();
    expect(port.data()).toBe('');
    clock.mockRestore();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(port.ofType('data')).toHaveLength(1);
    expect(port.data()).toBe('prompt k!');
  });

  it('paces large reentrant pastes without splitting surrogate pairs and cancels on exit', async () => {
    const { session, pty } = setup();
    const paste = 'a'.repeat(4095) + '🚀' + 'b'.repeat(8192);
    const write = pty.write.bind(pty);
    vi.spyOn(pty, 'write').mockImplementationOnce((chunk) => {
      write(chunk);
      session.write('after');
    });
    session.write(paste);
    expect(pty.writes).toEqual(['a'.repeat(4095)]);
    await until(() => pty.writes.at(-1) === 'after');
    expect(pty.writes.join('')).toBe(paste + 'after');
    expect(pty.writes.every((chunk) => chunk.length <= 4096)).toBe(true);
    session.write('z'.repeat(8192));
    pty.emitExit(0);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(pty.writes.join('')).toBe(paste + 'after' + 'z'.repeat(4096));
  });
});
