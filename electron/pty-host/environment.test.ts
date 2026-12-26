import { existsSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import { FreshEnvironment, loadEnvironmentReader, type RegistryValue } from './environment';

const fixture = (value: string): RegistryValue[] => [{ name: 'Path', type: 'REG_SZ', value }];

describe('environment reads on launch', () => {
  it('shares concurrent reads but observes a new path even on a same-tick restart', async () => {
    let revision = 0;
    const readRegistry = vi.fn(async () => ({ system: fixture('system' + ++revision), user: fixture('user') }));
    const query = vi.fn();
    const provider = new FreshEnvironment({ readRegistry, query, now: () => 1000, baseEnvironment: () => ({}) });
    const burst = await Promise.all(Array.from({ length: 16 }, () => provider.get()));
    expect(burst.every((item) => item.Path === 'system1;user')).toBe(true);
    burst[0].Path = 'private';
    expect(burst[1].Path).toBe('system1;user');
    expect(await provider.get()).toEqual({ Path: 'system2;user' });
    expect(readRegistry).toHaveBeenCalledTimes(2);
    expect(query).not.toHaveBeenCalled();
  });

  it('keeps unexpanded registry values, multiline text and logon identity intact', async () => {
    const provider = new FreshEnvironment({
      readRegistry: async () => ({
        system: [...fixture('machine'), { name: 'USERNAME', type: 'REG_SZ', value: 'SYSTEM' }],
        user: [
          { name: 'Path', type: 'REG_EXPAND_SZ', value: '%USERPROFILE%\\bin' },
          { name: 'Custom', type: 'REG_SZ', value: 'å\r\n\n🚀' },
        ],
      }),
      baseEnvironment: () => ({ USERNAME: 'test', UserProfile: 'D:\\test' }),
    });
    expect(await provider.get()).toEqual({
      USERNAME: 'test', UserProfile: 'D:\\test', Path: 'machine;D:\\test\\bin', Custom: 'å\r\n\n🚀',
    });
  });

  it('falls back on empty or failed native reads and retries without a cached failure', async () => {
    const native = vi.fn(async () => ({ system: fixture('recovered'), user: [] as RegistryValue[] }))
      .mockRejectedValueOnce(new Error('unavailable'))
      .mockResolvedValueOnce({ system: [], user: [] });
    const query = vi.fn(async (key: string) => key.startsWith('HKLM') ? '    Path    REG_SZ    fallback' : '');
    const provider = new FreshEnvironment({ readRegistry: native, query, baseEnvironment: () => ({}) });
    expect(await provider.get()).toEqual({ Path: 'fallback' });
    expect(await provider.get()).toEqual({ Path: 'fallback' });
    expect(await provider.get()).toEqual({ Path: 'recovered' });
    expect(query).toHaveBeenCalledTimes(4);
  });

  it('uses an early fallback read once, then refreshes before the next sequential launch', async () => {
    let revision = 0;
    const query = async (key: string) => key.startsWith('HKLM') ? '    Path    REG_SZ    ' + ++revision : '';
    const provider = new FreshEnvironment({ query, now: () => 1000, baseEnvironment: () => ({}) });
    provider.prime();
    await new Promise((resolve) => setImmediate(resolve));
    expect(await provider.get()).toEqual({ Path: '1' });
    expect(await provider.get()).toEqual({ Path: '2' });
  });

  it('supports development checkouts without native builds', () => {
    const warnings: string[] = [];
    expect(loadEnvironmentReader(path.resolve('missing-build'), (level, msg) => {
      if (level === 'warn') warnings.push(msg);
    })).toBeUndefined();
    expect(warnings).toEqual([]);
  });

  it('reuses a single fallback read across staggered 24-tab restore while keeping interactive launches fresh', async () => {
    let revision = 1;
    let now = 1_000;
    let hklmReads = 0;
    const query = vi.fn(async (key: string) => {
      if (key.startsWith('HKLM')) {
        hklmReads += 1;
        return `    Path    REG_SZ    C:\\System\\v${revision}`;
      }
      return `    Path    REG_SZ    C:\\User\\v${revision}`;
    });
    const provider = new FreshEnvironment({ query, now: () => now, baseEnvironment: () => ({}) });
    provider.prime();
    await new Promise((resolve) => setImmediate(resolve));

    // Focused pane + 23 staggered background panes across 6 workers within fallbackRestoreTtlMs.
    const first = await provider.get({ reuseFallback: true });
    expect(first.Path).toBe('C:\\System\\v1;C:\\User\\v1');
    first.Path = 'mutated';

    for (let i = 1; i < 24; i += 1) {
      now += 75;
      const next = await provider.get({ reuseFallback: true });
      expect(next.Path).toBe('C:\\System\\v1;C:\\User\\v1');
    }
    expect(hklmReads).toBe(1);

    // Same millisecond after restore completes: user installs a tool and opens a new tab -> immediate first-try update.
    revision = 2;
    const interactive = await provider.get();
    expect(interactive.Path).toBe('C:\\System\\v2;C:\\User\\v2');
    expect(hklmReads).toBe(2);

    // A second sequential interactive launch on the same tick still reads fresh PATH (no always-on fallback TTL).
    revision = 3;
    expect((await provider.get()).Path).toBe('C:\\System\\v3;C:\\User\\v3');
    expect(hklmReads).toBe(3);
  });

  it('lets a mid-restore interactive launch refresh PATH while remaining restored panes reuse the new fallback snapshot', async () => {
    let revision = 1;
    let hklmReads = 0;
    const query = vi.fn(async (key: string) => {
      if (key.startsWith('HKLM')) {
        hklmReads += 1;
        return `    Path    REG_SZ    rev${revision}`;
      }
      return '';
    });
    const provider = new FreshEnvironment({ query, now: () => 5_000, baseEnvironment: () => ({}) });

    expect((await provider.get({ reuseFallback: true })).Path).toBe('rev1');
    expect((await provider.get({ reuseFallback: true })).Path).toBe('rev1');
    expect(hklmReads).toBe(1);

    revision = 2;
    expect((await provider.get()).Path).toBe('rev2');
    expect(hklmReads).toBe(2);

    expect((await provider.get({ reuseFallback: true })).Path).toBe('rev2');
    expect(hklmReads).toBe(2);
  });

  it('reuses one fallback read and warns once when native fails during restore, then recovers immediately on interactive launch', async () => {
    let nativeMode: 'throw' | 'empty' | 'ok' = 'throw';
    let hklmReads = 0;
    const warnings: string[] = [];
    const readRegistry = vi.fn(async () => {
      if (nativeMode === 'throw') throw new Error('SecretFallback');
      if (nativeMode === 'empty') return { system: [], user: [] };
      return { system: fixture('C:\\Native\\recovered'), user: [] as RegistryValue[] };
    });
    const query = vi.fn(async (key: string) => {
      if (key.startsWith('HKLM')) {
        hklmReads += 1;
        return '    Path    REG_SZ    C:\\SecretFallback\\v1';
      }
      return '';
    });
    const provider = new FreshEnvironment({
      readRegistry,
      query,
      now: () => 2_000,
      baseEnvironment: () => ({}),
      log: (level, message) => { if (level === 'warn') warnings.push(message); },
    });

    for (let i = 0; i < 24; i += 1) {
      expect((await provider.get({ reuseFallback: true })).Path).toBe('C:\\SecretFallback\\v1');
    }
    expect(readRegistry).toHaveBeenCalledTimes(1);
    expect(hklmReads).toBe(1);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).not.toContain('SecretFallback');

    // Interactive spawn retries native immediately and recovers.
    nativeMode = 'ok';
    expect((await provider.get()).Path).toBe('C:\\Native\\recovered');
    expect(readRegistry).toHaveBeenCalledTimes(2);
    expect(hklmReads).toBe(1);

    // If native later returns empty after recovery, warn once for the new failure episode.
    nativeMode = 'empty';
    expect((await provider.get({ reuseFallback: true })).Path).toBe('C:\\SecretFallback\\v1');
    expect((await provider.get({ reuseFallback: true })).Path).toBe('C:\\SecretFallback\\v1');
    expect(warnings).toHaveLength(2);
    expect(hklmReads).toBe(2);
  });

  it('keeps the native fast path fresh across sequential restored launches', async () => {
    let revision = 0;
    const readRegistry = vi.fn(async () => ({ system: fixture('native' + ++revision), user: [] as RegistryValue[] }));
    const query = vi.fn();
    const provider = new FreshEnvironment({ readRegistry, query, now: () => 1_000, baseEnvironment: () => ({}) });

    expect((await provider.get({ reuseFallback: true })).Path).toBe('native1');
    expect((await provider.get({ reuseFallback: true })).Path).toBe('native2');
    expect(readRegistry).toHaveBeenCalledTimes(2);
    expect(query).not.toHaveBeenCalled();
  });

  it('expires fallback restore reuse after fallbackRestoreTtlMs and handles backwards clocks safely', async () => {
    let now = 10_000;
    let revision = 0;
    const query = vi.fn(async (key: string) => key.startsWith('HKLM') ? `    Path    REG_SZ    v${++revision}` : '');
    const provider = new FreshEnvironment({ query, now: () => now, fallbackRestoreTtlMs: 2_000, baseEnvironment: () => ({}) });

    expect((await provider.get({ reuseFallback: true })).Path).toBe('v1');
    now = 12_000;
    expect((await provider.get({ reuseFallback: true })).Path).toBe('v1');
    now = 12_001;
    expect((await provider.get({ reuseFallback: true })).Path).toBe('v2');
    // Clock stepped backwards: do not serve stale cache.
    now = 9_000;
    expect((await provider.get({ reuseFallback: true })).Path).toBe('v3');
  });

  it('preserves timeout and late-completion reuse during fallback restore without waiting twice', async () => {
    let release!: () => void;
    let hklmReads = 0;
    const warnings: string[] = [];
    const provider = new FreshEnvironment({
      readTimeoutMs: 20,
      baseEnvironment: () => ({ Path: 'base' }),
      log: (level, msg) => { if (level === 'warn') warnings.push(msg); },
      query: async (key: string) => {
        if (!key.startsWith('HKLM')) return '';
        hklmReads += 1;
        await new Promise<void>((resolve) => { release = resolve; });
        return '    Path    REG_SZ    late-fallback';
      },
    });

    expect((await provider.get({ reuseFallback: true })).Path).toBe('base');
    expect((await provider.get({ reuseFallback: true })).Path).toBe('base');
    expect(warnings).toHaveLength(1);
    expect(hklmReads).toBe(1);

    release();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect((await provider.get({ reuseFallback: true })).Path).toBe('late-fallback');
    expect((await provider.get({ reuseFallback: true })).Path).toBe('late-fallback');
    expect(hklmReads).toBe(1);
  });

  it.runIf(process.platform === 'win32')('detects packaged app.asar case-insensitively and logs a warning on missing addon', () => {
    const warnings: string[] = [];
    const log = (level: 'info' | 'warn' | 'error', msg: string) => {
      if (level === 'warn') warnings.push(msg);
    };
    const fakeResources = path.resolve('missing-resources-dir');
    expect(loadEnvironmentReader(path.join(fakeResources, 'APP.ASAR'), log, fakeResources)).toBeUndefined();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('reg.exe');
    expect(warnings[0]).not.toContain(fakeResources);
    expect(loadEnvironmentReader(path.join(fakeResources, 'App.Asar'), log, undefined)).toBeUndefined();
    expect(warnings).toHaveLength(2);
  });

  const built = existsSync('native/environment/build/Release/lookout_environment.node');
  it.runIf(process.platform === 'win32' && built)('loads the Windows addon and reads both hives without exposing values', async () => {
    const readRegistry = loadEnvironmentReader(process.cwd());
    expect(typeof readRegistry).toBe('function');
    const result = await readRegistry!();
    expect(result.system.length).toBeGreaterThan(0);
    expect(Array.isArray(result.user)).toBe(true);
    expect([...result.system, ...result.user].every((item) =>
      typeof item.name === 'string' && typeof item.value === 'string' && ['REG_SZ', 'REG_EXPAND_SZ'].includes(item.type))).toBe(true);
  });
});
