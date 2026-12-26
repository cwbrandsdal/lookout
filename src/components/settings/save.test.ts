import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDefaultSettings, sanitizeSettingsPatch } from '../../shared/settings-defaults';
import type { SettingsPatch, SettingsReply, SettingsSnapshot } from '../../shared/settings-update';
import { catchUpSettings, flushSettingsEdits, pendingSettingsFields, receiveSettings } from '../../state/settings-sync';
import { getState, setState } from '../../state/store';
import { updateSettings } from './save';

const patchSettings = vi.fn<(patch: SettingsPatch, revision: number) => Promise<SettingsReply>>();
const getSettings = vi.fn<() => Promise<SettingsSnapshot>>();

beforeEach(() => {
  vi.useFakeTimers();
  setState({ settings: createDefaultSettings(), settingsRevision: 0, settingsWarnings: [], ui: { ...getState().ui, toasts: [] } });
  vi.stubGlobal('window', { setTimeout, clearTimeout, lookout: { patchSettings, getSettings } });
  patchSettings.mockImplementation(async (patch, revision) => {
    const { settings, delta, warnings } = sanitizeSettingsPatch(patch, getState().settings);
    const changed = settings !== getState().settings;
    if (changed) receiveSettings({ revision: ++revision, warnings, delta });
    return { stale: false, revision, warnings, changed };
  });
});

afterEach(() => {
  pendingSettingsFields.clear();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
  vi.useRealTimers();
});

describe('Settings save queue and revision recovery', () => {
  it('drains a stale retry, a queued change and a last debounced input before quit', async () => {
    let rejectRevision!: () => void;
    patchSettings.mockImplementationOnce(() => new Promise((resolve) => {
      rejectRevision = () => {
        receiveSettings({ revision: 1, warnings: [], delta: { gitStatus: false } });
        resolve({ stale: true, revision: 1 });
      };
    }));
    const first = updateSettings({ window: { restoreSession: false } });
    const second = updateSettings({ window: { restoreBuffers: false } });
    const field = async () => {
      pendingSettingsFields.delete(field);
      await Promise.resolve();
      void updateSettings({ font: { size: 17 } });
    };
    pendingSettingsFields.add(field);
    const drained = flushSettingsEdits();
    expect(drained).toBeDefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(patchSettings).toHaveBeenCalledOnce();
    rejectRevision();
    await drained;
    expect(patchSettings).toHaveBeenCalledTimes(4);
    expect(getState().settings).toMatchObject({
      gitStatus: false, window: { restoreSession: false, restoreBuffers: false }, font: { size: 17 },
    });
    expect(flushSettingsEdits()).toBeUndefined();
    expect(await first).toMatchObject({ stale: false });
    expect(await second).toMatchObject({ stale: false });
  });

  it('sends only the edited fields and builds each queued edit on the preceding one', async () => {
    const profiles = getState().settings.profiles;
    await Promise.all([
      updateSettings({ font: { size: 16 } }),
      updateSettings(({ font }) => ({ font: { size: font.size + 1 } })),
      updateSettings({ terminal: { bell: { sound: true } } }),
    ]);
    expect(patchSettings.mock.calls).toEqual([
      [{ font: { size: 16 } }, 0], [{ font: { size: 17 } }, 1], [{ terminal: { bell: { sound: true } } }, 2],
    ]);
    expect(getState().settings.profiles).toBe(profiles);
    expect(getState().settings.font.size).toBe(17);
    expect(getSettings).not.toHaveBeenCalled();
  });

  it('retries only rejected edits and preserves concurrent additions from other windows', async () => {
    const one = { id: 'one', name: 'First', command: 'one', run: false };
    const two = { id: 'two', name: 'Second', command: 'two', run: false };
    patchSettings.mockImplementationOnce(async () => {
      receiveSettings({ revision: 1, warnings: [], delta: { snippets: [one] } });
      return { stale: true, revision: 1 };
    });
    await updateSettings(({ snippets }) => ({ snippets: [...snippets, two] }));
    expect(patchSettings.mock.calls).toEqual([[{ snippets: [two] }, 0], [{ snippets: [one, two] }, 1]]);
    expect(getState().settings.snippets).toEqual([one, two]);
    expect(getSettings).not.toHaveBeenCalled();
  });

  it('rebuilds a profile change by id after missing a reorder and a rename', async () => {
    const newer = createDefaultSettings();
    newer.profiles[0].name = 'Renamed';
    newer.profiles.reverse();
    patchSettings.mockResolvedValueOnce({ stale: true, revision: 2 });
    getSettings.mockResolvedValueOnce({ revision: 2, warnings: [], settings: newer });
    await updateSettings(({ profiles }) => {
      const index = profiles.findIndex((p) => p.id === 'pwsh');
      return { profileEdit: { op: 'replace', index, profile: { ...profiles[index], icon: '*' } } };
    });
    expect(getSettings).toHaveBeenCalledOnce();
    expect(patchSettings.mock.calls.map(([patch]) => patch.profileEdit?.index)).toEqual([0, 2]);
    expect(getState().settings.profiles[2]).toMatchObject({ id: 'pwsh', name: 'Renamed', icon: '*' });
    expect(getState().settings.profiles[0].icon).toBeUndefined();
  });

  it('uses a fresh snapshot when the save reply arrives first and ignores the delayed duplicate', async () => {
    const settings = createDefaultSettings();
    const profile = { id: 'extra', name: 'Extra', commandline: 'cmd' };
    const profileEdit = { op: 'insert', index: 0, profile } as const;
    settings.profiles.unshift(profile);
    getSettings.mockResolvedValueOnce({ revision: 1, settings, warnings: [] });
    patchSettings.mockResolvedValueOnce({ stale: false, changed: true, revision: 1, warnings: [], addedId: 'extra' });
    expect(await updateSettings(() => ({ profileEdit }))).toMatchObject({ addedId: 'extra' });
    receiveSettings({ revision: 1, delta: { profileEdit }, warnings: [] });
    receiveSettings({ revision: 0, settings: createDefaultSettings(), warnings: ['old'] });
    expect(getState().settings.profiles).toHaveLength(4);
    expect(getState().settingsWarnings).toEqual([]);
    expect(getSettings).toHaveBeenCalledOnce();
  });

  it('shares gap recovery and never rolls back newer changes during a delayed read', async () => {
    let finish!: (snapshot: SettingsSnapshot) => void;
    getSettings.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    receiveSettings({ revision: 2, delta: { defaultProfile: 'old' }, warnings: [] });
    const pending = catchUpSettings(3);
    receiveSettings({ revision: 3, settings: { ...createDefaultSettings(), gitStatus: false }, warnings: [] });
    finish({ revision: 2, settings: createDefaultSettings(), warnings: ['old'] });
    await pending;
    expect(getSettings).toHaveBeenCalledOnce();
    expect(getState().settingsRevision).toBe(3);
    expect(getState().settings.gitStatus).toBe(false);
    expect(getState().settingsWarnings).toEqual([]);
  });

  it('does not repeat a failed write and continues with the next edit', async () => {
    patchSettings.mockRejectedValueOnce(new Error('disk full'));
    const [first, second] = await Promise.all([updateSettings({ gitStatus: false }), updateSettings({ font: { size: 100 } })]);
    expect(first).toBe(false);
    expect(second).toMatchObject({ changed: true });
    expect(patchSettings).toHaveBeenCalledTimes(2);
    expect(getState().settings.font.size).toBe(72);
    expect(getState().settings.gitStatus).toBe(true);
    expect(getState().ui.toasts.map((t) => t.tone)).toEqual(expect.arrayContaining(['info', 'error']));
  });
});
