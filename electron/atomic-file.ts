// Crash-safe file persistence. v1 wrote lookout-state.json in place, so a crash
// or a full disk mid-write could leave a truncated file that the next start
// silently replaced with defaults. Here every write goes to a temp file that is
// fsynced and renamed over the target, the previous good file is kept as
// `.bak`, and an unreadable file is moved aside instead of being overwritten.

import { randomBytes } from 'node:crypto';
import { mkdir, open, readFile, rename, stat, unlink, type FileHandle } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { parseJsonc } from './profiles/jsonc';

/** Windows: antivirus, indexers and editors briefly hold files open without FILE_SHARE_DELETE. */
const RETRYABLE_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const RETRY_DELAYS_MS = [15, 30, 60, 120, 250, 400, 600];
const IS_WIN = process.platform === 'win32';

/** Per-path FIFO queue: preserves write order and avoids self-inflicted Windows rename contention. */
const pathQueues = new Map<string, Promise<void>>();

export interface WriteFileAtomicOptions {
  /** Copy the current file to `<path>.bak` before replacing it. Default true. */
  backup?: boolean;
  /**
   * Decides whether the current file is worth keeping as `.bak` (so a corrupt file
   * never replaces a good backup). Default: non-empty, and for `.json` files it must
   * parse (comments allowed).
   */
  isGood?: (current: string) => boolean;
  /**
   * When writing a revisioned edit, only replace the exact bytes already checked
   * by the caller. Use null if no file was found, or backup:false for known bad bytes.
   * A missing primary can be recreated.
   */
  expected?: Uint8Array | null;
  /** Refuse to publish a staged write after its caller has shut down. */
  signal?: AbortSignal;
}

export class FileChangedError extends Error {}

function errorCode(error: unknown): string | undefined {
  return error && typeof error === 'object' && 'code' in error ? String((error as { code: unknown }).code) : undefined;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function withRetry<T>(operation: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    signal?.throwIfAborted();
    try {
      return await operation();
    } catch (error) {
      if (attempt >= RETRY_DELAYS_MS.length || !RETRYABLE_CODES.has(errorCode(error) ?? '')) throw error;
      await delay(RETRY_DELAYS_MS[attempt], undefined, { signal });
    }
  }
}

const pathKey = (filePath: string) => (IS_WIN ? resolve(filePath).toLowerCase() : resolve(filePath));
const stripBom = (text: string) => (text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);

/** Use the same root check when loading a store and when rotating its backup. */
export function jsonObjectFile(decode: (text: string) => unknown = JSON.parse) {
  const parse = (text: string) => {
    const value = decode(stripBom(text));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('the file must contain a JSON object');
    return value;
  };
  return {
    parse,
    isGood(text: string) {
      try {
        parse(text);
        return true;
      } catch {
        return false;
      }
    },
  };
}

function enqueueForPath<T>(key: string, run: () => Promise<T>): Promise<T> {
  const previous = pathQueues.get(key) ?? Promise.resolve();
  const current = previous.then(run, run);
  const tail = current.then(() => undefined, () => undefined);
  pathQueues.set(key, tail);
  void tail.finally(() => { if (pathQueues.get(key) === tail) pathQueues.delete(key); });
  return current;
}

function defaultIsGood(path: string): (current: string) => boolean {
  if (!/\.json$/i.test(path)) return (current) => current.length > 0;
  return (current) => {
    if (/^\s*$/.test(current)) return false;
    try {
      parseJsonc(current);
      return true;
    } catch {
      return false;
    }
  };
}

/** Writes `data` to a fresh temp file next to `targetPath`, fsyncs it, and returns its path. */
async function writeTempFile(targetPath: string, data: string | Uint8Array): Promise<string> {
  const tmp = `${targetPath}.tmp-${randomBytes(6).toString('hex')}`;
  try {
    let handle: FileHandle;
    try {
      handle = await open(tmp, 'w');
    } catch (error) {
      if (errorCode(error) !== 'ENOENT') throw error;
      await mkdir(dirname(targetPath), { recursive: true });
      handle = await open(tmp, 'w');
    }
    try {
      await handle.writeFile(data);
      await handle.sync();
    } finally {
      await handle.close();
    }
    return tmp;
  } catch (error) {
    await unlink(tmp).catch(() => undefined);
    throw error;
  }
}

/** Read the previous bytes and check they are still safe to back up. */
async function readBackup(path: string, options: WriteFileAtomicOptions): Promise<Buffer | null> {
  let current: Buffer;
  try {
    current = await withRetry(() => readFile(path), options.signal);
  } catch (error) {
    if (options.expected !== undefined && errorCode(error) !== 'ENOENT') throw error;
    return null;
  }
  if (options.expected !== undefined && (!options.expected || !current.equals(options.expected))) {
    throw new FileChangedError('The file changed during the save.');
  }
  if (options.backup === false) return null;
  try {
    if (options.expected === undefined && !(options.isGood ?? defaultIsGood(path))(current.toString('utf8'))) return null;
    return current;
  } catch {
    return null; // Best effort: missing, unreadable or failed backup must not block the save.
  }
}

/** Detect replacements and in-place edits during backup sync and Windows rename retries. */
async function fileStamp(path: string): Promise<string | null> {
  try {
    const info = await stat(path, { bigint: true });
    return `${info.ino}/${info.size}/${info.mtimeNs}/${info.ctimeNs}`;
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return null;
    throw error;
  }
}

export async function writeFileAtomic(path: string, data: string | Uint8Array, options: WriteFileAtomicOptions = {}): Promise<void> {
  await enqueueForPath(pathKey(path), async () => {
    options.signal?.throwIfAborted();
    // Settings already has the previously validated bytes. Flush them in
    // parallel but only publish the backup after checking the live file.
    let staged = options.expected && options.backup !== false
      ? writeTempFile(`${path}.bak`, options.expected).catch(() => null) : undefined;
    let tmp: string | undefined;
    try {
      const primary = await writeTempFile(path, data).catch(async (error: unknown) => {
        // A speculative backup must not take the last space needed by the save.
        if (!staged || !['ENOSPC', 'EDQUOT'].includes(errorCode(error) ?? '')) throw error;
        const backup = await staged;
        staged = undefined;
        if (backup) await unlink(backup).catch(() => undefined);
        return writeTempFile(path, data);
      });
      tmp = primary;
      options.signal?.throwIfAborted();
      const stamp = options.expected === undefined ? undefined : await withRetry(() => fileStamp(path), options.signal);
      const current = options.backup === false && options.expected === undefined ? null : await readBackup(path, options);
      if (current) {
        const backup = await (staged ?? writeTempFile(`${path}.bak`, current).catch(() => null));
        staged = undefined;
        if (backup) {
          await withRetry(() => rename(backup, `${path}.bak`), options.signal).catch(() => unlink(backup).catch(() => undefined));
        }
      }
      await withRetry(async () => {
        if (stamp !== undefined && await fileStamp(path) !== stamp) throw new FileChangedError('The file changed during the save.');
        // Windows sharing violations can delay a retry past the commit deadline.
        options.signal?.throwIfAborted();
        await rename(primary, path);
      }, options.signal);
    } catch (error) {
      if (tmp) await unlink(tmp).catch(() => undefined);
      throw error;
    } finally {
      if (staged) {
        const unused = await staged;
        if (unused) await unlink(unused).catch(() => undefined);
      }
    }
  });
}

export type JsonReadSource = 'primary' | 'backup' | 'none';

export interface JsonReadResult {
  value: unknown;
  source: JsonReadSource;
  /** Why the primary file was not used (missing files are not an error). */
  error?: string;
  /** Raw text of the file that `value` came from. */
  text?: string;
  /** Where a corrupt primary file was moved. */
  corruptPath?: string;
}

export interface ReadJsonOptions {
  /** Defaults to `JSON.parse` (a UTF-8 BOM is stripped first). */
  parse?: (text: string) => unknown;
  now?: () => Date;
  /** Move a corrupt primary file aside to `<path>.corrupt-<timestamp>`. Default true. */
  quarantineCorrupt?: boolean;
}

type ReadOutcome =
  | { kind: 'ok'; value: unknown; text: string }
  | { kind: 'missing' }
  | { kind: 'corrupt'; message: string }
  | { kind: 'unreadable'; message: string };

async function tryRead(path: string, parse: (text: string) => unknown): Promise<ReadOutcome> {
  let text: string;
  try {
    text = await withRetry(() => readFile(path, 'utf8'));
  } catch (error) {
    return errorCode(error) === 'ENOENT' ? { kind: 'missing' } : { kind: 'unreadable', message: errorMessage(error) };
  }

  if (/^\s*$/.test(text)) return { kind: 'corrupt', message: 'the file is empty' };
  try {
    return { kind: 'ok', value: parse(text), text };
  } catch (error) {
    return { kind: 'corrupt', message: errorMessage(error) };
  }
}

export function corruptFileSuffix(date: Date): string {
  return `.corrupt-${date.toISOString().replace(/[:.]/g, '-')}`;
}

/**
 * Reads a JSON file, falling back to `<path>.bak` when the primary file is missing,
 * unreadable or corrupt. A corrupt primary is renamed to `<path>.corrupt-<timestamp>`
 * so the next save cannot silently destroy it (unless `quarantineCorrupt` is false).
 */
export async function readJsonWithBackup(path: string, options: ReadJsonOptions = {}): Promise<JsonReadResult> {
  const parse = options.parse ?? ((text: string) => JSON.parse(stripBom(text)) as unknown);
  const primary = await tryRead(path, parse);
  if (primary.kind === 'ok') return { value: primary.value, source: 'primary', text: primary.text };

  let error: string | undefined;
  let corruptPath: string | undefined;
  if (primary.kind === 'corrupt') {
    if (options.quarantineCorrupt === false) {
      error = `${path} could not be parsed (${primary.message}).`;
    } else {
      corruptPath = `${path}${corruptFileSuffix((options.now ?? (() => new Date()))())}`;
      try {
        await withRetry(() => rename(path, corruptPath!));
        error = `${path} could not be parsed (${primary.message}); it was moved to ${corruptPath}.`;
      } catch (renameError) {
        error = `${path} could not be parsed (${primary.message}) and could not be moved aside (${errorMessage(renameError)}).`;
        corruptPath = undefined;
      }
    }
  } else if (primary.kind === 'unreadable') {
    error = `${path} could not be read (${primary.message}).`;
  }

  const backup = await tryRead(`${path}.bak`, parse);
  if (backup.kind === 'ok') return { value: backup.value, source: 'backup', text: backup.text, error, corruptPath };
  if (backup.kind === 'corrupt' || backup.kind === 'unreadable') {
    error = [error, `The backup ${path}.bak is unusable too (${backup.message}).`].filter(Boolean).join(' ');
  }
  return { value: undefined, source: 'none', error, corruptPath };
}
