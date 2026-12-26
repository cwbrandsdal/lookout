import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FLOW_HIGH_WATERMARK, FLOW_LOW_WATERMARK, SERIALIZE_TIMEOUT_MS } from '../../src/shared/host-protocol';
import type { HostToMain, SessionInfo } from '../../src/shared/host-protocol';
import type { HandoffOffer, ShellLaunchInput } from '../../src/shared/pty';
import { FakePort, FakePty, until } from './test/pty-fixtures';
import { FreshEnvironment, mergeEnvironment, parseRegQuery } from './environment';
import { PtyHost } from './host-core';
import type { PtySpawnOptions, StartHandoff } from './host-core';
import { OUTPUT_FLUSH_CHARS } from './session';

const DA1_QUERY = '\x1b[c';
const DA1_REPLY = '\x1b[?1;2c';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

interface Harness {
  host: PtyHost;
  main: HostToMain[];
  ptys: FakePty[];
  spawns: Array<{ file: string; args: string[]; options: PtySpawnOptions }>;
  launches: ShellLaunchInput[];
  killedTrees: number[];
  handoff: { onSession?: (offer: HandoffOffer) => void; pipeName?: string };
  connect(windowId: string): FakePort;
  create(port: FakePort, overrides?: Record<string, unknown>): Promise<SessionInfo>;
  mainRequest<T extends HostToMain['type']>(message: Record<string, unknown>, type: T): Promise<Extract<HostToMain, { type: T }>>;
}

const hosts: PtyHost[] = [];
afterEach(async () => {
  await Promise.all(hosts.splice(0).map((host) => host.dispose()));
});

function harness(options: {
  failBundledConpty?: boolean;
  startHandoff?: StartHandoff;
  killTree?: (pid: number) => Promise<void>;
  readEnvironment?: (restored?: boolean) => Promise<Record<string, string>>;
} = {}): Harness {
  const main: HostToMain[] = [];
  const ptys: FakePty[] = [];
  const spawns: Harness['spawns'] = [];
  const launches: ShellLaunchInput[] = [];
  const killedTrees: number[] = [];
  const handoff: Harness['handoff'] = {};
  let requests = 0;
  const host = new PtyHost({
    postToMain: (message) => main.push(message),
    spawn: (file, args, spawnOptions) => {
      spawns.push({ file, args, options: spawnOptions });
      if (options.failBundledConpty && spawnOptions.useConptyDll) throw new Error('conpty.dll missing');
      const pty = new FakePty();
      ptys.push(pty);
      return pty;
    },
    buildLaunch: (input) => {
      launches.push(input);
      return { file: 'C:\\Windows\\System32\\cmd.exe', args: ['/d'], env: input.env, shellKind: 'cmd', integrated: false };
    },
    readEnvironment: options.readEnvironment ?? (async () => ({ Path: 'C:\\Windows', USERPROFILE: os.homedir(), LOOKOUT_PANE_ID: 'stale-parent-pane' })),
    killTree: async (pid) => {
      killedTrees.push(pid);
      await options.killTree?.(pid);
    },
    startHandoff: options.startHandoff ?? ((handoffOptions) => {
      handoff.onSession = handoffOptions.onSession;
      handoff.pipeName = handoffOptions.pipeName;
      return { close() {} };
    }),
  });
  hosts.push(host);
  host.start();
  host.handleMainMessage({ type: 'init', shellIntegrationDir: 'C:\\lookout\\shell-integration', handoffPipeName: null, windowsBuild: 26200, scrollback: 1000 });

  const result: Harness = {
    host, main, ptys, spawns, launches, killedTrees, handoff,
    connect(windowId) {
      const port = new FakePort();
      host.handleMainMessage({ type: 'connect-window', windowId }, [port]);
      return port;
    },
    async create(port, overrides = {}) {
      const requestId = `create-${++requests}`;
      port.send({
        type: 'create',
        requestId,
        paneId: 'pane-1',
        cols: 80,
        rows: 24,
        launch: { profileId: 'cmd', commandline: 'cmd.exe /d', cwd: process.cwd(), shellIntegration: true },
        ...overrides,
      });
      const reply = await until(() => port.ofType('create-result').find((message) => message.requestId === requestId));
      if (!reply.ok) throw new Error(reply.error);
      return reply.session;
    },
    async mainRequest(message, type) {
      const requestId = `main-${++requests}`;
      host.handleMainMessage({ ...message, requestId });
      return until(() => main.find((entry): entry is Extract<HostToMain, { type: typeof type }> =>
        entry.type === type && 'requestId' in entry && entry.requestId === requestId));
    },
  };
  return result;
}

describe('PtyHost create', () => {
  it('spawns with the bundled ConPTY, a validated cwd and Lookout variables', async () => {
    const h = harness();
    const port = h.connect('w1');
    const session = await h.create(port, { paneId: 'pane-a' });

    expect(h.main[0]).toEqual({ type: 'ready' } satisfies HostToMain);
    expect(h.spawns).toHaveLength(1);
    const [{ options }] = h.spawns;
    expect(options).toMatchObject({ name: 'xterm-256color', cols: 80, rows: 24, cwd: path.resolve(process.cwd()), useConpty: true, useConptyDll: true });
    expect(options.env.LOOKOUT_PANE_ID).toBe('pane-a');
    expect(options.env.LOOKOUT_SESSION_ID).toBe(session.sessionId);
    expect(options.env.LOOKOUT_WINDOW_ID).toBe('w1');
    expect(h.launches[0]).toMatchObject({ commandline: 'cmd.exe /d', shellIntegration: true, shellIntegrationDir: 'C:\\lookout\\shell-integration' });
    expect(session).toMatchObject({ paneId: 'pane-a', kind: 'shell', shellKind: 'cmd', cols: 80, rows: 24, exited: false });
  });

  it('falls back to USERPROFILE for a missing cwd and to the inbox ConPTY when the bundled one fails', async () => {
    const h = harness({ failBundledConpty: true });
    const port = h.connect('w1');
    const missing = path.join(os.tmpdir(), `lookout-missing-${process.pid}-${Date.now()}`);
    const session = await h.create(port, { launch: { profileId: 'x', commandline: 'cmd.exe', cwd: missing, shellIntegration: false } });
    expect(session.cwd).toBe(path.resolve(os.homedir()));
    expect(h.spawns.map((spawn) => spawn.options.useConptyDll)).toEqual([true, undefined]);
  });

  it.each([
    { failBundledConpty: false, pauseAt: 11, resumeAt: 7 },
    { failBundledConpty: true, pauseAt: 31, resumeAt: 3 },
  ])('only pauses the mirror earlier after a successful bundled spawn (fallback = $failBundledConpty)', async ({ failBundledConpty, pauseAt, resumeAt }) => {
    const h = harness({ failBundledConpty });
    const { sessionId } = await h.create(h.connect('w1'));
    const session = h.host.getSession(sessionId)!;
    session.detach(); // No renderer credit to bound the mirror.
    const pty = h.ptys[0];
    const resume = pty.resume.bind(pty);
    const pendingAtResume: number[] = [];
    vi.spyOn(pty, 'resume').mockImplementation(() => {
      pendingAtResume.push(session.flowState.mirrorPending);
      resume();
    });
    const chunk = 'X' + '\0'.repeat(OUTPUT_FLUSH_CHARS - 1);
    for (let i = 1; i < pauseAt; i++) pty.emitData(chunk);
    expect(pty.pauses).toBe(0);
    pty.emitData(chunk);
    expect(pty.pauses).toBe(1);
    expect(session.flowState.mirrorPending).toBe(pauseAt * OUTPUT_FLUSH_CHARS);
    expect(await session.serialize({})).toBe('X'.repeat(pauseAt));
    expect(pendingAtResume).toEqual([resumeAt * OUTPUT_FLUSH_CHARS]);
    expect(session.flowState).toMatchObject({ paused: false, mirrorPending: 0 });
  });

  it('reports invalid launches as readable errors', async () => {
    const h = harness();
    const port = h.connect('w1');
    port.send({ type: 'create', requestId: 'bad', paneId: 'p', cols: 80, rows: 24, launch: { commandline: '' } });
    const reply = await until(() => port.ofType('create-result')[0]);
    expect(reply).toMatchObject({ ok: false, error: expect.stringMatching(/command line/i) });
  });

  it('forwards launch.restored to readEnvironment only when explicitly true', async () => {
    const readEnvironment = vi.fn(async () => ({ USERPROFILE: os.homedir() }));
    const h = harness({ readEnvironment });
    const port = h.connect('w1');
    for (const restored of [true, undefined, false, 'yes']) {
      await h.create(port, {
        launch: { profileId: 'cmd', commandline: 'cmd.exe /d', shellIntegration: false, restored },
      });
    }
    expect(readEnvironment.mock.calls).toEqual([[true], [undefined], [undefined], [undefined]]);
  });
});

describe('PtyHost retirement', () => {
  it('reports only still-live moved panes and retires them before the reply can reach main', async () => {
    const h = harness();
    const port = h.connect('w');
    const live = await h.create(port, { paneId: 'live' });
    const stopped = await h.create(port, { paneId: 'stopped' });
    const other = await h.create(h.connect('other'), { paneId: 'unrelated' });
    const keep = await h.create(port, { paneId: 'new' });
    h.ptys[1].emitExit(7);
    const retired = h.mainRequest({
      type: 'retire-transfers', windowIds: ['w'], paneIds: ['live', 'stopped', 'missing', 'unrelated'],
    }, 'transfers-retired');
    expect(h.host.sessionIds).toEqual([other.sessionId, keep.sessionId]);
    expect((await retired).running).toEqual([{ ownerWindowId: 'w', paneId: 'live' }]);
    expect(h.killedTrees).toEqual([live.pid]);
    expect(h.host.getSession(stopped.sessionId)).toBeUndefined();
  });

  it.each(['exit', 'disconnect', 'dispose'])('tracks a retired shell after kill returns until %s', async (end) => {
    const h = harness();
    const port = h.connect('w');
    const { sessionId, pid } = await h.create(port);
    const session = h.host.getSession(sessionId)!;
    port.send({ type: 'kill', sessionId });
    await until(() => h.ptys[0].kills === 1);
    expect(h.host.sessionIds).toEqual([]);
    expect(session.attached).toBe(true);
    if (end === 'exit') h.ptys[0].emitExit(42);
    if (end === 'disconnect') port.remoteClose();
    if (end === 'dispose') await h.host.dispose();
    expect(session.attached).toBe(false);
    expect(await session.serialize({})).toBeNull();
    expect(port.ofType('exit').map((m) => m.exitCode)).toEqual(end === 'exit' ? [42] : []);
    expect(h.killedTrees).toEqual([pid]);
  });

  it('hides a cancelled shell immediately, and waits for tree cleanup even after the shell exits', async () => {
    let finish!: () => void;
    const cleaning = new Promise<void>((resolve) => { finish = resolve; });
    const h = harness({ killTree: () => cleaning });
    const port = h.connect('a');
    const stale = await h.create(port);
    const current = await h.create(port);
    h.ptys[0].emitData('stale');
    h.ptys[1].emitData('current');
    port.send({ type: 'kill', sessionId: stale.sessionId });
    expect(h.host.sessionIds).toEqual([current.sessionId]);
    port.send({ type: 'list', requestId: 'l' });
    expect(port.ofType('list-result')[0].sessions).toEqual([current]);
    port.send({ type: 'attach', requestId: 'a', sessionId: stale.sessionId });
    expect(port.ofType('attach-result')[0].ok).toBe(false);
    const snapshot = await h.mainRequest({ type: 'serialize' }, 'serialize-result');
    expect(snapshot.buffers).toEqual([expect.objectContaining({ sessionId: current.sessionId, data: 'current' })]);
    h.ptys[0].emitExit(7);
    expect(port.ofType('exit')).toEqual([{ type: 'exit', sessionId: stale.sessionId, stream: 1, exitCode: 7 }]);
    h.ptys[1].emitExit(0);
    const stop = h.mainRequest({ type: 'kill-all' }, 'kill-all-result');
    await sleep(10);
    expect(h.main.some((event) => event.type === 'kill-all-result')).toBe(false);
    expect(h.connect('late').closed).toBe(true);
    finish();
    await stop;
    expect(h.killedTrees).toEqual([stale.pid]);
  });

  it.each([false, true])('waits for cleanup after spawn succeeds but session setup fails (tree failure %s)', async (fail) => {
    let finish!: () => void;
    const cleaning = new Promise<void>((resolve) => { finish = resolve; });
    const h = harness({ killTree: async () => {
      await cleaning;
      if (fail) throw new Error('tree already gone');
    } });
    const listener = vi.spyOn(FakePty.prototype, 'onData').mockImplementationOnce(() => { throw new Error('listener failed'); });
    try {
      await expect(h.create(h.connect('w'))).rejects.toThrow('listener failed');
      expect(h.host.sessionIds).toEqual([]);
      const quit = h.mainRequest({ type: 'kill-all' }, 'kill-all-result');
      const repeated = h.mainRequest({ type: 'kill-all' }, 'kill-all-result');
      await sleep(10);
      expect(h.main.some((event) => event.type === 'kill-all-result')).toBe(false);
      finish();
      await Promise.all([quit, repeated]);
      expect(h.killedTrees).toEqual([h.ptys[0].pid]);
      expect(h.ptys[0].kills).toBe(1);
    } finally {
      finish();
      listener.mockRestore();
    }
  });

  it('serializes routine closures and skips a queued shell that exited on its own', async () => {
    let finish!: () => void;
    const cleaning = new Promise<void>((resolve) => { finish = resolve; });
    const h = harness({ killTree: () => cleaning });
    const port = h.connect('a');
    const first = await h.create(port);
    await h.create(port);
    const last = await h.create(port);
    port.send({ type: 'kill', sessionId: first.sessionId });
    h.host.handleMainMessage({ type: 'disconnect-window', windowId: 'a', killSessions: true });
    expect(h.host.sessionIds).toEqual([]);
    expect(h.killedTrees).toEqual([first.pid]);
    h.ptys[1].emitExit(0);
    finish();
    await until(() => h.ptys[2].kills);
    expect(h.killedTrees).toEqual([first.pid, last.pid]);
    expect(h.ptys[1].kills).toBe(0);
  });

  it('keeps an attached exit until its pending snapshot and buffered output are delivered', async () => {
    const h = harness();
    const session = await h.create(h.connect('a'));
    h.host.handleMainMessage({ type: 'transfer-sessions', fromWindowId: 'a', windowId: 'b', sessionIds: [session.sessionId] });
    const next = h.connect('b');
    next.send({ type: 'attach', sessionId: session.sessionId, requestId: 'a' });
    h.ptys[0].emitData('tail');
    h.ptys[0].emitExit(1);
    next.send({ type: 'list', requestId: 'l' });
    await until(() => next.ofType('exit').length);
    expect(next.ofType('attach-result')[0].ok).toBe(true);
    expect(next.data()).toBe('tail');
    next.send({ type: 'exit-ack', sessionId: session.sessionId, stream: next.ofType('exit')[0].stream });
    expect(h.host.sessionIds).toEqual([]);
  });
});

describe('PtyHost flow control', () => {
  it('pauses above the high watermark and resumes below the low watermark', async () => {
    const h = harness();
    const port = h.connect('w1');
    const { sessionId } = await h.create(port);
    const [pty] = h.ptys;

    pty.emitData('x'.repeat(FLOW_HIGH_WATERMARK));
    await until(() => port.data(sessionId).length === FLOW_HIGH_WATERMARK);
    expect(pty.pauses).toBe(0); // At, not above, the watermark.

    pty.emitData('y'.repeat(20_000));
    await until(() => port.data(sessionId).length === FLOW_HIGH_WATERMARK + 20_000);
    expect(pty.pauses).toBe(1);

    const { stream } = port.ofType('data')[0];
    port.send({ type: 'ack', sessionId, stream, chars: FLOW_HIGH_WATERMARK });
    expect(pty.resumes).toBe(0); // 20 000 outstanding is still above the low watermark.
    port.send({ type: 'ack', sessionId, stream, chars: 20_000 - FLOW_LOW_WATERMARK + 1 });
    expect(pty.resumes).toBe(1);
    expect(h.host.getSession(sessionId)?.flowState).toMatchObject({ unacked: FLOW_LOW_WATERMARK - 1, paused: false });
  });

  it('ignores an old ACK after a transfer round trip to the same port', async () => {
    const h = harness();
    const port = h.connect('a');
    const { sessionId } = await h.create(port);
    const data = 'X'.repeat(FLOW_HIGH_WATERMARK + 1);
    h.ptys[0].emitData(data);
    const first = port.ofType('data')[0].stream;
    h.host.handleMainMessage({ type: 'transfer-sessions', fromWindowId: 'a', windowId: 'b', sessionIds: [sessionId] });
    h.host.handleMainMessage({ type: 'transfer-sessions', fromWindowId: 'b', windowId: 'a', sessionIds: [sessionId] });
    port.send({ type: 'attach', requestId: 'again', sessionId });
    await until(() => port.ofType('attach-result')[0]);
    h.ptys[0].emitData(data);
    const second = port.ofType('data').at(-1)!.stream;
    expect(second).not.toBe(first);
    port.send({ type: 'ack', sessionId, stream: first, chars: data.length });
    expect(h.host.getSession(sessionId)?.flowState).toMatchObject({ paused: true, unacked: data.length });
    port.send({ type: 'ack', sessionId, stream: second, chars: data.length });
    expect(h.host.getSession(sessionId)?.flowState).toMatchObject({ paused: false, unacked: 0 });
  });

  it('batches output and resets the counters when the owner changes', async () => {
    const h = harness();
    const first = h.connect('w1');
    const { sessionId } = await h.create(first);
    const [pty] = h.ptys;
    for (let index = 0; index < 50; index += 1) pty.emitData('chunk ');
    await until(() => first.ofType('data').length);
    await sleep(20);
    expect(first.ofType('data')).toHaveLength(1);

    pty.emitData('z'.repeat(FLOW_HIGH_WATERMARK + 1));
    await until(() => pty.pauses === 1);

    h.host.handleMainMessage({ type: 'transfer-sessions', fromWindowId: 'w1', windowId: 'w2', sessionIds: [sessionId] });
    const second = h.connect('w2');
    second.send({ type: 'attach', requestId: 'a1', sessionId, paneId: 'pane-1', cols: 80, rows: 24 });
    expect(pty.resumes).toBe(1);
    expect(h.host.getSession(sessionId)?.flowState.unacked).toBe(0);
    await until(() => second.ofType('attach-result')[0]);
  });
});

describe('PtyHost ownership', () => {
  it('transfers a session to the attaching window with an exact snapshot', async () => {
    const h = harness();
    const a = h.connect('wa');
    const { sessionId } = await h.create(a);
    const [pty] = h.ptys;
    pty.emitData('hello from A\r\n');
    await until(() => a.data(sessionId).includes('hello from A'));

    h.host.handleMainMessage({ type: 'transfer-sessions', fromWindowId: 'wa', windowId: 'wb', sessionIds: [sessionId] });
    const b = h.connect('wb');
    b.send({ type: 'attach', requestId: 'att', sessionId, paneId: 'pane-moved', cols: 100, rows: 30 });
    // Arrives after the snapshot point: must not be in the snapshot, must follow the result.
    pty.emitData('after attach');
    const result = await until(() => b.ofType('attach-result')[0]);
    if (!result.ok) throw new Error(result.error);
    expect(result.snapshot).toContain('hello from A');
    expect(result.snapshot).not.toContain('after attach');
    expect(result.session).toMatchObject({ cols: 80, rows: 24, paneId: 'pane-moved' }); // Snapshot size.
    expect(b.messages.map((message) => message.type)).toEqual(['attach-result', 'data']);
    expect(b.data(sessionId)).toBe('after attach');
    expect(pty.resizes).toEqual([[100, 30]]); // Applied after the snapshot.

    const before = a.messages.length;
    pty.emitData('only for B');
    await until(() => b.data(sessionId).includes('only for B'));
    expect(a.messages.length).toBe(before);

    // The previous owner can no longer drive the session.
    a.send({ type: 'input', sessionId, data: 'from A' });
    a.send({ type: 'kill', sessionId });
    b.send({ type: 'input', sessionId, data: 'from B' });
    expect(pty.writes).toEqual(['from B']);
    expect(pty.kills).toBe(0);

    const list = await h.mainRequest({ type: 'list' }, 'list-result');
    expect(list.sessions[0]).toMatchObject({ sessionId, ownerWindowId: 'wb', cols: 100, rows: 30 });
  });

  it('protects a transferred shell through source disconnect and a slow destination bootstrap', async () => {
    const h = harness();
    const source = h.connect('source');
    const { sessionId } = await h.create(source);
    const [pty] = h.ptys;
    pty.emitData('before');
    h.host.handleMainMessage({ type: 'transfer-sessions', fromWindowId: 'other', windowId: 'wrong', sessionIds: [sessionId] });
    expect(h.host.getSession(sessionId)?.ownerWindowId).toBe('source');
    h.host.handleMainMessage({ type: 'transfer-sessions', fromWindowId: 'source', windowId: 'target', sessionIds: [sessionId] });
    source.send({ type: 'attach', requestId: 'stale', sessionId });
    expect(source.ofType('attach-result')[0].ok).toBe(false);
    source.send({ type: 'kill', sessionId });
    h.host.handleMainMessage({ type: 'disconnect-window', windowId: 'source', killSessions: true });
    pty.emitData(' during');
    expect(h.killedTrees).toEqual([]);
    const saved = await h.mainRequest({ type: 'serialize', scrollbackLines: 100, windowIds: ['target'] }, 'serialize-result');
    expect(saved.buffers[0]).toMatchObject({ sessionId, ownerWindowId: 'target', data: expect.stringContaining('before during') });
    const target = h.connect('target');
    target.send({ type: 'list', requestId: 'list' });
    expect(target.ofType('list-result')[0].sessions[0].sessionId).toBe(sessionId);
    target.send({ type: 'attach', requestId: 'new', sessionId });
    const attached = await until(() => target.ofType('attach-result')[0]);
    expect(attached).toMatchObject({ ok: true, snapshot: expect.stringContaining('before during') });
    expect(pty.kills).toBe(0);
  });

  it('replaces the port on connect-window and waits for attach', async () => {
    const h = harness();
    const first = h.connect('w1');
    const { sessionId } = await h.create(first);
    const [pty] = h.ptys;
    pty.emitData('before reload\r\n');
    await until(() => first.data(sessionId));

    const second = h.connect('w1');
    expect(first.closed).toBe(true);
    pty.emitData('during reload\r\n');
    first.send({ type: 'input', sessionId, data: 'stale' });
    second.send({ type: 'input', sessionId, data: 'not attached yet' });
    await sleep(20);
    expect(second.messages).toHaveLength(0);
    expect(pty.writes).toEqual([]);

    second.send({ type: 'attach', requestId: 'r', sessionId, paneId: 'pane-1', cols: 80, rows: 24 });
    const result = await until(() => second.ofType('attach-result')[0]);
    if (!result.ok) throw new Error(result.error);
    expect(result.snapshot).toContain('before reload');
    expect(result.snapshot).toContain('during reload');
    pty.emitData('live');
    await until(() => second.data(sessionId) === 'live');
  });

  it('kills owned sessions and their process trees on disconnect-window', async () => {
    const h = harness();
    const port = h.connect('w1');
    const { sessionId, pid } = await h.create(port);
    h.host.handleMainMessage({ type: 'disconnect-window', windowId: 'w1', killSessions: true });
    await until(() => h.ptys[0].kills === 1);
    expect(h.killedTrees).toEqual([pid]);
    expect(h.host.sessionIds).not.toContain(sessionId);
  });
});

describe('PtyHost headless mirror replies', () => {
  it('applies width settings to new and running shells and ignores unrelated or malformed updates', async () => {
    const h = harness();
    h.host.handleMainMessage({ type: 'init', shellIntegrationDir: '', handoffPipeName: null, unicodeVersion: 'graphemes' });
    const port = h.connect('w');
    const { sessionId, unicodeVersion } = await h.create(port);
    expect(unicodeVersion).toBe('graphemes');
    for (const version of ['graphemes', 'anything', '11', '11']) {
      h.host.handleMainMessage({ type: 'set-unicode', version });
    }
    await h.host.getSession(sessionId)!.serialize({});
    expect(port.ofType('unicode')).toEqual([{ type: 'unicode', sessionId, version: '11' }]);
    expect(h.host.getSession(sessionId)?.info().unicodeVersion).toBe('11');
    expect((await h.create(port, { paneId: 'p2' })).unicodeVersion).toBe('11');
  });

  it('answers DA1 with the renderer capability at delivery, even after an owner change', async () => {
    const h = harness();
    const port = h.connect('w1');
    const { sessionId } = await h.create(port, { sixel: true });
    const [pty] = h.ptys;

    pty.emitData(DA1_QUERY);
    await h.mainRequest({ type: 'serialize', scrollbackLines: 100 }, 'serialize-result'); // Mirror has parsed it.
    expect(pty.writes).toEqual(['\x1b[?62;4;9;22c']);

    h.host.handleMainMessage({ type: 'disconnect-window', windowId: 'w1', killSessions: false });
    pty.emitData(DA1_QUERY);
    await until(() => pty.writes.length === 2);
    expect(pty.writes).toEqual(['\x1b[?62;4;9;22c', DA1_REPLY]);
    expect(h.host.getSession(sessionId)?.exited).toBe(false);
  });

  it('turns handoff offers into ownerless sessions the mirror answers for', async () => {
    const h = harness();
    h.host.handleMainMessage({ type: 'init', shellIntegrationDir: '', handoffPipeName: '\\\\.\\pipe\\lookout-test', windowsBuild: 26200, scrollback: 1000 });
    expect(h.handoff.pipeName).toBe('\\\\.\\pipe\\lookout-test');
    const pty = new FakePty();
    h.handoff.onSession?.({ pty, title: 'C:\\Windows\\System32\\cmd.exe', cols: 120, rows: 30 });
    const arrived = await until(() => h.main.find((message): message is Extract<HostToMain, { type: 'handoff-arrived' }> => message.type === 'handoff-arrived'));
    expect(arrived.session).toMatchObject({ kind: 'handoff', paneId: null, shellKind: 'cmd', cols: 120, rows: 30, pid: pty.pid });

    pty.emitData(DA1_QUERY);
    await until(() => pty.writes.includes(DA1_REPLY));

    const port = h.connect('w1');
    port.send({ type: 'attach', requestId: 'h', sessionId: arrived.session.sessionId, paneId: 'pane-h', cols: 120, rows: 30, sixel: true });
    await until(() => port.ofType('attach-result')[0]);
    pty.emitData(DA1_QUERY);
    await until(() => port.data().includes(DA1_QUERY));
    await h.mainRequest({ type: 'serialize', scrollbackLines: 10 }, 'serialize-result');
    expect(pty.writes).toEqual([DA1_REPLY, '\x1b[?62;4;9;22c']);
  });

  it.each(['running', 'exited', 'claimed'])('tracks a %s handoff through target selection and window close', async (state) => {
    const h = harness();
    h.host.handleMainMessage({ type: 'init', shellIntegrationDir: '', handoffPipeName: 'fixture' });
    const pty = new FakePty();
    h.handoff.onSession?.({ pty, title: 'cmd.exe', cols: 80, rows: 24 });
    const [sessionId] = h.host.sessionIds;
    const session = h.host.getSession(sessionId)!;
    if (state !== 'running') {
      pty.emitData('short command');
      pty.emitExit(42);
    }
    h.host.handleMainMessage({ type: 'assign-handoff', sessionId, windowId: 'target' });
    h.host.handleMainMessage({ type: 'assign-handoff', sessionId, windowId: 'other' });
    expect(session.ownerWindowId).toBe('target');
    if (state === 'claimed') {
      const port = h.connect('target');
      port.send({ type: 'attach', sessionId, paneId: 'p', requestId: 'claim' });
      await until(() => port.ofType('exit')[0]);
      expect(port.ofType('attach-result')[0]).toMatchObject({ ok: true, snapshot: 'short command' });
      expect(port.ofType('exit')[0].exitCode).toBe(42);
      port.send({ type: 'exit-ack', sessionId, stream: port.ofType('exit')[0].stream });
      expect(h.host.sessionIds).toEqual([]);
    }
    h.host.handleMainMessage({ type: 'disconnect-window', windowId: 'target', killSessions: true });
    expect(h.host.sessionIds).toEqual([]);
    if (state === 'running') await until(() => pty.kills === 1);
    expect(await session.serialize({})).toBeNull();
    expect(h.killedTrees).toEqual(state === 'running' ? [pty.pid] : []);
  });

  it('logs and survives a handoff server that fails to start', () => {
    const h = harness({ startHandoff: () => { throw new Error('pipe busy'); } });
    h.host.handleMainMessage({ type: 'init', shellIntegrationDir: '', handoffPipeName: '\\\\.\\pipe\\x', windowsBuild: 1, scrollback: 10 });
    expect(h.main).toContainEqual({ type: 'log', level: 'error', message: expect.stringContaining('pipe busy') });
  });
});

describe('PtyHost exit', () => {
  it('releases a retained mirror on explicit close without killing an exited PID', async () => {
    const h = harness();
    const port = h.connect('w1');
    const { sessionId } = await h.create(port);
    h.ptys[0].emitData('last output');
    h.ptys[0].emitExit(3);
    const saved = h.mainRequest({ type: 'serialize', scrollbackLines: 20 }, 'serialize-result');
    port.send({ type: 'kill', sessionId });
    expect(h.host.sessionIds).toEqual([]);
    expect((await saved).buffers[0].data).toContain('last output');
    expect(h.killedTrees).toEqual([]);
    expect(h.ptys[0].kills).toBe(0);
  });

  it('drops a session whose exit reached its attached owner', async () => {
    const h = harness();
    const port = h.connect('w1');
    const { sessionId } = await h.create(port);
    h.ptys[0].emitData('bye');
    h.ptys[0].emitExit(0);
    const { stream } = port.ofType('exit')[0];
    expect(port.messages.slice(-2)).toEqual([{ type: 'data', sessionId, stream, data: 'bye' }, { type: 'exit', sessionId, stream, exitCode: 0 }]);
    expect(h.host.sessionIds).toEqual([sessionId]);
    port.send({ type: 'exit-ack', sessionId, stream });
    expect(h.host.sessionIds).toEqual([]);
  });

  it('retains a posted exit across tear-off until the new owner acknowledges it', async () => {
    const h = harness();
    const source = h.connect('source');
    const { sessionId } = await h.create(source);
    source.send({ type: 'exit-ack', sessionId, stream: 1 }); // Not exited yet.
    h.ptys[0].emitData('head tail');
    h.ptys[0].emitExit(5);
    const old = source.ofType('exit')[0].stream;
    h.host.handleMainMessage({ type: 'transfer-sessions', fromWindowId: 'source', windowId: 'target', sessionIds: [sessionId] });
    const target = h.connect('target');
    target.send({ type: 'list', requestId: 'list' });
    expect(target.ofType('list-result')[0].sessions).toMatchObject([{ sessionId, exited: true, exitCode: 5 }]);
    target.send({ type: 'attach', requestId: 'restore', sessionId });
    await until(() => target.ofType('exit').length);
    expect(target.ofType('attach-result')[0]).toMatchObject({ ok: true, snapshot: 'head tail' });
    const { stream, exitCode } = target.ofType('exit')[0];
    expect(exitCode).toBe(5);
    source.send({ type: 'exit-ack', sessionId, stream: old });
    target.send({ type: 'exit-ack', sessionId, stream: old });
    expect(h.host.sessionIds).toEqual([sessionId]);
    target.send({ type: 'exit-ack', sessionId, stream });
    expect(h.host.sessionIds).toEqual([]);
  });

  it('keeps a detached exit through listing until the window actually attaches', async () => {
    const h = harness();
    const first = h.connect('w1');
    const { sessionId } = await h.create(first);
    const second = h.connect('w1'); // Renderer reload.
    h.ptys[0].emitExit(3);
    expect(second.ofType('exit')).toEqual([]);

    const mainList = await h.mainRequest({ type: 'list' }, 'list-result');
    expect(mainList.sessions).toEqual([expect.objectContaining({ sessionId, exited: true, exitCode: 3, ownerWindowId: 'w1' })]);

    second.send({ type: 'list', requestId: 'l1' });
    expect(second.ofType('list-result')[0].sessions).toEqual([expect.objectContaining({ sessionId, exited: true, exitCode: 3 })]);
    second.send({ type: 'list', requestId: 'l2' });
    expect(second.ofType('list-result')[1].sessions).toEqual(second.ofType('list-result')[0].sessions);
    second.send({ type: 'attach', requestId: 'attach', sessionId });
    await until(() => second.ofType('exit')[0]);
    expect(second.ofType('exit')[0].exitCode).toBe(3);
    second.send({ type: 'exit-ack', sessionId, stream: second.ofType('exit')[0].stream });
    expect(h.host.sessionIds).toEqual([]);
  });

  it('reports a detached exit to the window that attaches', async () => {
    const h = harness();
    const first = h.connect('w1');
    const { sessionId } = await h.create(first);
    h.ptys[0].emitData('last words\r\n');
    first.remoteClose(); // Renderer crashed.
    h.ptys[0].emitExit(9);

    const second = h.connect('w1');
    second.send({ type: 'attach', requestId: 'r', sessionId, paneId: 'pane-1', cols: 80, rows: 24 });
    const result = await until(() => second.ofType('attach-result')[0]);
    if (!result.ok) throw new Error(result.error);
    expect(result.session).toMatchObject({ exited: true, exitCode: 9 });
    expect(result.snapshot).toContain('last words');
    const { stream } = second.ofType('exit')[0];
    expect(second.ofType('exit')).toEqual([{ type: 'exit', sessionId, stream, exitCode: 9 }]);
    second.send({ type: 'exit-ack', sessionId, stream });
    expect(h.host.sessionIds).toEqual([]);
  });

  it('kills the process tree before the pty', async () => {
    const h = harness();
    const port = h.connect('w1');
    const { sessionId, pid } = await h.create(port);
    port.send({ type: 'kill', sessionId });
    await until(() => h.ptys[0].kills === 1);
    expect(h.killedTrees).toEqual([pid]);
  });
});

describe('PtyHost robustness', () => {
  it('ignores malformed messages from main and renderers', async () => {
    const h = harness();
    for (const message of [null, undefined, 'init', 42, [], { type: 7 }, { type: 'nope' }, { type: 'serialize' },
      { type: 'connect-window', windowId: 5 }, { type: 'disconnect-window' }, { type: 'set-scrollback', scrollback: -1 },
      { type: 'list' }, { type: 'kill-all' }, { type: 'init', scrollback: 'many' }]) {
      expect(() => h.host.handleMainMessage(message)).not.toThrow();
    }
    const orphanPort = new FakePort();
    h.host.handleMainMessage({ type: 'connect-window' }, [orphanPort]);
    expect(orphanPort.closed).toBe(true);

    const port = h.connect('w1');
    const { sessionId } = await h.create(port);
    for (const message of [null, 'x', { type: 1 }, { type: 'input' }, { type: 'input', sessionId, data: 5 },
      { type: 'resize', sessionId, cols: -1, rows: 10 }, { type: 'resize', sessionId, cols: 1.5, rows: 10 },
      { type: 'resize', sessionId, cols: 80, rows: 24 }, { type: 'ack', sessionId, stream: 1, chars: Number.NaN },
      { type: 'ack', sessionId, stream: 1, chars: -5 }, { type: 'kill', sessionId: {} }, { type: 'attach', sessionId },
      { type: 'attach', requestId: 'x', sessionId: 'missing' }, { type: 'create', paneId: 'p' },
      { type: 'create', requestId: 'c', paneId: 'p', launch: null }, { type: 'list' }]) {
      expect(() => port.send(message)).not.toThrow();
    }
    expect(h.ptys[0].resizes).toEqual([]); // Invalid sizes and the no-op were ignored.
    expect(port.ofType('attach-result')).toEqual([{ type: 'attach-result', requestId: 'x', ok: false, error: expect.any(String) }]);
    await until(() => port.ofType('create-result').find((message) => message.requestId === 'c'));

    // Still fully functional.
    port.send({ type: 'input', sessionId, data: 'ok' });
    expect(h.ptys[0].writes).toEqual(['ok']);
    const second = await h.create(port, { paneId: 'pane-2' });
    expect(second.sessionId).not.toBe(sessionId);
  });

  it('isolates a session whose pty throws', async () => {
    const h = harness();
    const port = h.connect('w1');
    const broken = await h.create(port);
    const healthy = await h.create(port, { paneId: 'pane-2' });
    const [brokenPty, healthyPty] = h.ptys;
    brokenPty.write = () => { throw new Error('pipe closed'); };
    brokenPty.resize = () => { throw new Error('pipe closed'); };
    port.send({ type: 'input', sessionId: broken.sessionId, data: 'x' });
    port.send({ type: 'resize', sessionId: broken.sessionId, cols: 90, rows: 20 });
    port.send({ type: 'input', sessionId: healthy.sessionId, data: 'y' });
    healthyPty.emitData('still alive');
    await until(() => port.data(healthy.sessionId) === 'still alive');
    expect(healthyPty.writes).toEqual(['y']);
    expect(h.main.some((message) => message.type === 'log' && message.message.includes('pipe closed'))).toBe(true);
  });

  it('filters by both owner and pane before starting any mirror serialization', async () => {
    const h = harness();
    const w1 = h.connect('a');
    const w2 = h.connect('b');
    const keep = await h.create(w1, { paneId: 'p1' });
    const otherPane = await h.create(w1, { paneId: 'p2' });
    const otherWindow = await h.create(w2, { paneId: 'p3' });
    const skipped = [otherPane, otherWindow].map((entry) => vi.spyOn(h.host.getSession(entry.sessionId)!, 'serialize'));
    const result = await h.mainRequest({
      type: 'serialize', scrollbackLines: 50, windowIds: ['a'], paneIds: ['p1', 'p3'],
    }, 'serialize-result');
    expect(result.buffers.map((entry) => entry.sessionId)).toEqual([keep.sessionId]);
    for (const spy of skipped) expect(spy).not.toHaveBeenCalled();
  });

  it('waits for disconnect cleanup even after a session disappears from the live list', async () => {
    const h = harness();
    const pane = await h.create(h.connect('w'));
    let finish!: () => void;
    const killed = new Promise<void>((resolve) => { finish = resolve; });
    vi.spyOn(h.host.getSession(pane.sessionId)!, 'kill').mockReturnValue(killed);
    h.host.handleMainMessage({ type: 'disconnect-window', windowId: 'w', killSessions: true });
    expect(h.host.sessionIds).toEqual([]);
    const stopped = h.mainRequest({ type: 'kill-all' }, 'kill-all-result');
    await sleep(10);
    expect(h.main.some((entry) => entry.type === 'kill-all-result')).toBe(false);
    finish();
    await stopped;
  });

  it('finishes an accepted persistence request if an attached shell exits before the mirror drains', async () => {
    const h = harness();
    const port = h.connect('w');
    const { sessionId } = await h.create(port);
    h.ptys[0].emitData('keep this');
    const pending = h.mainRequest({ type: 'serialize', scrollbackLines: 50 }, 'serialize-result');
    h.ptys[0].emitData(' (after cut)');
    h.ptys[0].emitExit(0);
    port.send({ type: 'exit-ack', sessionId, stream: port.ofType('exit')[0].stream });
    expect(h.host.getSession(sessionId)).toBeUndefined();
    const { buffers } = await pending;
    expect(buffers).toEqual([{ paneId: 'pane-1', sessionId, ownerWindowId: 'w', data: 'keep this' }]);
  });

  it.each(['attached', 'detached', 'retired'])('posts both snapshots before quit starts cleanup of a %s shell', async (mode) => {
    let postedAtKill = -1;
    const h = harness({ killTree: async () => {
      postedAtKill = h.main.filter((event) => event.type === 'serialize-result').length;
    } });
    const port = h.connect('w');
    const { sessionId, pid } = await h.create(port);
    if (mode === 'detached') port.remoteClose();
    h.ptys[0].emitData('one');
    const first = h.mainRequest({ type: 'serialize' }, 'serialize-result');
    h.ptys[0].emitData(' two');
    const second = h.mainRequest({ type: 'serialize' }, 'serialize-result');
    h.ptys[0].emitData(' after');
    if (mode === 'retired') port.send({ type: 'kill', sessionId });
    const stopped = h.mainRequest({ type: 'kill-all' }, 'kill-all-result');
    expect(h.killedTrees).toEqual(mode === 'retired' ? [pid] : []);
    expect(h.main.some((m) => m.type === 'serialize-result')).toBe(false);
    if (mode === 'retired') h.ptys[0].emitExit(5);
    const [a, b, ack] = await Promise.all([first, second, stopped]);
    expect(postedAtKill).toBe(mode === 'retired' ? 0 : 2);
    expect(h.killedTrees).toEqual([pid]);
    expect(a.buffers[0].data).toBe('one');
    expect(b.buffers[0].data).toBe('one two');
    expect(h.main.at(-1)).toBe(ack);
  });

  it('returns cleared screens but omits unavailable mirrors from the same request', async () => {
    const h = harness();
    const port = h.connect('w');
    const cleared = await h.create(port);
    const failed = await h.create(port, { paneId: 'pane-2' });
    const lost = await h.create(port, { paneId: 'pane-3' });
    vi.spyOn(h.host.getSession(failed.sessionId)!, 'serialize').mockResolvedValue(null);
    vi.spyOn(h.host.getSession(lost.sessionId)!, 'serialize').mockRejectedValue(new Error('mirror unavailable'));
    const result = await h.mainRequest({ type: 'serialize' }, 'serialize-result');
    expect(result.buffers).toEqual([{ sessionId: cleared.sessionId, paneId: 'pane-1', ownerWindowId: 'w', data: '' }]);
  });

  it.each([undefined, 250, -1000])('keeps healthy siblings within the capture deadline (transport delay %s)', async (delay) => {
    const h = harness();
    const port = h.connect('w');
    const stuck = await h.create(port);
    const healthy = await h.create(port, { paneId: 'pane-2' });
    vi.spyOn(h.host.getSession(stuck.sessionId)!, 'serialize').mockReturnValue(new Promise(() => {}));
    vi.spyOn(h.host.getSession(healthy.sessionId)!, 'serialize').mockResolvedValue('fresh');
    vi.useFakeTimers();
    try {
      const deadlineMs = delay === undefined ? undefined : Date.now() + SERIALIZE_TIMEOUT_MS - delay;
      h.host.handleMainMessage({ type: 'serialize', requestId: 'capture', deadlineMs });
      await vi.advanceTimersByTimeAsync(SERIALIZE_TIMEOUT_MS - Math.max(0, delay ?? 0) - 1);
      h.host.handleMainMessage({ type: 'kill-all', requestId: 'quit' });
      await vi.advanceTimersByTimeAsync(0);
      expect(h.killedTrees).toEqual([]);
      expect(h.main.some((m) => m.type === 'kill-all-result')).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(h.killedTrees).toEqual([stuck.pid, healthy.pid]);
      expect(h.main.slice(-2)).toMatchObject([
        { type: 'serialize-result', buffers: [{ paneId: 'pane-2', data: 'fresh' }] },
        { type: 'kill-all-result' },
      ]);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('serializes persistence buffers without the alt buffer and kills all sessions', async () => {
    const h = harness();
    const port = h.connect('w1');
    const { sessionId } = await h.create(port);
    h.ptys[0].emitData('main screen\r\n\x1b[?1049halt screen');
    const serialized = await h.mainRequest({ type: 'serialize', scrollbackLines: 50 }, 'serialize-result');
    expect(serialized.buffers).toEqual([{ sessionId, paneId: 'pane-1', ownerWindowId: 'w1', data: expect.stringContaining('main screen') }]);
    expect(serialized.buffers[0].data).not.toContain('alt screen');

    await h.mainRequest({ type: 'kill-all' }, 'kill-all-result');
    expect(h.ptys[0].kills).toBe(1);
    expect(h.host.sessionIds).toEqual([]);
  });
});

describe('fresh environment', () => {
  const systemOutput = [
    '',
    'HKEY_LOCAL_MACHINE\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment',
    '    ComSpec    REG_EXPAND_SZ    %SystemRoot%\\system32\\cmd.exe',
    '    Path    REG_EXPAND_SZ    %SystemRoot%\\system32;%SystemRoot%',
    '    PATHEXT    REG_SZ    .COM;.EXE;.BAT;.CMD',
    '    Empty    REG_SZ    ',
    '    Flags    REG_DWORD    0x1',
    '',
  ].join('\r\n');
  const userOutput = [
    'HKEY_CURRENT_USER\\Environment',
    '    Path    REG_EXPAND_SZ    %USERPROFILE%\\bin;C:\\Users\\Bjørn\\tools',
    '    TEMP    REG_EXPAND_SZ    %USERPROFILE%\\AppData\\Local\\Temp',
    '    OneDrive    REG_SZ    C:\\Users\\Bjørn\\OneDrive',
    '    (Default)    REG_SZ    ignored',
  ].join('\r\n');

  it('parses reg.exe output', () => {
    expect(parseRegQuery(systemOutput)).toEqual([
      { name: 'ComSpec', type: 'REG_EXPAND_SZ', value: '%SystemRoot%\\system32\\cmd.exe' },
      { name: 'Path', type: 'REG_EXPAND_SZ', value: '%SystemRoot%\\system32;%SystemRoot%' },
      { name: 'PATHEXT', type: 'REG_SZ', value: '.COM;.EXE;.BAT;.CMD' },
      { name: 'Empty', type: 'REG_SZ', value: '' },
    ]);
  });

  it('keeps values that contain line breaks whole', () => {
    // Real reg.exe output: an LF inside a value prints as CRLF, a CRLF as CR CR LF.
    const output = '\r\nHKEY_CURRENT_USER\\Environment\r\n'
      + '    Path    REG_EXPAND_SZ    C:\\a;\r\n  C:\\Users\\c\\.local\\bin;C:\\docker\\bin\r\n'
      + '    CrLf    REG_EXPAND_SZ    C:\\a;\r\r\n  C:\\b;C:\\c\r\n'
      + '    Gap    REG_SZ    one\r\n\r\ntwo\r\n'
      + '    Flags    REG_DWORD    0x1\r\n'
      + '    After    REG_SZ    tail\r\n\r\n'
      + 'HKEY_CURRENT_USER\\Environment\\Subkey\r\n';
    expect(parseRegQuery(output)).toEqual([
      { name: 'Path', type: 'REG_EXPAND_SZ', value: 'C:\\a;\n  C:\\Users\\c\\.local\\bin;C:\\docker\\bin' },
      { name: 'CrLf', type: 'REG_EXPAND_SZ', value: 'C:\\a;\r\n  C:\\b;C:\\c' },
      { name: 'Gap', type: 'REG_SZ', value: 'one\n\ntwo' },
      { name: 'After', type: 'REG_SZ', value: 'tail' },
    ]);
  });

  it('expands values, joins PATH and keeps the process casing', () => {
    const env = mergeEnvironment(
      { SYSTEMROOT: 'C:\\Windows', USERPROFILE: 'C:\\Users\\Bjørn', PATH: 'C:\\stale', temp: 'C:\\old', KEEP: '1' },
      parseRegQuery(systemOutput),
      parseRegQuery(userOutput),
    );
    expect(env).toEqual({
      SYSTEMROOT: 'C:\\Windows',
      USERPROFILE: 'C:\\Users\\Bjørn',
      PATH: 'C:\\Windows\\system32;C:\\Windows;C:\\Users\\Bjørn\\bin;C:\\Users\\Bjørn\\tools',
      temp: 'C:\\Users\\Bjørn\\AppData\\Local\\Temp',
      KEEP: '1',
      ComSpec: 'C:\\Windows\\system32\\cmd.exe',
      PATHEXT: '.COM;.EXE;.BAT;.CMD',
      Empty: '',
      OneDrive: 'C:\\Users\\Bjørn\\OneDrive',
    });
  });

  it('keeps the logon user instead of the system hive USERNAME=SYSTEM', () => {
    const env = mergeEnvironment(
      { USERNAME: 'alex', USERPROFILE: 'C:\\Users\\alex', APPDATA: 'C:\\Users\\alex\\AppData\\Roaming' },
      parseRegQuery(['    USERNAME    REG_SZ    SYSTEM', '    windir    REG_EXPAND_SZ    C:\\Windows'].join('\r\n')),
      parseRegQuery(['    APPDATA    REG_SZ    D:\\elsewhere', '    LogDir    REG_EXPAND_SZ    %USERPROFILE%\\logs'].join('\r\n')),
    );
    expect(env).toEqual({
      USERNAME: 'alex',
      USERPROFILE: 'C:\\Users\\alex',
      APPDATA: 'C:\\Users\\alex\\AppData\\Roaming',
      windir: 'C:\\Windows',
      LogDir: 'C:\\Users\\alex\\logs',
    });
  });

  it.runIf(process.platform === 'win32')('reads the real registry without changing who the user is', async () => {
    const env = await new FreshEnvironment({ readTimeoutMs: 10_000 }).get();
    const value = (name: string) => Object.entries(env).find(([key]) => key.toLowerCase() === name)?.[1];
    expect(value('username')).toBe(process.env.USERNAME);
    expect(value('userprofile')).toBe(process.env.USERPROFILE);
    expect(value('comspec')).toBeTruthy();
  });

  /** A registry fake whose HKLM reads return `system<n>`, optionally held open or failing. */
  function fakeRegistry() {
    const registry = {
      reads: 0,
      hold: false,
      fail: false,
      release: () => {},
      query: async (key: string): Promise<string> => {
        if (!key.startsWith('HKLM')) {
          return '';
        }
        registry.reads += 1;
        const read = registry.reads;
        if (registry.hold) {
          await new Promise<void>((resolve) => { registry.release = resolve; });
        }
        if (registry.fail) {
          throw new Error('reg.exe failed');
        }
        return `    Path    REG_SZ    system${read}`;
      },
    };
    return registry;
  }

  it('reads the registry again for a spawn once the last read is stale', async () => {
    let now = 0;
    const registry = fakeRegistry();
    const environment = new FreshEnvironment({ ttlMs: 2_000, now: () => now, baseEnvironment: () => ({}), query: registry.query });

    expect(await environment.get()).toEqual({ Path: 'system1' });
    now = 1_000;
    expect(await environment.get()).toEqual({ Path: 'system1' }); // Same burst: no new read.
    now = 60_000;
    // E.g. a tab opened after an install changed PATH: it must see the change, not the cache.
    expect(await environment.get()).toEqual({ Path: 'system2' });
    expect(registry.reads).toBe(2);
  });

  it('shares one read between concurrent spawns', async () => {
    const registry = fakeRegistry();
    const environment = new FreshEnvironment({ baseEnvironment: () => ({}), query: registry.query });
    const envs = await Promise.all([environment.get(), environment.get(), environment.get()]);
    expect(envs).toEqual([{ Path: 'system1' }, { Path: 'system1' }, { Path: 'system1' }]);
    expect(registry.reads).toBe(1);
  });

  it('falls back to the process environment when the first read is slow', async () => {
    const registry = fakeRegistry();
    registry.hold = true;
    const environment = new FreshEnvironment({ readTimeoutMs: 20, baseEnvironment: () => ({ Path: 'base' }), query: registry.query });

    expect(await environment.get()).toEqual({ Path: 'base' });
    registry.hold = false;
    registry.release();
    await sleep(5);
    expect(await environment.get()).toEqual({ Path: 'system1' });
  });

  it('uses the last good environment when a read is slow, without waiting on it twice', async () => {
    let now = 0;
    const warnings: string[] = [];
    const registry = fakeRegistry();
    const environment = new FreshEnvironment({
      readTimeoutMs: 20,
      now: () => now,
      baseEnvironment: () => ({ Path: 'base' }),
      query: registry.query,
      log: (level, message) => { if (level === 'warn') warnings.push(message); },
    });
    expect(await environment.get()).toEqual({ Path: 'system1' });

    now = 60_000;
    registry.hold = true;
    expect(await environment.get()).toEqual({ Path: 'system1' }); // Timed out.
    expect(await environment.get()).toEqual({ Path: 'system1' }); // Same slow read: no second wait.
    expect(warnings).toHaveLength(1);
    expect(registry.reads).toBe(2);

    registry.hold = false;
    registry.release();
    await sleep(5);
    expect(await environment.get()).toEqual({ Path: 'system2' });
  });

  it('uses the last good environment when a read fails', async () => {
    let now = 0;
    const registry = fakeRegistry();
    const environment = new FreshEnvironment({ now: () => now, baseEnvironment: () => ({ Path: 'base' }), query: registry.query });
    expect(await environment.get()).toEqual({ Path: 'system1' });

    now = 60_000;
    registry.fail = true;
    expect(await environment.get()).toEqual({ Path: 'system1' });
    registry.fail = false;
    expect(await environment.get()).toEqual({ Path: 'system3' }); // Retried on the next spawn.
  });
});
