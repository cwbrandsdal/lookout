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
    expect(loadEnvironmentReader(path.resolve('missing-build'))).toBeUndefined();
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
