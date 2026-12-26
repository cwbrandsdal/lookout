import { mkdtemp, open as openFile, readdir, readFile, rm, writeFile, type FileHandle } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { LookoutSettings } from '../src/shared/settings';
import { createDefaultSettings } from '../src/shared/settings-defaults';
import { applySettingsDelta } from '../src/shared/settings-update';
import { SettingsStore, type SettingsChange, type SettingsError } from './settings-store';

let dir: string;
const stores: SettingsStore[] = [];

async function open(firstRun: () => Promise<Partial<LookoutSettings> | null> = async () => null, watch = true): Promise<SettingsStore> {
  const store = await SettingsStore.open({ userDataDir: dir, firstRun, watch, debounceMs: 60 });
  stores.push(store);
  return store;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'lookout-settings-'));
});

afterEach(async () => {
  for (const store of stores.splice(0)) store.dispose();
  await rm(dir, { recursive: true, force: true });
});

describe('revisioned Settings edits', () => {
  it.each([true, false])('reconciles committed peer policy before shutdown (watch=%s)', async (watch) => {
    const store = await open(undefined, watch);
    const peer = await open(undefined, false);
    const next = !store.get().window.restoreSession;
    await peer.patch({ window: { restoreSession: next, restoreBuffers: next } }, peer.revision);
    const backup = await readFile(store.path + '.bak');
    store.reconcile();
    store.beginShutdown();
    await store.idle();
    expect(store.get().window).toMatchObject({ restoreSession: next, restoreBuffers: next });
    expect(await readFile(store.path + '.bak')).toEqual(backup);
  });

  it('orders a close-time policy read after local edits and keeps a tray store writable', async () => {
    const store = await open(undefined, false);
    const edit = store.patch({ window: { restoreBuffers: false } }, store.revision);
    store.reconcile();
    await store.idle();
    expect(await edit).toMatchObject({ stale: false });
    expect(store.get().window.restoreBuffers).toBe(false);
    await expect(store.patch({ window: { restoreBuffers: true } }, store.revision)).resolves.toMatchObject({ stale: false });
  });

  it('does not commit a staged edit after the shutdown wait expires', async () => {
    const store = await open(undefined, false);
    const before = await readFile(store.path);
    const handle = await openFile(store.path, 'r');
    const prototype = Object.getPrototypeOf(handle) as FileHandle;
    await handle.close();
    const sync = prototype.sync;
    const hook = vi.spyOn(prototype, 'sync').mockImplementation(async function (this: FileHandle) {
      await sync.call(this);
      store.dispose();
    });
    try {
      await expect(store.patch({ window: { restoreBuffers: !store.get().window.restoreBuffers } }, store.revision)).rejects.toThrow('disposed');
    } finally {
      hook.mockRestore();
    }
    expect(await readFile(store.path)).toEqual(before);
    expect((await readdir(dir)).filter((name) => name.includes('.tmp-'))).toEqual([]);
  });

  it('finishes admitted writes and excludes later changes during shutdown', async () => {
    const store = await open();
    expect(store.pending).toBe(false);
    const edit = store.patch({ window: { restoreBuffers: false, restoreSession: true } }, store.revision);
    expect(store.pending).toBe(true);
    store.beginShutdown();
    await expect(store.patch({ window: { restoreBuffers: true } }, store.revision)).rejects.toThrow('closing');
    await store.idle();
    expect(store.pending).toBe(false);
    expect(await edit).toMatchObject({ stale: false, changed: true });
    expect(store.get().window).toMatchObject({ restoreBuffers: false, restoreSession: true });
    expect(JSON.parse(await readFile(store.path, 'utf8'))).toEqual(store.get());
  });

  it('rebases simultaneous edits from independent stores sharing one file', async () => {
    const a = await open(undefined, false);
    const b = await open(undefined, false);
    const save = async (store: SettingsStore, edit: unknown) => {
      const result = await store.patch(edit, store.revision);
      if (!result.stale) return result;
      return store.patch(edit, result.revision);
    };
    const results = await Promise.all([save(a, { gitStatus: false }), save(b, { font: { size: 21 } })]);
    expect(results.every((result) => !result.stale && result.changed)).toBe(true);
    expect(JSON.parse(await readFile(a.path, 'utf8'))).toMatchObject({ gitStatus: false, font: { size: 21 } });
    const other = a.get().gitStatus ? a : b;
    await other.update((draft) => { draft.terminal.scrollback = 6200; });
    expect(other.get()).toMatchObject({ gitStatus: false, font: { size: 21 }, terminal: { scrollback: 6200 } });
  });

  it.runIf(process.platform === 'win32')('serializes independent read-modify-write queues as well as patches', async () => {
    const a = await open(undefined, false);
    const b = await open(undefined, false);
    await Promise.all([
      a.update((draft) => { draft.font.size += 1; }),
      b.update((draft) => { draft.font.size += 2; }),
    ]);
    expect(JSON.parse(await readFile(a.path, 'utf8')).font.size).toBe(16);
    expect(JSON.parse(await readFile(a.path + '.bak', 'utf8')).font.size).toBeOneOf([14, 15]);
  });

  it('rechecks a broken file before preserving it and leaves a repair in place', async () => {
    const store = await open(undefined, false);
    await writeFile(store.path, 'still editing');
    expect(await store.patch({ gitStatus: false }, 0)).toEqual({ stale: true, revision: 0 });
    const repaired = '// repaired\n{"font":{"size":21}}';
    await writeFile(store.path, repaired);
    expect(await store.patch({ gitStatus: false }, 0)).toEqual({ stale: true, revision: 1 });
    expect(await readFile(store.path, 'utf8')).toBe(repaired);
    expect(store.get().font.size).toBe(21);
    expect((await readdir(dir)).some((name) => name.includes('corrupt'))).toBe(false);
  });

  it('checks the revision inside the queue and returns the assigned profile id', async () => {
    const store = await open(undefined, false);
    const changes: SettingsChange[] = [];
    store.onChange((change) => changes.push(change));
    const first = store.patch({ font: { size: 16 } }, 0);
    const second = store.patch({ terminal: { bell: { sound: true } } }, 0);
    expect(await first).toMatchObject({ stale: false, changed: true, revision: 1 });
    expect(await second).toEqual({ stale: true, revision: 1 });
    expect(store.get().terminal.bell.sound).toBe(false);
    await store.patch({ terminal: { bell: { sound: true } } }, 1);
    const add = await store.patch({ profileEdit: { op: 'insert', index: 0, profile: store.get().profiles[0] } }, 2);
    expect(add).toMatchObject({ addedId: 'pwsh-2', revision: 3 });
    expect(store.get().profiles[0].id).toBe('pwsh-2');
    expect(changes).toHaveLength(3);
    expect(Object.keys(changes[0].delta!)).toEqual(['font']);
    for (const change of changes) {
      expect(applySettingsDelta(change.previous, structuredClone(change.delta!))).toEqual(change.settings);
    }
    expect(JSON.parse(await readFile(store.path, 'utf8'))).toEqual(store.get());
    expect(JSON.parse(await readFile(store.path + '.bak', 'utf8'))).toEqual(changes[1].settings);
  });

  it('does not apply stale indexes over reordered profiles or a full import', async () => {
    const store = await open(undefined, false);
    const imported = store.update((draft) => { draft.profiles.reverse(); });
    const remove = store.patch({ profileEdit: { op: 'remove', index: 0 } }, 0);
    await imported;
    expect(await remove).toEqual({ stale: true, revision: 1 });
    expect(store.get().profiles.map((p) => p.id)).toEqual(['cmd', 'windows-powershell', 'pwsh']);
    await store.replace({ gitStatus: false });
    expect(store.revision).toBe(2);
    expect(await store.patch({ gitStatus: true }, 1)).toEqual({ stale: true, revision: 2 });
    expect(store.get().gitStatus).toBe(false);
  });

  it('leaves comments and timestamps alone on a clamped no-op', async () => {
    const original = '// my comment\n{"font":{"size":72}}';
    await writeFile(join(dir, 'settings.json'), original);
    const store = await open(undefined, false);
    const changed = vi.fn();
    store.onChange(changed);
    expect(await store.patch({ font: { size: 99 } }, 0)).toMatchObject({
      stale: false, revision: 0, changed: false, warnings: [expect.stringContaining('font.size')],
    });
    expect(changed).not.toHaveBeenCalled();
    expect(await readFile(store.path, 'utf8')).toBe(original);
    expect(await readdir(dir)).toEqual(['settings.json']);
  });

  it('keeps exact BOM, CRLF and non-ASCII bytes when a hand-edited file becomes the backup', async () => {
    const original = Buffer.from('\uFEFF{\r\n  // 🛠️ blå\r\n  "font": {"face":"名前"},\r\n}\r\n');
    await writeFile(join(dir, 'settings.json'), original);
    const store = await open(undefined, false);
    expect(store.get().font.face).toBe('名前');
    expect(await store.patch({ font: { size: 18 } }, 0)).toMatchObject({ revision: 1, changed: true });
    expect(await readFile(store.path + '.bak')).toEqual(original);
    expect(await readFile(store.path, 'utf8')).toBe(JSON.stringify(store.get(), null, 2) + '\n');
  });

  it('rebases around a file edit before the watcher fires and preserves the last good JSONC', async () => {
    const store = await open(undefined, false);
    const external = '// outside edit\n{"font":{"size":24}}';
    await writeFile(store.path, external);
    const edit = { gitStatus: false };
    expect(await store.patch(edit, 0)).toEqual({ stale: true, revision: 1 });
    expect(await readFile(store.path, 'utf8')).toBe(external);
    expect(await store.patch(edit, 1)).toMatchObject({ changed: true, revision: 2 });
    expect(store.get().font.size).toBe(24);
    expect(store.get().gitStatus).toBe(false);
    expect(await readFile(store.path + '.bak', 'utf8')).toBe(external);
    await writeFile(store.path, '[]');
    expect(await store.patch({ gitStatus: true }, 2)).toEqual({ stale: true, revision: 2 });
    expect(await store.patch({ gitStatus: true }, 2)).toMatchObject({ changed: true, revision: 3 });
    expect(await readFile(store.path + '.bak', 'utf8')).toBe(external);
    const files = await readdir(dir);
    expect(files.some((file) => file.includes('.tmp-'))).toBe(false);
    expect(await readFile(join(dir, files.find((file) => file.includes('corrupt'))!), 'utf8')).toBe('[]');
  });

  it('advances once for a watched edit and does not change revision on parse errors or repairs', async () => {
    const store = await open();
    const errors: SettingsError[] = [];
    store.onError((error) => errors.push(error));
    await writeFile(store.path, '{"font":{"size":15}}');
    await vi.waitFor(() => expect(store.revision).toBe(1));
    await writeFile(store.path, 'incomplete');
    await vi.waitFor(() => expect(errors.some((error) => error.kind === 'parse')).toBe(true));
    expect(await store.patch({ font: { size: 15 } }, 1)).toMatchObject({ changed: false, revision: 1 });
    expect(JSON.parse(await readFile(store.path, 'utf8'))).toEqual(store.get());
    const saved = (await readdir(dir)).find((file) => file.includes('corrupt'));
    expect(await readFile(join(dir, saved!), 'utf8')).toBe('incomplete');
  });

  it.each(['not yet complete', '{"font":{"size":900}}'])('clears a warning on a same-value repair of %s', async (invalid) => {
    const original = '{"font":{"size":72}}';
    await writeFile(join(dir, 'settings.json'), original);
    const store = await open(undefined, false);
    const before = store.get();
    const warnings = vi.fn();
    const changed = vi.fn();
    store.onError(warnings);
    store.onChange(changed);
    await writeFile(store.path, invalid);
    expect(await store.patch({ gitStatus: false }, 0)).toEqual({ stale: true, revision: 0 });
    expect(warnings).toHaveBeenCalledOnce();
    await writeFile(store.path, original);
    await store.update(() => undefined);
    expect(store.get()).toBe(before);
    expect(store.revision).toBe(0);
    expect(changed).toHaveBeenCalledExactlyOnceWith({
      settings: before, previous: before, source: 'external', warnings: [], delta: undefined,
    });
    expect(await readFile(store.path, 'utf8')).toBe(original);
  });
});

describe('SettingsStore.open', () => {
  it('uses settings created by another instance during detection without replacing them', async () => {
    const file = join(dir, 'settings.json');
    const existing = '// existing\n{"font":{"size":25}}';
    const store = await open(async () => {
      await writeFile(file, existing);
      return { gitStatus: false };
    }, false);
    expect(await readFile(file, 'utf8')).toBe(existing);
    expect(store.get()).toMatchObject({ gitStatus: true, font: { size: 25 } });
    expect(store.getLoadWarnings()).toEqual([]);
  });

  it('uses an object backup before running detection when the primary is valid JSON of the wrong shape', async () => {
    const backup = '\uFEFF{ /* keep */ "font": { "size": 21 } }';
    await writeFile(join(dir, 'settings.json.bak'), backup);
    await writeFile(join(dir, 'settings.json'), '[]');
    const detect = vi.fn(async () => null);
    const store = await open(detect, false);
    expect(detect).not.toHaveBeenCalled();
    expect(store.get().font.size).toBe(21);
    expect(await readFile(join(dir, 'settings.json.bak'), 'utf8')).toBe(backup);
    expect(JSON.parse(await readFile(store.path, 'utf8')).font.size).toBe(21);
  });

  it('runs first-run once, sanitizes its result and writes settings.json', async () => {
    const firstRun = vi.fn(async () => ({ defaultProfile: 'cmd', font: { ...createDefaultSettings().font, size: 99 } }));
    const store = await open(firstRun);
    expect(firstRun).toHaveBeenCalledTimes(1);
    expect(store.get().defaultProfile).toBe('cmd');
    expect(store.get().font.size).toBe(72);
    expect(store.getLoadWarnings().some((warning) => warning.includes('font.size'))).toBe(true);
    expect(store.path).toBe(join(dir, 'settings.json'));
    expect(JSON.parse(await readFile(store.path, 'utf8'))).toEqual(store.get());
    store.dispose();

    const again = await open(firstRun);
    expect(firstRun).toHaveBeenCalledTimes(1);
    expect(again.get()).toEqual(store.get());
  });

  it('falls back to defaults when first-run fails', async () => {
    const store = await open(async () => {
      throw new Error('detection exploded');
    });
    expect(store.get()).toEqual(createDefaultSettings());
    expect(store.getLoadWarnings()[0]).toContain('detection exploded');
  });

  it('reads a hand-written file with comments without rewriting it', async () => {
    const text = '// my settings\n{\n  "font": { "face": "MesloLGM Nerd Font", },\n  "gitStatus": false,\n}\n';
    await writeFile(join(dir, 'settings.json'), text);
    const firstRun = vi.fn(async () => null);
    const store = await open(firstRun);
    expect(firstRun).not.toHaveBeenCalled();
    expect(store.get().font.face).toBe('MesloLGM Nerd Font');
    expect(store.get().gitStatus).toBe(false);
    expect(await readFile(store.path, 'utf8')).toBe(text);
  });

  it('recovers from a corrupt settings.json using the backup and keeps the corrupt copy', async () => {
    const store = await open();
    await store.update((draft) => {
      draft.font.size = 15;
    });
    await store.update((draft) => {
      draft.font.size = 16;
    });
    store.dispose();
    await writeFile(store.path, '{ "font": { "size": 17 ');

    const firstRun = vi.fn(async () => null);
    const recovered = await open(firstRun);
    expect(firstRun).not.toHaveBeenCalled();
    expect(recovered.get().font.size).toBe(15);
    expect(recovered.getLoadWarnings().some((warning) => warning.includes('restored'))).toBe(true);
    const files = await readdir(dir);
    expect(files.some((file) => file.startsWith('settings.json.corrupt-'))).toBe(true);
    expect(JSON.parse(await readFile(recovered.path, 'utf8')).font.size).toBe(15);
  });

  it('moves a valid-JSON but non-object settings.json aside instead of overwriting it', async () => {
    await writeFile(join(dir, 'settings.json'), '[1, 2, 3]');
    const store = await open(async () => ({ gitStatus: false }));
    expect(store.get().gitStatus).toBe(false);
    const corrupt = (await readdir(dir)).find((file) => file.startsWith('settings.json.corrupt-'));
    expect(corrupt).toBeDefined();
    expect(await readFile(join(dir, corrupt!), 'utf8')).toBe('[1, 2, 3]');
  });
});

describe('SettingsStore.update', () => {
  it('sanitizes, writes atomically, emits once and ignores its own write in the watcher', async () => {
    const store = await open();
    const changes: SettingsChange[] = [];
    const errors: SettingsError[] = [];
    store.onChange((change) => changes.push(change));
    store.onError((error) => errors.push(error));

    const before = store.get();
    const result = await store.update((draft) => {
      draft.font.size = 14;
      draft.terminal.scrollback = -1;
    });
    expect(result.font.size).toBe(14);
    expect(result.terminal.scrollback).toBe(0);
    expect(store.get()).toBe(result);
    expect(before.font.size).toBe(13);
    expect(JSON.parse(await readFile(store.path, 'utf8')).font.size).toBe(14);

    await sleep(400);
    await store.idle();
    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({ source: 'update', previous: before });
    expect(changes[0].warnings[0]).toContain('scrollback');
    expect(errors).toEqual([]);
  });

  it('serializes concurrent updates', async () => {
    const store = await open(async () => null, false);
    await Promise.all([
      store.update((draft) => { draft.font.size = 20; }),
      store.update((draft) => { draft.quake.enabled = false; }),
      store.update((draft) => { draft.gitStatus = false; }),
    ]);
    expect(store.get()).toMatchObject({ font: { size: 20 }, quake: { enabled: false }, gitStatus: false });
    expect(JSON.parse(await readFile(store.path, 'utf8'))).toEqual(store.get());
  });

  it('rejects and keeps settings when the mutator throws; skips no-op writes', async () => {
    const store = await open(async () => null, false);
    await expect(store.update(() => {
      throw new Error('nope');
    })).rejects.toThrow('nope');
    const unchanged = await store.update(() => undefined);
    expect(unchanged).toBe(store.get());
    expect((await readdir(dir)).includes('settings.json.bak')).toBe(false);
  });
});

describe('SettingsStore.replace', () => {
  it('validates against preceding writes and returns warnings without reapplying a no-op', async () => {
    const store = await open(undefined, false);
    const changes: SettingsChange[] = [];
    store.onChange((event) => changes.push(event));
    const first = store.update((draft) => { draft.gitStatus = false; });
    const second = store.replace({ font: { size: 99 } });
    await first;
    const result = await second;
    expect(result.settings.gitStatus).toBe(false);
    expect(result.settings.font.size).toBe(72);
    expect(result.warnings.some((warning) => warning.includes('font.size'))).toBe(true);
    expect(changes.map(({ settings }) => settings.font.size)).toEqual([13, 72]);
    const same = await store.replace({ font: { size: 99 } });
    expect(same.settings).toBe(result.settings);
    expect(same.warnings).toEqual(result.warnings);
    expect(changes).toHaveLength(2);
    expect(JSON.parse(await readFile(store.path, 'utf8'))).toEqual(result.settings);
    expect(JSON.parse(await readFile(store.path + '.bak', 'utf8')).font.size).toBe(13);
  });

  it('preserves the user’s comments on a semantically unchanged snapshot', async () => {
    const file = join(dir, 'settings.json');
    const source = '// user edit\n{"gitStatus":false,}\n';
    await writeFile(file, source);
    const store = await open(undefined, false);
    const previous = store.get();
    const { settings } = await store.replace(structuredClone(previous));
    expect(settings).toBe(previous);
    expect(await readFile(file, 'utf8')).toBe(source);
  });
});

describe('SettingsStore external edits', () => {
  it('picks up an external edit (comments allowed) and refreshes the backup', async () => {
    const store = await open();
    const changes: SettingsChange[] = [];
    store.onChange((change) => changes.push(change));
    await sleep(100);

    await writeFile(store.path, '{\n  // bigger\n  "font": { "size": 18 },\n}\n');
    await vi.waitFor(() => expect(changes).toHaveLength(1), { timeout: 3000, interval: 25 });
    expect(changes[0].source).toBe('external');
    expect(store.get().font.size).toBe(18);
    // Untouched fields come from the defaults.
    expect(store.get().font.face).toBe('Cascadia Mono');
    await store.idle();
    expect(await readFile(`${store.path}.bak`, 'utf8')).toContain('bigger');
  });

  it('keeps the last good settings and reports a parse error, then recovers', async () => {
    const store = await open();
    await store.update((draft) => { draft.font.size = 15; });
    const changes: SettingsChange[] = [];
    const errors: SettingsError[] = [];
    store.onChange((change) => changes.push(change));
    store.onError((error) => errors.push(error));
    await sleep(100);

    await writeFile(store.path, '{ "font": { "size": 19 ');
    await vi.waitFor(() => expect(errors.some((error) => error.kind === 'parse')).toBe(true), { timeout: 3000, interval: 25 });
    expect(store.get().font.size).toBe(15);
    expect(changes).toHaveLength(0);

    await writeFile(store.path, '{ "font": { "size": 19 }, "terminal": { "cursorStyle": "nope" } }');
    await vi.waitFor(() => expect(store.get().font.size).toBe(19), { timeout: 3000, interval: 25 });
    expect(errors.some((error) => error.kind === 'validation' && error.details?.some((detail) => detail.includes('cursorStyle')))).toBe(true);
  });

  it('moves an unparseable external edit aside before an update overwrites it', async () => {
    const store = await open();
    const errors: SettingsError[] = [];
    store.onError((error) => errors.push(error));
    await sleep(100);
    await writeFile(store.path, '{ "half": ');
    await vi.waitFor(() => expect(errors.some((error) => error.kind === 'parse')).toBe(true), { timeout: 3000, interval: 25 });

    await store.update((draft) => { draft.gitStatus = false; });
    const files = await readdir(dir);
    const corrupt = files.find((file) => file.startsWith('settings.json.corrupt-'));
    expect(corrupt).toBeDefined();
    expect(await readFile(join(dir, corrupt!), 'utf8')).toBe('{ "half": ');
    expect(JSON.parse(await readFile(store.path, 'utf8')).gitStatus).toBe(false);
  });

  it('stops watching after dispose', async () => {
    const store = await open();
    const listener = vi.fn();
    store.onChange(listener);
    store.dispose();
    await writeFile(store.path, '{ "gitStatus": false }');
    await sleep(300);
    expect(listener).not.toHaveBeenCalled();
    await expect(store.update(() => undefined)).rejects.toThrow('disposed');
  });
});
