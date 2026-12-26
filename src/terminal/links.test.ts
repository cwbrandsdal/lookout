import type { ILink, Terminal } from '@xterm/xterm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PathProbe } from '../shared/ipc';
import { createFileLinkProvider, extractCandidates, type FileLinkCache, type FileLinkOptions } from './links';

const resolvePaths = async (inputs: string[], cwd: string): Promise<PathProbe[]> =>
  inputs.map((input) => ({ input, resolved: cwd + '/' + input, isDirectory: false }));

function pane(text: string, probe: FileLinkOptions['probe'], cache: FileLinkCache = new Map()) {
  const state = { cwd: 'C:/repo', text };
  const line = { translateToString: () => state.text };
  const terminal = { buffer: { active: { getLine: () => line } } } as unknown as Terminal;
  const activate = vi.fn();
  const provider = createFileLinkProvider(terminal, { probe, getCwd: () => state.cwd, activate, cache });
  const links = () => new Promise<ILink[] | undefined>((done) => provider.provideLinks(3, done));
  return { state, links, activate, provider };
}

afterEach(() => vi.useRealTimers());

describe('file links', () => {
  it('keeps offsets, Windows and relative paths, duplicates and compiler suffixes', () => {
    const text = 'build complete C:\\repo\\app.ts:41:3 ./build/index.html(4,\u202f2) app.ts app.ts';
    const links = extractCandidates(text);
    expect(links.map(({ path, line, column }) => [path, line, column])).toEqual([
      ['C:\\repo\\app.ts', 41, 3], ['./build/index.html', 4, 2],
      ['app.ts', undefined, undefined], ['app.ts', undefined, undefined],
    ]);
    for (const link of links) expect(text.slice(link.start, link.start + link.raw.length)).toBe(link.raw);
    expect(extractCandidates('hello world 123 1.2.3 https://example.com/index.html')).toEqual([]);
    expect(extractCandidates('a.txt '.repeat(80))).toHaveLength(24);
    expect(extractCandidates('a.txt')[0].start).toBe(0);
  });

  it('shares pending paths across panes and keeps each link location distinct', async () => {
    const probe = vi.fn(resolvePaths);
    const cache: FileLinkCache = new Map();
    const a = pane('a.ts:4 a.ts:7 b.ts', probe, cache);
    const b = pane('b.ts a.ts:1:9 c.ts', probe, cache);
    const [first, second] = await Promise.all([a.links(), b.links()]);
    expect(probe.mock.calls).toEqual([[['a.ts', 'b.ts'], 'C:/repo'], [['c.ts'], 'C:/repo']]);
    expect(first?.map((link) => link.range.start.x)).toEqual([1, 8, 15]);
    expect(second?.map((link) => link.text)).toEqual(['b.ts', 'a.ts:1:9', 'c.ts']);
    second![1].activate({} as MouseEvent, 'a.ts:1:9');
    expect(b.activate).toHaveBeenCalledWith({}, { path: 'C:/repo/a.ts', line: 1, column: 9, isDirectory: false });
    const callback = vi.fn();
    a.provider.provideLinks(3, callback);
    expect(callback).toHaveBeenCalledOnce(); // Warm results remain synchronous.
    expect(probe).toHaveBeenCalledTimes(2);
  });

  it('skips long dividers without trimming real paths or shifting later links', () => {
    const parent = '../'.repeat(2048);
    const file = parent + 'readme.md';
    const text = 'build [' + '.'.repeat(8192) + '] ' + parent + ' ' + file + ' index.ts:42';
    expect(extractCandidates(text).map(({ start, raw }) => [start, raw])).toEqual([
      [text.indexOf(file), file], [text.indexOf('index.ts'), 'index.ts:42'],
    ]);
    expect(extractCandidates('....\\\\host\\src\\file.log...')[0]).toMatchObject({
      start: 4, raw: '\\\\host\\src\\file.log...', path: '\\\\host\\src\\file.log',
    });
  });

  it('uses a newer probe when a slow lookup outlives its TTL', async () => {
    vi.useFakeTimers();
    let done!: (results: PathProbe[]) => void;
    const slow = new Promise<PathProbe[]>((resolve) => { done = resolve; });
    const probe = vi.fn(resolvePaths).mockReturnValueOnce(slow);
    const a = pane('app.ts', probe);
    const first = a.links();
    vi.advanceTimersByTime(8001);
    expect(await a.links()).toHaveLength(1);
    done([{ input: 'app.ts', resolved: null, isDirectory: false }]);
    expect(await first).toHaveLength(1);
    expect(await a.links()).toHaveLength(1);
    expect(probe).toHaveBeenCalledTimes(2);
  });

  it('retries rejected or omitted probes, and expires negative results', async () => {
    vi.useFakeTimers();
    const probe = vi.fn(resolvePaths).mockImplementationOnce(() => { throw new Error('bridge closed'); })
      .mockRejectedValueOnce(new Error('unavailable')).mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ input: 'app.ts', resolved: null, isDirectory: false }]);
    const a = pane('app.ts', probe);
    for (let i = 0; i < 5; i++) expect(await a.links()).toBeUndefined();
    expect(probe).toHaveBeenCalledTimes(4);
    vi.advanceTimersByTime(8001);
    expect(await a.links()).toHaveLength(1);
    a.state.cwd = 'D:/repo';
    expect(await a.links()).toHaveLength(1);
    expect(probe).toHaveBeenLastCalledWith(['app.ts'], 'D:/repo');
  });

  it.each(['cwd', 'text'] as const)('ignores a stale hover after the %s changes', async (key) => {
    const a = pane('old.ts', resolvePaths);
    const first = a.links();
    a.state[key] = 'new.ts';
    expect(await first).toBeUndefined();
    expect(await a.links()).toHaveLength(1);
  });

  it('bounds the shared cache without losing a pending result during eviction', async () => {
    const cache: FileLinkCache = new Map();
    let release!: () => void;
    const hold = new Promise<void>((done) => { release = done; });
    const old = pane('before.ts', async (...args) => { await hold; return resolvePaths(...args); }, cache);
    const first = old.links();
    const active = pane('', resolvePaths, cache);
    for (let i = 0; i < 84; i++) {
      active.state.text = Array.from({ length: 24 }, (_, j) => 'test-' + i + '-' + j + '.log').join(' ');
      expect(await active.links()).toHaveLength(24);
    }
    expect(cache.size).toBe(2000);
    release();
    expect((await first)?.[0].text).toBe('before.ts');
    expect(cache.size).toBe(2000);
  });
});
