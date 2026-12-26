// settings.json: user-editable (comments allowed), validated on every load,
// written atomically, and watched for external edits. Settings objects are
// treated immutably: every change produces a new object.

import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { watch, type FSWatcher } from 'node:fs';
import { mkdir, readFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import type { LookoutSettings } from '../src/shared/settings';
import { createDefaultSettings, sanitizeSettings, sanitizeSettingsPatch } from '../src/shared/settings-defaults';
import type { SettingsDelta, SettingsReply } from '../src/shared/settings-update';
import { corruptFileSuffix, FileChangedError, jsonObjectFile, readJsonWithBackup, writeFileAtomic } from './atomic-file';
import { parseJsonc } from './profiles/jsonc';

export const SETTINGS_FILE_NAME = 'settings.json';

export interface SettingsChange {
  settings: LookoutSettings;
  /** Same object as settings when only a warning was cleared. */
  previous: LookoutSettings;
  delta?: SettingsDelta;
  source: 'update' | 'external';
  /** Corrections sanitizeSettings made (invalid values replaced or clamped). */
  warnings: string[];
}

export interface SettingsError {
  /** `parse`: settings.json is not valid JSON(C); `validation`: some values were invalid; `io`: read/write/watch failure. */
  kind: 'parse' | 'validation' | 'io';
  message: string;
  details?: string[];
}

export interface SettingsStoreOptions {
  userDataDir: string;
  /** Runs when there is no settings.json (nor a usable backup); its result is sanitized over the defaults. */
  firstRun: () => Promise<Partial<LookoutSettings> | null>;
  /** Watch settings.json for external edits. Default true. */
  watch?: boolean;
  /** Debounce for external edits. Default 150 ms. */
  debounceMs?: number;
}

function serialize(settings: LookoutSettings): Buffer {
  return Buffer.from(`${JSON.stringify(settings, null, 2)}\n`);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const settingsFile = jsonObjectFile(parseJsonc);

// Normal and administrator instances have independent queues but share this file.
// Windows grants only one first pipe instance for a given name and releases it
// on process exit. The pipe is just a lock. No settings travel through it.
async function withSettingsLock<T>(path: string, operation: () => Promise<T>): Promise<T> {
  if (process.platform !== 'win32') return operation();
  const key = createHash('sha256').update(resolve(path).toLowerCase()).digest('hex');
  const name = `\\\\.\\pipe\\lookout-settings-${key}`;
  const deadline = Date.now() + 5_000;
  for (let wait = 5; ; wait = Math.min(wait * 2, 100)) {
    const lock = createServer((client) => client.destroy());
    try {
      lock.listen({ path: name, exclusive: true });
      await once(lock, 'listening');
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if ((code !== 'EADDRINUSE' && code !== 'EACCES') || Date.now() >= deadline) throw error;
      await delay(wait);
      continue;
    }
    try {
      return await operation();
    } finally {
      lock.close();
    }
  }
}

export class SettingsStore {
  readonly path: string;
  private readonly dir: string;
  private readonly debounceMs: number;
  private settings: LookoutSettings;
  private version = 0;
  // Canonical text may differ from the user's commented file on disk.
  private canonical: Buffer | undefined;
  private readonly loadWarnings: string[];
  private hasWarnings: boolean;
  private readonly changeListeners = new Set<(change: SettingsChange) => void>();
  private readonly errorListeners = new Set<(error: SettingsError) => void>();
  /** Shares the canonical buffer after a save. A hand-edited file can contain comments or a BOM. */
  private diskBytes: Buffer | null = null;
  /** settings.json currently holds an external edit that does not parse. */
  private diskBroken = false;
  private watcher: FSWatcher | null = null;
  private reloadTimer: NodeJS.Timeout | null = null;
  /** Serializes writes and external reloads so a reload never reads a half-applied update. */
  private queue?: Promise<void>;
  private stopping = false;
  private readonly lifetime = new AbortController();

  private get disposed(): boolean {
    return this.lifetime.signal.aborted;
  }

  private constructor(dir: string, settings: LookoutSettings, loadWarnings: string[], debounceMs: number) {
    this.dir = dir;
    this.path = join(dir, SETTINGS_FILE_NAME);
    this.settings = settings;
    this.loadWarnings = loadWarnings;
    this.hasWarnings = loadWarnings.length > 0;
    this.debounceMs = debounceMs;
  }

  static async open(options: SettingsStoreOptions): Promise<SettingsStore> {
    const dir = options.userDataDir;
    await mkdir(dir, { recursive: true });
    const path = join(dir, SETTINGS_FILE_NAME);
    const warnings: string[] = [];
    // Recovery may move a corrupt primary aside. Don't hold the lock over
    // potentially slow first-run shell detection, though.
    const read = await withSettingsLock(path, () => readJsonWithBackup(path, settingsFile));

    let settings: LookoutSettings;
    let bytesToWrite: Buffer | null = null;
    let diskText: string | undefined;
    if (read.source === 'none') {
      if (read.error) {
        warnings.push(`${read.error} Settings were rebuilt from detection and imports.`);
      }
      let initial: Partial<LookoutSettings> | null = null;
      try {
        initial = await options.firstRun();
      } catch (error) {
        warnings.push(`First-run import failed (${errorMessage(error)}); defaults were used.`);
      }
      const sanitized = sanitizeSettings(initial ?? {}, createDefaultSettings());
      settings = sanitized.settings;
      warnings.push(...sanitized.warnings);
      bytesToWrite = serialize(settings);
    } else {
      const sanitized = sanitizeSettings(read.value);
      settings = sanitized.settings;
      warnings.push(...sanitized.warnings);
      if (read.source === 'backup') {
        warnings.push(`${read.error ?? `${path} was missing.`} Settings were restored from ${path}.bak.`);
        bytesToWrite = serialize(settings);
      } else {
        diskText = read.text;
      }
    }

    const store = new SettingsStore(dir, settings, warnings, options.debounceMs ?? 150);
    if (bytesToWrite !== null) {
      store.canonical = bytesToWrite;
      try {
        await withSettingsLock(path, () => writeFileAtomic(path, bytesToWrite, { expected: null }));
        store.diskBytes = bytesToWrite;
      } catch (error) {
        if (error instanceof FileChangedError) {
          // Another instance or an editor created the file during detection.
          await store.reloadFromDisk();
        } else {
          warnings.push(`Could not write ${path} (${errorMessage(error)}).`);
        }
      }
    } else if (diskText !== undefined) {
      store.diskBytes = Buffer.from(diskText);
    }

    if (options.watch !== false) store.startWatching();
    return store;
  }

  /** Current settings. Never mutate the returned object; use update(). */
  get(): LookoutSettings {
    return this.settings;
  }

  get revision(): number {
    return this.version;
  }

  /** Corrections and recoveries from open() (there were no listeners yet). */
  getLoadWarnings(): string[] {
    return [...this.loadWarnings];
  }

  /**
   * Applies `mutator` to a copy, sanitizes it, writes settings.json atomically and emits a
   * change. Updates are serialized. Rejects (leaving settings unchanged) if the mutator
   * throws or the file cannot be written.
   */
  update(mutator: (draft: LookoutSettings) => void): Promise<LookoutSettings> {
    return this.enqueue(async () => {
      // Imports and detection can start before a save in the other instance.
      await this.reloadFromDisk();
      const draft = structuredClone(this.settings);
      mutator(draft);
      const { settings, warnings } = sanitizeSettings(draft);
      await this.persist(settings, warnings);
      return this.settings;
    });
  }

  /** Full IPC snapshots already arrive as independent objects. Validate once inside the write queue. */
  replace(input: unknown): Promise<ReturnType<typeof sanitizeSettings>> {
    return this.enqueue(async () => {
      await this.reloadFromDisk();
      const { settings, warnings } = sanitizeSettings(input, this.settings);
      await this.persist(settings, warnings);
      return { settings: this.settings, warnings };
    });
  }

  /** Check the revision inside the same queue as imports, disk reloads and other windows. */
  patch(input: unknown, revision: number): Promise<SettingsReply> {
    return this.enqueue<SettingsReply>(async () => {
      // An editor might already have repaired the file before the watcher fired.
      if (this.diskBroken) await this.reloadFromDisk();
      if (revision !== this.version) return { stale: true, revision: this.version };
      const { settings, warnings, delta } = sanitizeSettingsPatch(input, this.settings);
      try {
        await this.persist(settings, warnings, delta);
      } catch (error) {
        if (!(error instanceof FileChangedError)) throw error;
        await this.reloadFromDisk();
        return { stale: true, revision: this.version };
      }
      const addedId = delta.profileEdit?.op === 'insert' ? delta.profileEdit.profile.id : undefined;
      return { stale: false, revision: this.version, warnings, changed: revision !== this.version, addedId };
    });
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    if (this.stopping) return Promise.reject(new Error(this.disposed ? 'SettingsStore is disposed.' : 'SettingsStore is closing.'));
    const run = () => withSettingsLock(this.path, () => {
      if (this.disposed) throw new Error('SettingsStore is disposed.');
      return operation();
    });
    const result = (this.queue ?? Promise.resolve()).then(run);
    const clear = () => { if (this.queue === settled) this.queue = undefined; };
    const settled = result.then(clear, clear);
    this.queue = settled;
    return result;
  }

  private async persist(settings: LookoutSettings, warnings: string[], delta?: SettingsDelta): Promise<void> {
    if (settings === this.settings && !this.diskBroken) return;
    const bytes = serialize(settings);
    this.canonical ??= serialize(this.settings);
    if (bytes.equals(this.canonical) && !this.diskBroken) return;

    // Reuse validation only for the exact bytes we previously read or wrote.
    // Editors may replace the file before the watcher gets its turn.
    const expected = this.diskBytes;
    try {
      if (this.diskBroken && expected) await this.preserveBrokenFile(expected);
      await writeFileAtomic(this.path, bytes, { expected, backup: !this.diskBroken, signal: this.lifetime.signal });
    } catch (error) {
      if (error instanceof FileChangedError) throw error;
      this.emitError({ kind: 'io', message: `Could not save ${this.path}: ${errorMessage(error)}` });
      throw error;
    }
    this.diskBytes = bytes;
    this.diskBroken = false;
    this.apply(settings, 'update', warnings, bytes, delta);
  }

  onChange(listener: (change: SettingsChange) => void): () => void {
    this.changeListeners.add(listener);
    return () => this.changeListeners.delete(listener);
  }

  onError(listener: (error: SettingsError) => void): () => void {
    this.errorListeners.add(listener);
    return () => this.errorListeners.delete(listener);
  }

  /** A peer can commit just before the last window closes, even before the
   * watcher reports a change. Order this read after any accepted local edits. */
  reconcile(): void {
    if (this.stopping) return;
    if (this.reloadTimer) clearTimeout(this.reloadTimer);
    this.reloadTimer = null;
    void this.enqueue(() => this.reloadFromDisk(false)).catch((error: unknown) => {
      if (!this.disposed) this.emitError({ kind: 'io', message: `Could not refresh ${this.path}: ${errorMessage(error)}` });
    });
  }

  /** Freeze admission while allowing already queued edits to reach disk. */
  beginShutdown(): void {
    this.stopping = true;
    this.watcher?.close();
    this.watcher = null;
    if (this.reloadTimer) clearTimeout(this.reloadTimer);
    this.reloadTimer = null;
  }

  dispose(): void {
    this.beginShutdown();
    this.lifetime.abort(new Error('SettingsStore is disposed.'));
    this.changeListeners.clear();
    this.errorListeners.clear();
  }

  /** Whether a write or reload is in progress. */
  get pending(): boolean {
    return this.queue !== undefined;
  }

  /** Resolves once pending writes and reloads have finished (for shutdown and tests). */
  async idle(): Promise<void> {
    await this.queue;
  }

  // ---- Internals --------------------------------------------------------------

  private startWatching(): void {
    try {
      // Watch the directory: atomic saves (ours and most editors') replace the file,
      // which would orphan a watcher on the file itself.
      this.watcher = watch(this.dir, { persistent: false }, (_event, filename) => {
        if (filename && filename.toString().toLowerCase() !== SETTINGS_FILE_NAME) return;
        this.scheduleReload();
      });
      this.watcher.on('error', (error) => {
        this.emitError({ kind: 'io', message: `Stopped watching ${this.path} for external edits: ${errorMessage(error)}` });
        this.watcher?.close();
        this.watcher = null;
      });
    } catch (error) {
      this.emitError({ kind: 'io', message: `Cannot watch ${this.path} for external edits: ${errorMessage(error)}` });
    }
  }

  private scheduleReload(): void {
    if (this.stopping) return;
    if (this.reloadTimer) clearTimeout(this.reloadTimer);
    this.reloadTimer = setTimeout(() => {
      this.reloadTimer = null;
      void this.enqueue(() => this.reloadFromDisk());
    }, this.debounceMs);
  }

  private async reloadFromDisk(backup = true): Promise<void> {
    if (this.disposed) return;
    let bytes: Buffer;
    try {
      bytes = await readFile(this.path);
    } catch (error) {
      // Deleted or mid-replace: keep the current settings; the next event re-checks.
      if ((error as { code?: string }).code !== 'ENOENT') {
        this.emitError({ kind: 'io', message: `Could not read ${this.path}: ${errorMessage(error)}` });
      }
      return;
    }

    if (this.disposed || this.diskBytes?.equals(bytes)) return;
    this.diskBytes = bytes;

    let parsed: unknown;
    try {
      parsed = settingsFile.parse(bytes.toString('utf8'));
    } catch (error) {
      this.diskBroken = true;
      this.emitError({
        kind: 'parse',
        message: `settings.json has an error (${errorMessage(error)}). Lookout keeps using the last valid settings until it is fixed.`,
      });
      return;
    }

    this.diskBroken = false;
    const { settings, warnings } = sanitizeSettings(parsed);
    if (warnings.length) {
      this.emitError({ kind: 'validation', message: 'Some values in settings.json are invalid; defaults are used for them.', details: warnings });
    }
    // A close-time policy check must not block on rotating a peer's backup.
    if (backup) await writeFileAtomic(`${this.path}.bak`, bytes, { backup: false }).catch(() => undefined);
    if (!this.disposed) this.apply(settings, 'external', warnings);
  }

  /** Keep the bytes that failed to parse. The user may already have repaired the live file. */
  private async preserveBrokenFile(bytes: Buffer): Promise<void> {
    const target = `${this.path}${corruptFileSuffix(new Date())}`;
    await writeFileAtomic(target, bytes, { backup: false });
    this.emitError({ kind: 'parse', message: `settings.json did not parse; your edited copy was saved as ${target}.` });
  }

  private apply(settings: LookoutSettings, source: SettingsChange['source'], warnings: string[], bytes = serialize(settings), delta?: SettingsDelta): void {
    this.canonical ??= serialize(this.settings);
    const previous = this.settings;
    if (bytes.equals(this.canonical)) {
      // A repaired file can sanitize to the same values. Clear the warning
      // in every window without invalidating edits based on this revision.
      if (!this.hasWarnings || warnings.length) return;
      settings = previous;
      delta = undefined;
    } else {
      this.canonical = bytes;
      this.settings = settings;
      this.version++;
    }
    this.hasWarnings = warnings.length > 0;
    for (const listener of [...this.changeListeners]) {
      try {
        listener({ settings, previous, source, warnings, delta });
      } catch {
        // Listener failures must not break the store.
      }
    }
  }

  private emitError(error: SettingsError): void {
    this.hasWarnings = true;
    for (const listener of [...this.errorListeners]) {
      try {
        listener(error);
      } catch {
        // Ignore.
      }
    }
  }
}
