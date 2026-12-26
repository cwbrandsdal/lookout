import { execFileSync } from 'node:child_process';
import type { FSWatcher } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { GitService, parsePorcelainV2, type GitStatus } from './git-service';

const NUL = '\0';

function record(...fields: string[]): string {
  return fields.map((field) => field + NUL).join('');
}

describe('parsePorcelainV2', () => {
  it('parses branch headers and counts staged, unstaged, untracked and conflicted entries', () => {
    const output = record(
      '# branch.oid 4f2c1d0e9b8a7f6e5d4c3b2a1f0e9d8c7b6a5f4e',
      '# branch.head feature/my branch',
      '# branch.upstream origin/feature/my branch',
      '# branch.ab +3 -1',
      '1 M. N... 100644 100644 100644 aaaa bbbb src/staged.ts',
      '1 .M N... 100644 100644 100644 aaaa aaaa src/unstaged file.ts',
      '1 MM N... 100644 100644 100644 aaaa bbbb both.ts',
      '1 A. N... 000000 100644 100644 0000 cccc added.ts',
      '1 .D N... 100644 100644 000000 aaaa aaaa deleted.ts',
      '2 R. N... 100644 100644 100644 aaaa aaaa R100 new name.ts',
      'old name.ts',
      'u UU N... 100644 100644 100644 100644 aaaa bbbb cccc conflict.ts',
      '? untracked one.txt',
      '? untracked-two.txt',
      '! ignored.log',
    );
    expect(parsePorcelainV2(output)).toEqual({
      branch: 'feature/my branch',
      detached: false,
      upstream: 'origin/feature/my branch',
      ahead: 3,
      behind: 1,
      dirty: true,
      staged: 4,
      unstaged: 3,
      untracked: 2,
      conflicted: 1,
    });
  });

  it('does not mistake a rename source path for a record', () => {
    // The original path of a rename looks like an untracked record ("? ...") on purpose.
    const output = record('# branch.oid abc1234def', '# branch.head main', '2 .M N... 100644 100644 100644 a a R090 b.txt', '? looks-untracked.txt');
    expect(parsePorcelainV2(output)).toMatchObject({ staged: 0, unstaged: 1, untracked: 0 });
  });

  it('decodes UTF-8 headers without interpreting filenames, including rename sources', () => {
    const output = Buffer.concat([
      Buffer.from(record('# branch.head løsning/β', '# branch.upstream origin/løsning/β', '# branch.ab +12 -3')),
      Buffer.from(record('2 R. N... 100644 100644 100644 a a R100 new.txt', '# branch.head fake')),
      Buffer.from('? file-'),
      Buffer.from([0xff, 0xfe, 0]),
      Buffer.from('1 .M N... 100644 100644 100644 a a last.txt'),
    ]);
    const expected = parsePorcelainV2(output);
    expect(expected).toMatchObject({
      branch: 'løsning/β', upstream: 'origin/løsning/β', ahead: 12, behind: 3,
      staged: 1, unstaged: 1, untracked: 1, dirty: true,
    });
    for (let split = 0; split <= output.length; split++) {
      expect(parsePorcelainV2([output.subarray(0, split), output.subarray(split)])).toEqual(expected);
    }
    expect(parsePorcelainV2(Array.from(output, (byte) => Buffer.from([byte])))).toEqual(expected);
  });

  it('handles detached HEAD, initial commits, no upstream and clean trees', () => {
    expect(parsePorcelainV2(record('# branch.oid 4f2c1d0e9b8a7f6e5d4c3b2a1f0e9d8c7b6a5f4e', '# branch.head (detached)')))
      .toMatchObject({ branch: '4f2c1d0', detached: true, upstream: null, ahead: 0, behind: 0, dirty: false });
    expect(parsePorcelainV2(record('# branch.oid (initial)', '# branch.head main', '? a.txt')))
      .toMatchObject({ branch: 'main', detached: false, untracked: 1, dirty: true });
    expect(parsePorcelainV2('')).toMatchObject({ branch: 'HEAD', dirty: false });
  });
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=Lookout Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...args], {
    cwd, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1' },
  }).trim();
}

// Count actual process launches without depending on wall-clock performance.
function traceGit(service: GitService) {
  return vi.spyOn(service as unknown as { git(args: string[], signal: AbortSignal, write: (chunk: Buffer) => void): Promise<void> }, 'git');
}

function onlyRepo(service: GitService) {
  const entries = (service as unknown as { repos: Map<string, { gitDir: string; watcher: FSWatcher | null }> }).repos;
  expect(entries.size).toBe(1);
  return [...entries.values()][0];
}

function nextStatus(service: GitService, cwd: string, predicate: (status: GitStatus | null) => boolean, timeout = 5000): Promise<GitStatus | null> {
  return new Promise((resolvePromise, reject) => {
    const timer = setTimeout(() => {
      stop();
      reject(new Error(`No matching git status for ${cwd} within ${timeout} ms`));
    }, timeout);
    const stop = service.watch(cwd, (status) => {
      if (!predicate(status)) return;
      clearTimeout(timer);
      queueMicrotask(stop);
      resolvePromise(status);
    });
  });
}

describe('GitService (live)', () => {
  let service: GitService;
  let temp: string;

  beforeEach(async () => {
    service = new GitService({ debounceMs: 50 });
    temp = await realpath(await mkdtemp(join(tmpdir(), 'lookout-git-')));
  });

  afterEach(async () => {
    service.dispose();
    await rm(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it('reports the status of this repository', async () => {
    const repoRoot = resolve(git(process.cwd(), 'rev-parse', '--show-toplevel'));
    const branch = git(process.cwd(), 'rev-parse', '--abbrev-ref', 'HEAD');
    const status = await nextStatus(service, join(process.cwd(), 'electron'), () => true);
    expect(status).not.toBeNull();
    expect(status!.repoRoot.toLowerCase()).toBe(repoRoot.toLowerCase());
    expect(status!.detached).toBe(branch === 'HEAD');
    if (branch !== 'HEAD') expect(status!.branch).toBe(branch);
    console.log(`live status of ${status!.repoRoot}: ${JSON.stringify(status)}`);
  });

  it('never rewrites the index (GIT_OPTIONAL_LOCKS=0), unlike a plain git status', async () => {
    git(temp, 'init', '-q', '-b', 'main');
    await writeFile(join(temp, 'a.txt'), 'same');
    git(temp, 'add', 'a.txt');
    git(temp, 'commit', '-q', '-m', 'init');
    const indexPath = join(temp, '.git', 'index');
    const touch = async () => {
      // Same content, newer mtime: the index entry's stat data is stale, so git would like to refresh it.
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 50));
      await writeFile(join(temp, 'a.txt'), 'same');
    };

    await touch();
    const before = (await stat(indexPath)).mtimeMs;
    const status = await nextStatus(service, temp, () => true);
    expect(status).toMatchObject({ dirty: false });
    expect((await stat(indexPath)).mtimeMs).toBe(before);

    // Control: a normal `git status` does take the lock and rewrites the index here.
    git(temp, 'status', '--porcelain');
    expect((await stat(indexPath)).mtimeMs).not.toBe(before);
  });

  it('reports null outside a repository', async () => {
    const plain = join(temp, 'plain');
    await mkdir(plain);
    // The temp dir could itself be inside a repo on unusual setups; skip then.
    let inside = true;
    try {
      git(plain, 'rev-parse', '--show-toplevel');
    } catch {
      inside = false;
    }
    if (inside) return;
    await expect(nextStatus(service, plain, () => true)).resolves.toBeNull();
  });

  it('follows index changes via the watcher and working-tree changes via refresh()', async () => {
    git(temp, 'init', '-q', '-b', 'main');
    await mkdir(join(temp, '.git', 'info'), { recursive: true });
    await writeFile(join(temp, '.git', 'info', 'exclude'), '*.log\n');
    await writeFile(join(temp, 'ignored.log'), 'ignored');
    const seen: Array<GitStatus | null> = [];
    const stop = service.watch(temp, (status) => seen.push(status));
    await vi.waitFor(() => expect(seen.at(-1)).toMatchObject({ branch: 'main', dirty: false }), { timeout: 5000, interval: 25 });

    await writeFile(join(temp, 'a.txt'), 'hello');
    service.refresh(temp);
    await vi.waitFor(() => expect(seen.at(-1)).toMatchObject({ untracked: 1, dirty: true }), { timeout: 5000, interval: 25 });

    // `git add` rewrites .git/index: picked up by the watcher, no refresh() needed.
    git(temp, 'add', 'a.txt');
    await vi.waitFor(() => expect(seen.at(-1)).toMatchObject({ staged: 1, untracked: 0 }), { timeout: 5000, interval: 25 });

    // Committing moves HEAD/index; then a branch switch changes HEAD.
    git(temp, 'commit', '-q', '-m', 'init');
    await vi.waitFor(() => expect(seen.at(-1)).toMatchObject({ dirty: false, staged: 0 }), { timeout: 5000, interval: 25 });
    git(temp, 'switch', '-q', '-c', 'feature');
    await vi.waitFor(() => expect(seen.at(-1)).toMatchObject({ branch: 'feature' }), { timeout: 5000, interval: 25 });
    stop();
  });

  it('shares one repo entry between folders, refcounts listeners and supports worktrees', async () => {
    const main = join(temp, 'main');
    await mkdir(join(main, 'sub'), { recursive: true });
    git(main, 'init', '-q', '-b', 'main');
    await writeFile(join(main, 'sub', 'f.txt'), 'x');
    git(main, 'add', '.');
    git(main, 'commit', '-q', '-m', 'init');
    git(main, 'worktree', 'add', '-q', '-b', 'side', join(temp, 'wt'));

    const [rootStatus, subStatus, worktreeStatus] = await Promise.all([
      nextStatus(service, main, () => true),
      nextStatus(service, join(main, 'sub'), () => true),
      nextStatus(service, join(temp, 'wt'), () => true),
    ]);
    expect(rootStatus).toMatchObject({ branch: 'main', dirty: false });
    expect(subStatus!.repoRoot).toBe(rootStatus!.repoRoot);
    expect(worktreeStatus).toMatchObject({ branch: 'side', repoRoot: resolve(join(temp, 'wt')) });

    const commands = traceGit(service);
    const keepWorktree = service.watch(join(temp, 'wt'), () => {});
    await nextStatus(service, join(temp, 'wt'), () => true);
    commands.mockClear();
    await expect(nextStatus(service, join(temp, 'wt', 'sub'), () => true)).resolves.toMatchObject({ branch: 'side' });
    expect(commands).not.toHaveBeenCalled();
    keepWorktree();

    // Two watchers on one repo share state; after both unsubscribe the entry is released.
    const first = vi.fn();
    const second = vi.fn();
    const stopFirst = service.watch(main, first);
    const stopSecond = service.watch(join(main, 'sub'), second);
    await vi.waitFor(() => expect(first).toHaveBeenCalled(), { timeout: 5000, interval: 25 });
    await vi.waitFor(() => expect(second).toHaveBeenCalled(), { timeout: 5000, interval: 25 });
    const repos = (service as unknown as { repos: Map<string, unknown> }).repos;
    expect(repos.size).toBe(1);
    stopFirst();
    expect(repos.size).toBe(1);
    stopSecond();
    expect(repos.size).toBe(0);
  });

  it('shares discovery as well as status across sibling folders and late arrivals', async () => {
    git(temp, 'init', '-q', '-b', 'main');
    const folders = Array.from({ length: 24 }, (_, index) => join(temp, 'src', String(index)));
    await Promise.all(folders.map((cwd) => mkdir(cwd, { recursive: true })));
    // On NTFS, src/head/ also matches a lookup for src/HEAD.
    await mkdir(join(temp, 'src', 'head'));
    await mkdir(join(folders[0], '.git')); // Empty fixture, not a checkout.
    const commands = traceGit(service);
    const stop = service.watch(temp, () => {});
    const results = await Promise.all(folders.map((cwd) => nextStatus(service, cwd, () => true)));
    expect(results.every((status) => status?.branch === 'main')).toBe(true);
    await expect(nextStatus(service, join(temp, 'src'), () => true)).resolves.toMatchObject({ branch: 'main' });
    expect(commands.mock.calls.map(([args]) => args[2])).toEqual(['rev-parse', 'status']);
    stop();
  });

  it('debounces folder discovery and status together across command bursts', async () => {
    const cwd = join(temp, 'src', 'head', 'nested');
    await mkdir(cwd, { recursive: true });
    git(temp, 'init', '-q', '-b', 'main');
    const seen = vi.fn();
    service.watch(cwd, seen);
    await vi.waitFor(() => expect(seen).toHaveBeenCalled(), { timeout: 5000 });
    const commands = traceGit(service);
    const resolveRepo = vi.spyOn(service as unknown as { resolveRepo(folder: unknown): Promise<unknown> }, 'resolveRepo');
    await writeFile(join(cwd, 'new.txt'), 'changed');
    for (let i = 0; i < 15; i++) service.refresh(cwd);
    expect(resolveRepo).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(seen).toHaveBeenLastCalledWith(expect.objectContaining({ dirty: true })), { timeout: 5000 });
    expect(resolveRepo).toHaveBeenCalledTimes(1);
    expect(commands.mock.calls.map(([args]) => args[2])).toEqual(['status']);
  });

  it('does not let a replacement subscription join a skipped discovery during cleanup', async () => {
    git(temp, 'init', '-q', '-b', 'replacement');
    service.dispose();
    service = new GitService({ gitPath: 'git' });
    const core = service as unknown as { launchGit(...args: unknown[]): Promise<void> };
    const launch = core.launchGit.bind(service);
    const next = vi.fn();
    vi.spyOn(core, 'launchGit').mockImplementationOnce((...args) => {
      const queued = launch(...args);
      // Join after the cancelled queue item resolves, before its outer promise settles.
      void queued.then(() => service.watch(temp, next));
      return queued;
    });
    const stop = service.watch(temp, () => {});
    stop();
    await vi.waitFor(() => expect(next).toHaveBeenCalledWith(expect.objectContaining({ branch: 'replacement' })), { timeout: 5000 });
    expect(next).toHaveBeenCalledTimes(1);
  });

  it('skips Git in ordinary folders, coalesces nulls, and discovers a new checkout on refresh', async () => {
    const commands = traceGit(service);
    const seen: Array<GitStatus | null> = [];
    const listener = (status: GitStatus | null) => seen.push(status);
    const stop = service.watch(temp, listener);
    const stopSecond = service.watch(temp, listener);
    await vi.waitFor(() => expect(seen).toEqual([null, null]));
    stopSecond();
    for (let index = 0; index < 50; index++) service.refresh(temp);
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 100));
    expect(commands).not.toHaveBeenCalled();
    expect(seen).toEqual([null, null]);

    git(temp, 'init', '-q', '-b', 'created');
    service.refresh(temp);
    await vi.waitFor(() => expect(seen.at(-1)).toMatchObject({ branch: 'created' }), { timeout: 5000 });
    expect(seen).toHaveLength(3);
    stop();
  });

  it('re-checks a negative probe just once if commands finish during discovery', async () => {
    service.dispose();
    service = new GitService({ gitPath: 'git', debounceMs: 10 });
    let release!: () => void;
    const delayed = new Promise<void>((resolvePromise) => { release = resolvePromise; });
    const commands = traceGit(service).mockReturnValueOnce(delayed);
    const seen: Array<GitStatus | null> = [];
    service.watch(temp, (status) => seen.push(status));
    await vi.waitFor(() => expect(commands).toHaveBeenCalledTimes(1));
    git(temp, 'init', '-q', '-b', 'created');
    for (let index = 0; index < 50; index++) service.refresh(temp);
    release();
    await vi.waitFor(() => expect(seen.at(-1)).toMatchObject({ branch: 'created' }), { timeout: 5000 });
    expect(seen).toHaveLength(2);
    expect(commands.mock.calls.map(([args]) => args[2])).toEqual(['rev-parse', 'rev-parse', 'status']);
  });

  it('follows a nested gitfile appearing and disappearing without moving the parent listeners', async () => {
    git(temp, 'init', '-q', '-b', 'outer');
    const sub = join(temp, 'sub');
    await mkdir(sub);
    const outer = vi.fn();
    const inner = vi.fn();
    service.watch(temp, outer);
    service.watch(sub, inner);
    await vi.waitFor(() => expect(inner).toHaveBeenCalledWith(expect.objectContaining({ branch: 'outer' })), { timeout: 5000 });
    const gitDir = join(temp, '.git', 'modules', 'inner');
    await mkdir(join(temp, '.git', 'modules'), { recursive: true });
    git(sub, 'init', '-q', '-b', 'inner', '--separate-git-dir', gitDir);
    service.refresh(sub);
    await vi.waitFor(() => expect(inner).toHaveBeenLastCalledWith(expect.objectContaining({ branch: 'inner', repoRoot: sub })), { timeout: 5000 });
    expect(outer).toHaveBeenLastCalledWith(expect.objectContaining({ branch: 'outer', repoRoot: temp }));
    await rm(join(sub, '.git'));
    service.refresh(sub);
    await vi.waitFor(() => expect(inner).toHaveBeenLastCalledWith(expect.objectContaining({ branch: 'outer', repoRoot: temp })), { timeout: 5000 });
  });

  it('moves all sibling watches when an equal-length gitfile is retargeted in place', async () => {
    const one = join(temp, 'one');
    const two = join(temp, 'two');
    const sub = join(one, 'sub');
    await Promise.all([mkdir(sub, { recursive: true }), mkdir(two)]);
    git(one, 'init', '-q', '-b', 'alpha', '--separate-git-dir', join(temp, 'meta-a'));
    git(two, 'init', '-q', '-b', 'beta', '--separate-git-dir', join(temp, 'meta-b'));
    const marker = join(one, '.git');
    const stamp = new Date('2026-01-01');
    await utimes(marker, stamp, stamp);
    const first = vi.fn();
    const second = vi.fn();
    service.watch(one, first);
    service.watch(sub, second);
    await vi.waitFor(() => expect(second).toHaveBeenCalledWith(expect.objectContaining({ branch: 'alpha' })), { timeout: 5000 });
    await writeFile(marker, await readFile(join(two, '.git')), { flag: 'r+' });
    await utimes(marker, stamp, stamp);
    service.refresh(sub);
    await vi.waitFor(() => expect(first).toHaveBeenLastCalledWith(expect.objectContaining({ branch: 'beta' })), { timeout: 5000 });
    expect(onlyRepo(service).gitDir).toBe(join(temp, 'meta-b'));
    git(one, 'symbolic-ref', 'HEAD', 'refs/heads/gamma');
    await vi.waitFor(() => expect(second).toHaveBeenLastCalledWith(expect.objectContaining({ branch: 'gamma' })), { timeout: 5000 });
  });

  it('discards a failed status from the old gitfile when a sibling detects a retarget', async () => {
    const repo = join(temp, 'repo');
    const sibling = join(repo, 'src');
    await mkdir(sibling, { recursive: true });
    git(repo, 'init', '-q', '-b', 'first', '--separate-git-dir', join(temp, 'first'));
    const seen = vi.fn();
    service.watch(repo, seen);
    await vi.waitFor(() => expect(seen).toHaveBeenCalledWith(expect.objectContaining({ branch: 'first' })), { timeout: 5000 });

    let fail!: (error: Error) => void;
    const commands = traceGit(service).mockImplementationOnce(() => new Promise<void>((_resolve, reject) => { fail = reject; }));
    service.refresh(repo);
    await vi.waitFor(() => expect(commands).toHaveBeenCalledTimes(1), { timeout: 5000 });
    await rm(join(repo, '.git'));
    git(repo, 'init', '-q', '-b', 'next', '--separate-git-dir', join(temp, 'next'));
    const second = vi.fn();
    service.watch(sibling, second);
    await vi.waitFor(() => expect(onlyRepo(service).gitDir).toBe(join(temp, 'next')), { timeout: 5000 });
    fail(new Error('old git dir no longer exists'));
    await vi.waitFor(() => expect(seen).toHaveBeenLastCalledWith(expect.objectContaining({ branch: 'next' })), { timeout: 5000 });
    expect(seen).toHaveBeenCalledTimes(2);
    expect(second).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledWith(expect.objectContaining({ branch: 'next' }));
  });

  it('reacquires repeatedly failed watchers and receives later branch changes', async () => {
    git(temp, 'init', '-q', '-b', 'initial');
    const seen = vi.fn();
    service.watch(temp, seen);
    await vi.waitFor(() => expect(seen).toHaveBeenCalled(), { timeout: 5000 });
    for (let i = 0; i < 2; i++) {
      const old = onlyRepo(service).watcher!;
      old.emit('error', new Error('lost directory handle'));
      await vi.waitFor(() => {
        expect(onlyRepo(service).watcher).not.toBeNull();
        expect(onlyRepo(service).watcher).not.toBe(old);
      }, { timeout: 5000 });
    }
    git(temp, 'symbolic-ref', 'HEAD', 'refs/heads/recovered');
    await vi.waitFor(() => expect(seen).toHaveBeenLastCalledWith(expect.objectContaining({ branch: 'recovered' })), { timeout: 5000 });
  });

  it('keeps discovery and the watcher through a first status timeout', async () => {
    git(temp, 'init', '-q', '-b', 'timed-out');
    const sub = join(temp, 'sub');
    await mkdir(sub);
    const core = service as unknown as { gitPath: string; timeoutMs: number };
    const commands = traceGit(service);
    const run = commands.getMockImplementation()!;
    // Exercise the real child timeout without relying on Git being slow.
    commands.mockImplementationOnce(run).mockImplementationOnce((_args, signal, write) => {
      const { gitPath, timeoutMs } = core;
      core.gitPath = process.execPath;
      core.timeoutMs = 50;
      try {
        return run.call(service, ['-e', 'setTimeout(() => {}, 5000)'], signal, write);
      } finally {
        Object.assign(core, { gitPath, timeoutMs });
      }
    });
    const seen = vi.fn();
    service.watch(temp, seen);
    await vi.waitFor(() => expect(seen).toHaveBeenCalledWith(null), { timeout: 5000 });
    const watcher = onlyRepo(service).watcher;
    commands.mockClear();
    await expect(nextStatus(service, sub, () => true)).resolves.toBeNull();
    expect(commands).not.toHaveBeenCalled();
    service.refresh(temp);
    await vi.waitFor(() => expect(seen).toHaveBeenLastCalledWith(expect.objectContaining({ branch: 'timed-out' })), { timeout: 5000 });
    expect(onlyRepo(service).watcher).toBe(watcher);
    expect(commands.mock.calls.map(([args]) => args[2])).toEqual(['status']);
  });

  it('lets Git decide the checkout for a path through a junction', async () => {
    const repo = join(temp, 'target');
    const link = join(temp, 'link');
    await mkdir(join(repo, 'src'), { recursive: true });
    git(repo, 'init', '-q', '-b', 'target');
    await symlink(repo, link, 'junction');
    const cwd = join(link, 'src');
    const root = resolve(git(cwd, 'rev-parse', '--show-toplevel'));
    const commands = traceGit(service);
    const seen = vi.fn();
    service.watch(cwd, seen);
    await vi.waitFor(() => expect(seen).toHaveBeenCalledWith(expect.objectContaining({ repoRoot: root, branch: 'target' })), { timeout: 5000 });
    expect(commands.mock.calls[0][0].slice(0, 3)).toEqual(['-C', cwd, 'rev-parse']);
    commands.mockClear();
    await writeFile(join(cwd, 'new.txt'), 'changed');
    service.refresh(cwd);
    await vi.waitFor(() => expect(seen).toHaveBeenLastCalledWith(expect.objectContaining({ dirty: true })), { timeout: 5000 });
    expect(commands.mock.calls.map(([args]) => args[2])).toEqual(['status']);
  });

  it.skipIf(process.platform !== 'win32')('delegates UNC discovery directly to Git', async () => {
    const cwd = '\\\\lookout.invalid\\share\\src';
    // Assert the bypass before calling watch: this test never accesses a network share.
    expect((service as unknown as { canShareProbe(path: string): boolean }).canShareProbe(cwd)).toBe(false);
    const commands = traceGit(service).mockResolvedValue(undefined);
    await expect(nextStatus(service, cwd, () => true)).resolves.toBeNull();
    expect(commands.mock.calls[0][0].slice(0, 3)).toEqual(['-C', cwd, 'rev-parse']);
  });

  it('defers to Git when the environment explicitly redirects the work tree', async () => {
    const repo = join(temp, 'repo');
    const other = join(temp, 'other');
    await Promise.all([mkdir(repo), mkdir(other)]);
    git(repo, 'init', '-q', '-b', 'redirected');
    service.dispose();
    service = new GitService({ env: { ...process.env, GIT_DIR: join(repo, '.git'), GIT_WORK_TREE: repo } });
    await expect(nextStatus(service, other, () => true)).resolves.toMatchObject({ repoRoot: repo, branch: 'redirected' });
  });

  it('yields between launches, caps concurrency, and cancels pending work on disposal', async () => {
    service.dispose();
    service = new GitService({ gitPath: 'git' });
    let release!: () => void;
    const delayed = new Promise<void>((resolvePromise) => { release = resolvePromise; });
    const commands = traceGit(service).mockReturnValue(delayed);
    const listener = vi.fn();
    const turn = () => new Promise<void>((resolvePromise) => setImmediate(resolvePromise));
    const cancel = service.watch(join(temp, 'abandoned'), listener);
    cancel();
    await turn();
    expect(commands).not.toHaveBeenCalled();
    for (let i = 0; i < 64; i++) service.watch(join(temp, String(i)), listener);
    expect(commands).not.toHaveBeenCalled();
    await turn();
    expect(commands).toHaveBeenCalledTimes(1);
    for (let i = 0; i < 64; i++) await turn();
    const started = commands.mock.calls.length;
    expect(started).toBeGreaterThan(1);
    expect(started).toBeLessThanOrEqual(32);
    service.dispose();
    expect(commands.mock.calls.every(([, signal]) => signal.aborted)).toBe(true);
    release();
    for (let i = 0; i < 64; i++) await turn();
    expect(commands).toHaveBeenCalledTimes(started);
    expect(listener).not.toHaveBeenCalled();
  });

  it('reports null when git is missing', async () => {
    const missing = new GitService({ gitPath: join(temp, 'no-such-git.exe') });
    try {
      await expect(nextStatus(missing, process.cwd(), () => true)).resolves.toBeNull();
    } finally {
      missing.dispose();
    }
  });
});
