import { mkdtemp, open, readdir, readFile, rename, rm, stat, writeFile, type FileHandle } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { FileChangedError, readJsonWithBackup, writeFileAtomic } from './atomic-file';
import { parseJsonc } from './profiles/jsonc';

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'lookout-atomic-'));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('writeFileAtomic', () => {
  it('creates the file (and missing folders) without leaving temp files', async () => {
    const path = join(dir, 'nested', 'state.json');
    await writeFileAtomic(path, '{"a":1}');
    expect(await readFile(path, 'utf8')).toBe('{"a":1}');
    expect(await readdir(join(dir, 'nested'))).toEqual(['state.json']);
  });

  it('keeps the previous good file as .bak', async () => {
    const path = join(dir, 'state.json');
    await writeFileAtomic(path, '{"v":1}');
    await writeFileAtomic(path, '{"v":2}');
    expect(await readFile(path, 'utf8')).toBe('{"v":2}');
    expect(await readFile(`${path}.bak`, 'utf8')).toBe('{"v":1}');
    expect((await readdir(dir)).sort()).toEqual(['state.json', 'state.json.bak']);
  });

  it('backs up an editor replacement completed while the new temp file syncs', async () => {
    const path = join(dir, 'settings.json');
    const edit = join(dir, 'editor.tmp');
    await writeFile(path, '{"v":1}');
    await writeFile(edit, '{"v":2}');
    const handle = await open(path, 'r');
    const prototype = Object.getPrototypeOf(handle) as FileHandle;
    await handle.close();
    const sync = prototype.sync;
    const hook = vi.spyOn(prototype, 'sync').mockImplementationOnce(async function (this: FileHandle) {
      await sync.call(this);
      await rename(edit, path);
    });
    try {
      await writeFileAtomic(path, '{"v":3}');
    } finally {
      hook.mockRestore();
    }
    expect(await readFile(path, 'utf8')).toBe('{"v":3}');
    expect(await readFile(path + '.bak', 'utf8')).toBe('{"v":2}');
  });

  it('leaves a same-size editor replacement in place when it arrives during either sync', async () => {
    const path = join(dir, 'settings.json');
    const edit = join(dir, 'editor.tmp');
    const expected = Buffer.from('{"v":1}');
    await writeFile(path, expected);
    await writeFile(path + '.bak', expected);
    await writeFile(edit, '{"v":2}');
    const handle = await open(path, 'r');
    const prototype = Object.getPrototypeOf(handle) as FileHandle;
    await handle.close();
    const sync = prototype.sync;
    let count = 0;
    const hook = vi.spyOn(prototype, 'sync').mockImplementation(async function (this: FileHandle) {
      await sync.call(this);
      if (++count === 2) await rename(edit, path);
    });
    try {
      await expect(writeFileAtomic(path, '{"v":3}', { expected })).rejects.toThrow(FileChangedError);
    } finally {
      hook.mockRestore();
    }
    expect(await readFile(path, 'utf8')).toBe('{"v":2}');
    expect(await readFile(path + '.bak')).toEqual(expected);
    expect((await readdir(dir)).sort()).toEqual(['settings.json', 'settings.json.bak']);
  });

  it('discards an unused staged backup on failed or missing primary writes', async () => {
    const path = join(dir, 'settings.json');
    const expected = Buffer.from('{"v":2}');
    await writeFile(path + '.bak', '{"v":1}');
    await expect(writeFileAtomic(path, null as unknown as string, { expected })).rejects.toThrow();
    expect(await readdir(dir)).toEqual(['settings.json.bak']);
    await writeFileAtomic(path, '{"v":3}', { expected });
    expect(await readFile(path, 'utf8')).toBe('{"v":3}');
    expect(await readFile(path + '.bak', 'utf8')).toBe('{"v":1}');
    expect((await readdir(dir)).sort()).toEqual(['settings.json', 'settings.json.bak']);
  });

  it('retries the primary alone when the staged backup competes for disk space', async () => {
    const path = join(dir, 'settings.json');
    const expected = Buffer.from('{"v":1}');
    await writeFile(path, expected);
    const handle = await open(path, 'r');
    const prototype = Object.getPrototypeOf(handle) as FileHandle;
    await handle.close();
    const write = prototype.writeFile;
    let attempts = 0;
    const hook = vi.spyOn(prototype, 'writeFile').mockImplementation(async function (this: FileHandle, data, options) {
      if (data === '{"v":2}' && !attempts++) throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
      return write.call(this, data, options);
    });
    try {
      await writeFileAtomic(path, '{"v":2}', { expected });
    } finally {
      hook.mockRestore();
    }
    expect(attempts).toBe(2);
    expect(await readFile(path, 'utf8')).toBe('{"v":2}');
    expect(await readFile(path + '.bak')).toEqual(expected);
    expect((await readdir(dir)).sort()).toEqual(['settings.json', 'settings.json.bak']);
  });

  it('abandons an optimistic write on conflict and leaves the queue, primary and backup intact', async () => {
    const path = join(dir, 'settings.json');
    await writeFile(path, '{"v":1}');
    await writeFileAtomic(path, '{"v":2}');
    await expect(writeFileAtomic(path, '{"v":3}', { expected: Buffer.from('{"v":1}') })).rejects.toThrow(FileChangedError);
    await expect(writeFileAtomic(path, '{"v":3}', { expected: null })).rejects.toThrow(FileChangedError);
    expect(await readFile(path, 'utf8')).toBe('{"v":2}');
    expect(await readFile(path + '.bak', 'utf8')).toBe('{"v":1}');
    expect((await readdir(dir)).sort()).toEqual(['settings.json', 'settings.json.bak']);
    await writeFileAtomic(path, '{"v":4}', { expected: Buffer.from('{"v":2}') });
    expect(await readFile(path, 'utf8')).toBe('{"v":4}');
    expect(await readFile(path + '.bak', 'utf8')).toBe('{"v":2}');
  });

  it('never replaces a good backup with a corrupt current file', async () => {
    const path = join(dir, 'state.json');
    await writeFileAtomic(path, '{"v":1}');
    await writeFileAtomic(path, '{"v":2}');
    await writeFile(path, '{"v":', 'utf8'); // truncated by some other writer
    await writeFileAtomic(path, '{"v":3}');
    expect(await readFile(`${path}.bak`, 'utf8')).toBe('{"v":1}');
    expect(await readFile(path, 'utf8')).toBe('{"v":3}');
  });

  it('checks quarantined bytes even when backup rotation is disabled', async () => {
    const path = join(dir, 'settings.json');
    await writeFile(path, '{"repaired":true}');
    await writeFile(path + '.bak', '{"earlier":true}');
    const options = { expected: Buffer.from('broken'), backup: false };
    await expect(writeFileAtomic(path, '{}', options)).rejects.toThrow(FileChangedError);
    expect(await readFile(path, 'utf8')).toBe('{"repaired":true}');
    await writeFile(path, 'broken');
    await writeFileAtomic(path, '{}', options);
    expect(await readFile(path, 'utf8')).toBe('{}');
    expect(await readFile(path + '.bak', 'utf8')).toBe('{"earlier":true}');
    expect((await readdir(dir)).sort()).toEqual(['settings.json', 'settings.json.bak']);
  });

  it('accepts JSONC as a good backup and honours custom checks / backup: false', async () => {
    const path = join(dir, 'settings.json');
    await writeFile(path, '// comment\n{ "a": 1, }', 'utf8');
    await writeFileAtomic(path, '{"a":2}');
    expect(await readFile(`${path}.bak`, 'utf8')).toBe('// comment\n{ "a": 1, }');

    const buffer = join(dir, 'pane.vt');
    await writeFileAtomic(buffer, 'one', { backup: false });
    await writeFileAtomic(buffer, 'two', { backup: false });
    expect((await readdir(dir)).includes('pane.vt.bak')).toBe(false);

    const custom = join(dir, 'custom.txt');
    await writeFileAtomic(custom, 'bad');
    await writeFileAtomic(custom, 'next', { isGood: (current) => current !== 'bad' });
    expect((await readdir(dir)).includes('custom.txt.bak')).toBe(false);
  });

  it('cleans up the temp file when the target cannot be replaced', async () => {
    const path = join(dir, 'target');
    await writeFile(join(dir, 'blocker'), 'x');
    // Renaming a file over a non-empty directory fails on every platform.
    await writeFileAtomic(join(path, 'inner'), 'x');
    await expect(writeFileAtomic(path, 'data')).rejects.toThrow();
    expect((await readdir(dir)).filter((name) => name.includes('.tmp-'))).toEqual([]);
  });

  it('handles concurrent writes to the same file in FIFO order', async () => {
    const path = join(dir, 'state.json');
    await Promise.all(Array.from({ length: 15 }, (_, index) => writeFileAtomic(path, JSON.stringify({ index }))));
    expect(JSON.parse(await readFile(path, 'utf8'))).toEqual({ index: 14 });
    expect(JSON.parse(await readFile(`${path}.bak`, 'utf8'))).toEqual({ index: 13 });
    expect((await readdir(dir)).filter((name) => name.includes('.tmp-'))).toEqual([]);
  });

  it('keeps primary and .bak on independent inodes and resists same-size corruption', async () => {
    const path = join(dir, 'state.json');
    await writeFileAtomic(path, '{"v":1}');
    await writeFileAtomic(path, '{"v":2}');

    const primaryStat = await stat(path, { bigint: true });
    const backupStat = await stat(`${path}.bak`, { bigint: true });
    expect(primaryStat.ino).not.toBe(backupStat.ino);
    expect(primaryStat.nlink).toBe(1n);
    expect(backupStat.nlink).toBe(1n);

    // Same 7-byte in-place corruption must never overwrite the good backup.
    await writeFile(path, '{"v":!!', 'utf8');
    await writeFileAtomic(path, '{"v":3}');
    expect(await readFile(path, 'utf8')).toBe('{"v":3}');
    expect(await readFile(`${path}.bak`, 'utf8')).toBe('{"v":1}');
  });

  it('honors stateful isGood predicates, BOM/blank checks, and leaves .bak untouched on write failure', async () => {
    const path = join(dir, 'custom.json');
    let allow = true;
    const isGood = () => allow;
    await writeFileAtomic(path, '{"v":1}', { isGood });
    await writeFileAtomic(path, '{"v":2}', { isGood });
    expect(await readFile(`${path}.bak`, 'utf8')).toBe('{"v":1}');

    allow = false;
    await writeFileAtomic(path, '{"v":3}', { isGood });
    expect(await readFile(`${path}.bak`, 'utf8')).toBe('{"v":1}');

    // Blank BOM-only file must not replace a good backup.
    await writeFile(path, '\uFEFF   \r\n', 'utf8');
    await writeFileAtomic(path, '{"v":4}');
    expect(await readFile(`${path}.bak`, 'utf8')).toBe('{"v":1}');

    // A failing write before rename must leave primary, backup, and temp files clean.
    await expect(writeFileAtomic(path, null as unknown as string)).rejects.toThrow();
    expect(await readFile(path, 'utf8')).toBe('{"v":4}');
    expect(await readFile(`${path}.bak`, 'utf8')).toBe('{"v":1}');
    expect((await readdir(dir)).filter((name) => name.includes('.tmp-'))).toEqual([]);
  });
});

describe('readJsonWithBackup', () => {
  const now = () => new Date('2026-11-03T21:40:37.123Z');

  it('reads the primary file', async () => {
    const path = join(dir, 'state.json');
    await writeFile(path, '\uFEFF{"ok":true}');
    expect(await readJsonWithBackup(path)).toMatchObject({ value: { ok: true }, source: 'primary' });
  });

  it('reports none when neither file exists', async () => {
    expect(await readJsonWithBackup(join(dir, 'missing.json'))).toEqual({ value: undefined, source: 'none', error: undefined, corruptPath: undefined });
  });

  it('falls back to .bak when the primary is missing', async () => {
    const path = join(dir, 'state.json');
    await writeFile(`${path}.bak`, '{"from":"bak"}');
    const result = await readJsonWithBackup(path);
    expect(result).toMatchObject({ value: { from: 'bak' }, source: 'backup' });
    expect(result.error).toBeUndefined();
  });

  it('moves a corrupt primary aside and uses the backup (the v1 data-loss bug)', async () => {
    const path = join(dir, 'state.json');
    await writeFileAtomic(path, '{"v":1}');
    await writeFileAtomic(path, '{"v":2}');
    await writeFile(path, '{"v":2, "trunc');
    const result = await readJsonWithBackup(path, { now });
    expect(result.source).toBe('backup');
    expect(result.value).toEqual({ v: 1 });
    expect(result.corruptPath).toBe(`${path}.corrupt-2026-11-03T21-40-37-123Z`);
    expect(result.error).toContain('could not be parsed');
    expect(await readFile(result.corruptPath!, 'utf8')).toBe('{"v":2, "trunc');
    expect((await readdir(dir)).includes('state.json')).toBe(false);
  });

  it('treats an empty file as corrupt', async () => {
    const path = join(dir, 'state.json');
    await writeFile(path, '');
    const result = await readJsonWithBackup(path, { now });
    expect(result.source).toBe('none');
    expect(result.error).toContain('empty');
    expect(result.corruptPath).toBeDefined();
  });

  it('reports an unusable backup', async () => {
    const path = join(dir, 'state.json');
    await writeFile(path, 'nope');
    await writeFile(`${path}.bak`, 'also nope');
    const result = await readJsonWithBackup(path, { now });
    expect(result.source).toBe('none');
    expect(result.error).toContain('backup');
  });

  it('supports a custom parser (JSONC)', async () => {
    const path = join(dir, 'settings.json');
    await writeFile(path, '{ // hi\n "a": [1,], }');
    expect((await readJsonWithBackup(path, { parse: parseJsonc })).value).toEqual({ a: [1] });
  });

  it('falls back to .bak without quarantining primary when quarantineCorrupt is false', async () => {
    const path = join(dir, 'state.json');
    await writeFileAtomic(path, '{"v":1}');
    await writeFileAtomic(path, '{"v":2}');
    await writeFile(path, '{"v":', 'utf8');

    const result = await readJsonWithBackup(path, { now, quarantineCorrupt: false });
    expect(result.source).toBe('backup');
    expect(result.value).toEqual({ v: 1 });
    expect(result.corruptPath).toBeUndefined();
    expect(result.error).toContain('could not be parsed');
    expect(await readFile(path, 'utf8')).toBe('{"v":');
    expect((await readdir(dir)).some((file) => file.includes('.corrupt-'))).toBe(false);
  });
});
