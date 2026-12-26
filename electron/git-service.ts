// Live git status for pane folders. One fs watcher and at most one running
// `git status` per repository, shared by every pane in it. Status runs with
// GIT_OPTIONAL_LOCKS=0 so Lookout never takes index.lock and can never make the
// user's own git commands fail with "index.lock exists".

import { spawn } from 'node:child_process';
import { watch, type BigIntStats, type FSWatcher } from 'node:fs';
import { lstat, realpath } from 'node:fs/promises';
import { availableParallelism } from 'node:os';
import { dirname, join, resolve } from 'node:path';

export interface GitStatus {
  repoRoot: string;
  /** Branch name; the short commit id when detached. */
  branch: string;
  detached: boolean;
  /** e.g. `origin/main`; null without an upstream. */
  upstream: string | null;
  ahead: number;
  behind: number;
  dirty: boolean;
  staged: number;
  unstaged: number;
  untracked: number;
  conflicted: number;
}

export type GitStatusListener = (status: GitStatus | null) => void;

export interface GitServiceOptions {
  gitPath?: string;
  /** Debounce between a change event and `git status`. Default 250 ms. */
  debounceMs?: number;
  /** Kill `git status` after this long. Default 5 s. */
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
}

/** Files in the git dir whose change can alter status (HEAD, index, fetch/merge results, refs). */
const RELEVANT_GIT_FILES = new Set([
  'head', 'index', 'fetch_head', 'orig_head', 'merge_head', 'cherry_pick_head', 'revert_head',
  'rebase_head', 'auto_merge', 'packed-refs', 'refs', 'rebase-merge', 'rebase-apply',
]);
// Allow I/O-bound discovery to overlap, but bound large workspace restores.
const MAX_GIT_PROCESSES = Math.min(32, Math.max(4, availableParallelism()));
const MAX_FIELD_BYTES = 1024 * 1024;
const UNCHANGED = '.'.charCodeAt(0);

// Consume porcelain v2 -z as it arrives. Only decode the branch headers and
// retain at most one split field, even for checkouts with millions of changes.
function porcelainReader() {
  const result: Omit<GitStatus, 'repoRoot'> = {
    branch: '', detached: false, upstream: null, ahead: 0, behind: 0,
    dirty: false, staged: 0, unstaged: 0, untracked: 0, conflicted: 0,
  };
  let oid = '';
  let head = '';
  let partial: Buffer | undefined;
  let skipSource = false;

  function field(bytes: Buffer, start: number, end: number): void {
    if (skipSource) {
      skipSource = false;
      return;
    }
    const kind = String.fromCharCode(bytes[start]);
    if (kind === '#') {
      const header = bytes.toString('utf8', start, end);
      if (header.startsWith('# branch.oid ')) oid = header.slice('# branch.oid '.length);
      else if (header.startsWith('# branch.head ')) head = header.slice('# branch.head '.length);
      else if (header.startsWith('# branch.upstream ')) result.upstream = header.slice('# branch.upstream '.length) || null;
      else if (header.startsWith('# branch.ab ')) {
        const match = /^# branch\.ab \+(\d+) -(\d+)$/.exec(header);
        if (match) {
          result.ahead = Number(match[1]);
          result.behind = Number(match[2]);
        }
      }
    } else if (kind === '1' || kind === '2') {
      if (start + 2 < end && bytes[start + 2] !== UNCHANGED) result.staged += 1;
      if (start + 3 < end && bytes[start + 3] !== UNCHANGED) result.unstaged += 1;
      // With -z a rename/copy record is followed by a second, opaque path.
      skipSource = kind === '2';
    } else if (kind === 'u') {
      result.conflicted += 1;
    } else if (kind === '?') {
      result.untracked += 1;
    }
  }

  function write(bytes: Buffer): void {
    for (let start = 0; start < bytes.length;) {
      const end = bytes.indexOf(0, start);
      if (!partial && end >= 0) {
        field(bytes, start, end);
      } else {
        const part = bytes.subarray(start, end < 0 ? bytes.length : end);
        if ((partial?.length ?? 0) + part.length > MAX_FIELD_BYTES) throw new Error('Invalid git status record');
        partial = partial ? Buffer.concat([partial, part]) : part;
        if (end < 0) return;
        field(partial, 0, partial.length);
        partial = undefined;
      }
      start = end + 1;
    }
  }

  function finish() {
    if (partial) field(partial, 0, partial.length);
    if (head === '(detached)') {
      result.detached = true;
      result.branch = /^[0-9a-f]{7,}$/i.test(oid) ? oid.slice(0, 7) : 'HEAD';
    } else {
      result.branch = head || 'HEAD';
    }
    result.dirty = result.staged + result.unstaged + result.untracked + result.conflicted > 0;
    return result;
  }
  return { write, finish };
}

/** Parses `git status --porcelain=v2 --branch -z` output. */
export function parsePorcelainV2(output: string | Buffer | Buffer[]): Omit<GitStatus, 'repoRoot'> {
  const reader = porcelainReader();
  if (Array.isArray(output)) {
    for (const chunk of output) reader.write(chunk);
  } else {
    reader.write(typeof output === 'string' ? Buffer.from(output) : output);
  }
  return reader.finish();
}

function sameStatus(left: GitStatus | null, right: GitStatus | null): boolean {
  if (left === null || right === null) return left === right;
  return (Object.keys(left) as Array<keyof GitStatus>).every((key) => left[key] === right[key]);
}

interface RepoInfo {
  key: string;
  root: string;
  gitDir: string;
  marker: string;
}

interface RepoEntry extends RepoInfo {
  folders: Set<Folder>;
  recheck: Set<Folder>;
  watcher: FSWatcher | null;
  watcherRetry: NodeJS.Timeout | null;
  retryDelayMs: number;
  timer: NodeJS.Timeout | null;
  running: boolean;
  pending: boolean;
  status: GitStatus | null | undefined;
  controller: AbortController;
}

interface Folder {
  cwd: string;
  marker?: string;
  listeners: Set<GitStatusListener>;
  repo: RepoEntry | null;
  status: GitStatus | null | undefined;
  resolving: boolean;
  pending: boolean;
  timer: NodeJS.Timeout | null;
}

class GitTimeout extends Error {}

async function metadata(file: string): Promise<BigIntStats | undefined> {
  try {
    return await lstat(file, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

interface ProbeLocation {
  path: string;
  rootKey: string;
  marker: string;
}

function fromCwd(cwd: string): ProbeLocation {
  return { path: cwd, rootKey: cwd.toLowerCase(), marker: cwd.toLowerCase() };
}

// Git validates the actual checkout. The marker only determines whether we can
// share an existing discovery, including across a junction or a linked worktree.
async function probeLocation(cwd: string): Promise<ProbeLocation | null> {
  const canonical = await realpath(cwd);
  if (canonical.startsWith('\\\\')) return fromCwd(cwd);
  const aliased = canonical.toLowerCase() !== cwd.toLowerCase();
  let device: bigint | undefined;
  for (let dir = canonical; ; dir = dirname(dir)) {
    const [stat, marker, head] = await Promise.all([lstat(dir, { bigint: true }), metadata(join(dir, '.git')), metadata(join(dir, 'HEAD'))]);
    if (!stat.isDirectory() || (device !== undefined && device !== stat.dev)) return fromCwd(cwd);
    if (head?.isFile() && (await metadata(join(dir, 'objects')))?.isDirectory()) return fromCwd(cwd);
    if (marker && (!marker.isDirectory() || await metadata(join(dir, '.git', 'HEAD')))) {
      const rootKey = dir.toLowerCase();
      // Directory mtimes change on every index update. A gitfile, on the
      // other hand, can be rewritten in place to point at another git dir.
      const id = `${rootKey}|${marker.dev}:${marker.ino}:${marker.birthtimeNs}`;
      const stamp = marker.isDirectory() ? id : `${id}:${marker.size}:${marker.mtimeNs}:${marker.ctimeNs}`;
      return { path: aliased ? cwd : dir, rootKey, marker: stamp };
    }
    if (dir === dirname(dir)) return null;
    device = stat.dev;
  }
}

export class GitService {
  private readonly gitPath: string;
  private readonly debounceMs: number;
  private readonly timeoutMs: number;
  private readonly env: NodeJS.ProcessEnv;
  private readonly repos = new Map<string, RepoEntry>();
  private readonly folders = new Map<string, Folder>();
  private readonly probes = new Map<string, { marker: string; folders: Folder[]; result: Promise<RepoInfo | null> }>();
  private readonly useGitDiscovery: boolean;
  private readonly shutdown = new AbortController();
  private readonly statusQueue: Array<() => void> = [];
  private readonly probeQueue: Array<() => void> = [];
  private activeProcesses = 0;
  private launchScheduled = false;
  private preferStatus = true;
  private gitMissingUntil = 0;

  constructor(options: GitServiceOptions = {}) {
    this.gitPath = options.gitPath ?? 'git';
    this.debounceMs = options.debounceMs ?? 250;
    this.timeoutMs = options.timeoutMs ?? 5_000;
    this.env = { ...(options.env ?? process.env), GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' };
    this.useGitDiscovery = !!options.gitPath || Object.keys(this.env).some((key) =>
      /^GIT_(DIR|WORK_TREE|COMMON_DIR|CEILING_DIRECTORIES|DISCOVERY_ACROSS_FILESYSTEM)$/i.test(key));
  }

  /**
   * Calls `listener` with the status of the repository containing `cwd` now and on
   * every change; with null when `cwd` is not in a repository (or git is missing).
   */
  watch(cwd: string, listener: GitStatusListener): () => void {
    if (this.shutdown.signal.aborted) {
      queueMicrotask(() => listener(null));
      return () => undefined;
    }
    const path = resolve(cwd);
    const key = path.toLowerCase();
    const folder: Folder = this.folders.get(key) ?? {
      cwd: path, listeners: new Set(), repo: null, status: undefined, resolving: false, pending: false, timer: null,
    };
    // Register each subscription independently, even when callers reuse a listener.
    const notify = (status: GitStatus | null) => {
      try {
        listener(status);
      } catch {
        // A failing window must not prevent delivery to the others.
      }
    };
    folder.listeners.add(notify);
    if (folder.listeners.size === 1) {
      this.folders.set(key, folder);
      void this.attach(folder);
    }
    const status = folder.status;
    if (status !== undefined) {
      queueMicrotask(() => {
        if (folder.listeners.has(notify) && folder.status === status) notify(status);
      });
      if (status === null && !folder.repo) this.refresh(path);
    }
    return () => {
      if (!folder.listeners.delete(notify) || folder.listeners.size) return;
      if (folder.timer) clearTimeout(folder.timer);
      this.folders.delete(key);
      this.detach(folder);
    };
  }

  /** Re-checks `cwd` soon (e.g. after a command finished; working-tree edits are not watched). */
  refresh(cwd: string): void {
    if (this.shutdown.signal.aborted) return;
    const folder = this.folders.get(resolve(cwd).toLowerCase());
    if (!folder) return;
    if (folder.resolving) {
      // A command may have run git init after discovery started.
      folder.pending = true;
    } else if (folder.repo) {
      // Debounce the directory walks with status, including across siblings.
      if (this.canShareProbe(folder.cwd) || !folder.repo.watcher) folder.repo.recheck.add(folder);
      this.schedule(folder.repo);
    } else if (folder.timer) {
      folder.timer.refresh();
    } else {
      folder.timer = setTimeout(() => {
        folder.timer = null;
        void this.attach(folder);
      }, this.debounceMs);
    }
  }

  dispose(): void {
    this.shutdown.abort();
    for (const repo of this.repos.values()) this.closeRepo(repo);
    this.repos.clear();
    for (const folder of this.folders.values()) {
      if (folder.timer) clearTimeout(folder.timer);
      folder.listeners.clear();
    }
    this.folders.clear();
    this.probes.clear();
  }

  // ---- Internals --------------------------------------------------------------

  private publish(folder: Folder, status: GitStatus | null): void {
    if (folder.status === status) return;
    folder.status = status;
    for (const listener of [...folder.listeners]) {
      if (folder.listeners.has(listener)) listener(status);
    }
  }

  private async attach(folder: Folder): Promise<void> {
    folder.resolving = true;
    const info = await this.resolveRepo(folder);
    folder.resolving = false;
    if (!folder.listeners.size || this.shutdown.signal.aborted) return;
    if (folder.repo && folder.repo.key !== info?.key) this.detach(folder);
    if (info) this.connect(folder, info);
    else this.publish(folder, null);
    if (folder.pending && folder.listeners.size) {
      folder.pending = false;
      this.refresh(folder.cwd);
    }
  }

  private connect(folder: Folder, info: RepoInfo): void {
    const joining = !folder.repo;
    const rechecking = joining && folder.status !== undefined;
    let repo = this.repos.get(info.key);
    if (!repo) {
      repo = {
        ...info, folders: new Set(), recheck: new Set(), watcher: null, watcherRetry: null, retryDelayMs: 0,
        timer: null, running: false, pending: false, status: undefined, controller: new AbortController(),
      };
      this.repos.set(info.key, repo);
    } else if (repo.gitDir !== info.gitDir || (info.marker && repo.marker !== info.marker)) {
      // A new .git at the same root affects every pane in this checkout.
      this.closeWatcher(repo);
      repo.gitDir = info.gitDir;
      repo.marker = info.marker;
      repo.status = undefined;
    }
    if (!repo.watcher && !repo.watcherRetry) this.startWatcher(repo);
    folder.repo = repo;
    repo.folders.add(folder);
    if (joining && repo.status !== undefined) this.publish(folder, repo.status);
    // A timeout can leave us with a known checkout but no status. Let the
    // next change retry it instead of launching another command per sibling.
    if (repo.status === undefined && !repo.running && !repo.timer) void this.run(repo);
    else if (rechecking) this.schedule(repo);
  }

  private detach(folder: Folder): void {
    const repo = folder.repo;
    if (!repo) return;
    folder.repo = null;
    repo.folders.delete(folder);
    repo.recheck.delete(folder);
    if (!repo.folders.size) {
      this.closeRepo(repo);
      this.repos.delete(repo.key);
    }
  }

  private closeRepo(repo: RepoEntry): void {
    repo.controller.abort();
    this.closeWatcher(repo);
    if (repo.timer) clearTimeout(repo.timer);
    repo.timer = null;
    repo.folders.clear();
    repo.recheck.clear();
  }

  private canShareProbe(cwd: string): boolean {
    return !this.useGitDiscovery && !cwd.startsWith('\\\\');
  }

  private async resolveRepo(folder: Folder): Promise<RepoInfo | null> {
    if (Date.now() < this.gitMissingUntil) return null;
    const { cwd } = folder;
    const location = this.canShareProbe(cwd) ? await probeLocation(cwd).catch(() => fromCwd(cwd)) : fromCwd(cwd);
    if (!location || !folder.listeners.size || this.shutdown.signal.aborted) return null;
    const unchanged = folder.marker === location.marker;
    folder.marker = location.marker;
    const active = this.repos.get(location.rootKey);
    if (active?.watcher && active.marker === location.marker) return active;
    // In ambiguous folders Git can find a different root than the local hint.
    if (unchanged && folder.repo?.watcher && folder.repo.key !== location.rootKey) return folder.repo;
    const key = location.path.toLowerCase();
    const cached = this.probes.get(key);
    if (cached) {
      if (cached.marker !== location.marker) {
        await cached.result;
        return this.resolveRepo(folder);
      }
      cached.folders.push(folder);
      return cached.result;
    }

    const folders = [folder];
    const result = this.probe(location, folders)
      .catch(() => null)
      .finally(() => this.releaseProbe(key, folders));
    this.probes.set(key, { marker: location.marker, folders, result });
    return result;
  }

  private releaseProbe(key: string, folders: Folder[]): void {
    if (this.probes.get(key)?.folders === folders) this.probes.delete(key);
  }

  private async probe(location: ProbeLocation, folders: Folder[]): Promise<RepoInfo | null> {
    const chunks: Buffer[] = [];
    let size = 0;
    await this.launchGit(['-C', location.path, 'rev-parse', '--show-toplevel', '--absolute-git-dir'], (chunk) => {
      size += chunk.length;
      if (size > MAX_FIELD_BYTES) throw new Error('Invalid git paths');
      chunks.push(chunk);
    }, folders);
    const [root, gitDir] = Buffer.concat(chunks).toString('utf8').split(/\r?\n/);
    if (!root || !gitDir) return null;
    const key = resolve(root).toLowerCase();
    return { key, root: resolve(root), gitDir: resolve(gitDir), marker: key === location.rootKey ? location.marker : '' };
  }

  private closeWatcher(repo: RepoEntry): void {
    repo.watcher?.close();
    repo.watcher = null;
    if (repo.watcherRetry) clearTimeout(repo.watcherRetry);
    repo.watcherRetry = null;
    repo.retryDelayMs = 0;
  }

  private startWatcher(repo: RepoEntry): void {
    const retry = () => {
      // Rediscover once immediately (a move can expose a parent checkout).
      // Back off if the filesystem keeps rejecting watch requests.
      repo.watcherRetry = setTimeout(() => {
        repo.watcherRetry = null;
        for (const folder of repo.folders) this.refresh(folder.cwd);
      }, repo.retryDelayMs).unref();
      repo.retryDelayMs = Math.min(60_000, repo.retryDelayMs * 2 || 1_000);
    };
    try {
      // Non-recursive on the git dir: HEAD, index, FETCH_HEAD, ORIG_HEAD... For a
      // worktree --absolute-git-dir is .git/worktrees/<name>, which has its own HEAD and index.
      const watcher = watch(repo.gitDir, { persistent: false }, (_event, filename) => {
        if (watcher !== repo.watcher) return;
        repo.retryDelayMs = 0;
        const name = filename?.toString().toLowerCase();
        if (name && !RELEVANT_GIT_FILES.has(name)) return;
        this.schedule(repo);
      });
      repo.watcher = watcher;
      watcher.on('error', () => {
        if (watcher !== repo.watcher) return;
        watcher.close();
        repo.watcher = null;
        retry();
      });
    } catch {
      retry();
    }
  }

  private schedule(repo: RepoEntry): void {
    if (repo.controller.signal.aborted) return;
    if (repo.running) {
      repo.pending = true;
      return;
    }
    if (repo.timer) {
      repo.timer.refresh();
      return;
    }
    repo.timer = setTimeout(() => {
      repo.timer = null;
      void this.run(repo);
    }, this.debounceMs);
  }

  private async run(repo: RepoEntry): Promise<void> {
    repo.running = true;
    repo.pending = false;
    let status: GitStatus | null | undefined;
    let marker: string | undefined;
    try {
      if (repo.recheck.size) {
        const folders = [...repo.recheck];
        repo.recheck.clear();
        await Promise.all(folders.map((folder) => this.attach(folder)));
        if (repo.controller.signal.aborted) return;
      }
      marker = repo.marker;
      const reader = porcelainReader();
      await this.launchGit(['-C', repo.root, 'status', '--porcelain=v2', '--branch', '-z', '--untracked-files=normal'], reader.write, repo);
      status = { repoRoot: repo.root, ...reader.finish() };
    } catch (error) {
      // A timeout keeps the last known status; anything else (repo gone, git missing) means "no status".
      status = error instanceof GitTimeout && repo.status !== undefined ? undefined : null;
    }
    repo.running = false;
    if (repo.controller.signal.aborted) return;

    if (marker !== undefined && marker !== repo.marker) {
      // A sibling discovered a different gitfile while this command was running.
      repo.pending = true;
    } else if (status !== undefined && (repo.status === undefined || !sameStatus(status, repo.status))) {
      repo.status = status;
      for (const folder of repo.folders) this.publish(folder, status);
    }
    if (repo.pending || repo.recheck.size) this.schedule(repo);
  }

  // Creating a Windows process blocks Electron's main thread for several ms.
  // Start at most one discovery and one status per event-loop turn. Alternate
  // priority when only one slot is available so neither queue can starve.
  private scheduleLaunch(): void {
    if (this.launchScheduled || this.activeProcesses >= MAX_GIT_PROCESSES || (!this.statusQueue.length && !this.probeQueue.length)) return;
    this.launchScheduled = true;
    setImmediate(() => {
      this.launchScheduled = false;
      const queues = this.preferStatus ? [this.statusQueue, this.probeQueue] : [this.probeQueue, this.statusQueue];
      for (const queue of queues) {
        if (this.activeProcesses >= MAX_GIT_PROCESSES) break;
        const launch = queue.shift();
        if (!launch) continue;
        this.preferStatus = queue !== this.statusQueue;
        this.activeProcesses++;
        launch();
      }
      this.scheduleLaunch();
    });
  }

  private async launchGit(args: string[], write: (chunk: Buffer) => void, owner: RepoEntry | Folder[]): Promise<void> {
    const repo = Array.isArray(owner) ? undefined : owner;
    await new Promise<void>((launch) => {
      (repo ? this.statusQueue : this.probeQueue).push(launch);
      this.scheduleLaunch();
    });
    try {
      // Retire the cancelled discovery before yielding. A new watch must not
      // join a skipped command, and later cleanup must leave its replacement alone.
      if (Array.isArray(owner) && !owner.some((folder) => folder.listeners.size)) {
        this.releaseProbe(args[1].toLowerCase(), owner); // All probes use git -C <location>.
        return;
      }
      const signal = (repo?.controller ?? this.shutdown).signal;
      signal.throwIfAborted();
      if (repo) repo.pending = false; // The command will already see changes made while queued.
      await this.git(args, signal, write);
    } finally {
      this.activeProcesses--;
      this.scheduleLaunch();
    }
  }

  private git(args: string[], signal: AbortSignal, write: (chunk: Buffer) => void): Promise<void> {
    if (Date.now() < this.gitMissingUntil) return Promise.reject(new Error('git is not installed'));
    return new Promise((finish, reject) => {
      const child = spawn(this.gitPath, args, {
        env: this.env, windowsHide: true, timeout: this.timeoutMs, signal, stdio: ['ignore', 'pipe', 'ignore'],
      });
      child.once('error', (error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') this.gitMissingUntil = Date.now() + 60_000;
        reject(error);
      });
      child.stdout.once('error', (error) => {
        child.kill();
        reject(error);
      });
      child.stdout.on('data', (chunk: Buffer) => {
        try {
          write(chunk);
        } catch (error) {
          child.stdout.destroy(error as Error);
        }
      });
      child.once('close', (code) => {
        if (child.killed) reject(new GitTimeout());
        else if (code === 0) finish();
        else reject(new Error('git command failed'));
      });
    });
  }
}
