import { afterEach, describe, expect, it, vi } from 'vitest';
import type { LookoutSettings, ProfileDefinition } from '../../src/shared/settings';
import { createDefaultSettings } from '../../src/shared/settings-defaults';
import { detectProfilesWithStatus } from './detect';
import { ProfileRescanner } from './rescan';

vi.mock('./detect', async (importOriginal) => ({
  ...await importOriginal<typeof import('./detect')>(),
  detectProfilesWithStatus: vi.fn(),
}));

const detect = vi.mocked(detectProfilesWithStatus);
const found: ProfileDefinition = { id: 'ssh-host', name: 'SSH host', commandline: 'ssh host', source: 'detected' };

function fixture() {
  let current = createDefaultSettings();
  const store = {
    get: () => current,
    update: vi.fn(async (mutate: (draft: LookoutSettings) => void) => {
      const draft = structuredClone(current);
      mutate(draft);
      current = draft;
      return current;
    }),
  };
  detect.mockResolvedValue({ profiles: [found], incompleteProviders: new Set() });
  return { store, scanner: new ProfileRescanner(store), edit: (next: LookoutSettings) => { current = next; } };
}

afterEach(() => {
  vi.useRealTimers();
  detect.mockReset();
});

describe('profile rescans', () => {
  it('coalesces manual refreshes, supersedes the startup timer and runs fresh after a save', async () => {
    vi.useFakeTimers();
    const { store, scanner } = fixture();
    scanner.schedule();
    const first = scanner.refresh();
    expect(scanner.refresh()).toBe(first);
    expect(await first).toEqual({ added: 1, names: ['SSH host'], incomplete: false });
    expect(store.get().profiles.at(-1)).toEqual(found);
    await vi.advanceTimersByTimeAsync(4500);
    expect(detect).toHaveBeenCalledOnce();
    expect(store.update).toHaveBeenCalledOnce();
    expect(await scanner.refresh()).toEqual({ added: 0, names: [], incomplete: false });
    expect(detect).toHaveBeenCalledTimes(2);
    expect(store.update).toHaveBeenCalledOnce();
  });

  it('joins the startup scan through its pending save and merges over intervening edits', async () => {
    vi.useFakeTimers();
    const { scanner, store, edit } = fixture();
    let resume!: () => void;
    const wait = new Promise<void>((resolve) => { resume = resolve; });
    const apply = store.update.getMockImplementation()!;
    store.update.mockImplementationOnce(async (mutate) => { await wait; return apply(mutate); });
    scanner.schedule();
    await vi.advanceTimersByTimeAsync(4000);
    expect(store.update).toHaveBeenCalledOnce();
    const joined = scanner.refresh();
    const next = structuredClone(store.get());
    next.profiles[0].name = 'Renamed';
    edit(next);
    resume();
    expect((await joined).added).toBe(1);
    const result = store.get();
    expect(detect).toHaveBeenCalledOnce();
    expect(store.update).toHaveBeenCalledOnce();
    expect(result.profiles[0].name).toBe('Renamed');
    expect(result.profiles.at(-1)).toEqual(found);
  });

  it('preserves failed provider entries, retries after an unsuccessful save and cancels a late result', async () => {
    const { scanner, store, edit } = fixture();
    const previous = { ...found, id: 'ssh-old' };
    edit({ ...store.get(), profiles: [previous] });
    detect.mockResolvedValue({ profiles: [found], incompleteProviders: new Set(['ssh']) });
    store.update.mockRejectedValueOnce(new Error('disk full'));
    await expect(scanner.refresh()).rejects.toThrow('disk full');
    expect(await scanner.refresh()).toEqual({ added: 1, names: ['SSH host'], incomplete: true });
    expect(store.get().profiles).toEqual([previous, found]);
    detect.mockResolvedValue({ profiles: [], incompleteProviders: new Set() });
    const pending = scanner.refresh();
    scanner.dispose();
    expect(detect.mock.lastCall?.[0]?.signal?.aborted).toBe(true);
    expect((await pending).incomplete).toBe(true);
    expect((await scanner.refresh()).incomplete).toBe(true);
    expect(store.get().profiles).toEqual([previous, found]);
    expect(store.update).toHaveBeenCalledTimes(2);
    expect(detect).toHaveBeenCalledTimes(3);
  });

  it('reports the actual number added and only sends a sample of names back to the requester', async () => {
    const { scanner, store } = fixture();
    const profiles = Array.from({ length: 100 }, (_, i) => ({ ...found, id: 'ssh-' + i, name: 'Host ' + i }));
    detect.mockResolvedValue({ profiles, incompleteProviders: new Set() });
    expect(await scanner.refresh()).toEqual({
      added: 100, names: ['Host 0', 'Host 1', 'Host 2', 'Host 3', 'Host 4'], incomplete: false,
    });
    expect(store.get().profiles.slice(-100)).toEqual(profiles);
  });
});
