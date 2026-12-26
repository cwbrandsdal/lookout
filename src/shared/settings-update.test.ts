import { describe, expect, it } from 'vitest';
import { createDefaultSettings, sanitizeSettings, sanitizeSettingsPatch } from './settings-defaults';
import { applySettingsDelta, type ProfileEdit } from './settings-update';

describe('settings patch validation', () => {
  it('uses the settings file validators and sends only changed, normalized sections', () => {
    const base = createDefaultSettings();
    const patch = {
      font: { size: 100, face: ' Mono ' },
      terminal: { bell: { sound: true }, scrollback: -1 },
      quake: { heightPercent: 1000 }, window: { summonHotkey: 'Alt+Space' },
      snippets: [{ name: 'Status', command: 'git status' }], gitStatus: false,
    };
    const result = sanitizeSettingsPatch(patch, base);
    const expected = sanitizeSettings(patch, base);
    expect(result.settings).toEqual(expected.settings);
    expect(result.warnings).toEqual(expected.warnings);
    expect(result.settings.terminal.bell).toEqual({ sound: true, visual: true, taskbar: true });
    expect(result.settings.profiles).toBe(base.profiles);
    expect(result.settings.keybindings).toBe(base.keybindings);
    expect(result.settings.notifications).toBe(base.notifications);
    expect(result.settings.schemes).toBe(base.schemes);
    expect(Object.keys(result.delta).sort()).toEqual(Object.keys(patch).sort());
    expect(applySettingsDelta(base, structuredClone(result.delta))).toEqual(result.settings);
    const cleared = sanitizeSettingsPatch({ window: { summonHotkey: null } }, result.settings);
    expect(cleared.settings.window.summonHotkey).toBeNull();
  });

  it('preserves immutable profile ids, optional field clearing and environment key order', () => {
    const base = createDefaultSettings();
    base.profiles[0].font = { size: 14 };
    base.profiles[0].env = { Path: 'first', PATH: 'second' };
    const profile = { ...base.profiles[0], id: 'hacked', font: undefined, env: { PATH: 'second', Path: 'first' }, tabColor: '#ABC' };
    const update = sanitizeSettingsPatch({ profileEdit: { op: 'replace', index: 0, profile } }, base);
    expect(update.settings.profiles[0].id).toBe('pwsh');
    expect(update.settings.profiles[0].font).toBeUndefined();
    expect(update.settings.profiles[0].tabColor).toBe('#aabbcc');
    expect(Object.keys(update.settings.profiles[0].env!)).toEqual(['PATH', 'Path']);
    expect(update.settings.profiles[1]).toBe(base.profiles[1]);
    expect(base.profiles[0].font).toEqual({ size: 14 });
    expect(sanitizeSettingsPatch({ profileEdit: update.delta.profileEdit }, update.settings).settings).toBe(update.settings);
    const reordered = { ...update.settings.profiles[0], env: base.profiles[0].env };
    const next = sanitizeSettingsPatch({ profileEdit: { op: 'replace', index: 0, profile: reordered } }, update.settings);
    expect(Object.keys(next.settings.profiles[0].env!)).toEqual(['Path', 'PATH']);
  });

  it('replays sanitized insert/move/remove operations once, with a valid default', () => {
    let state = createDefaultSettings();
    const apply = (profileEdit: ProfileEdit, defaultProfile?: string) => {
      const { settings, delta } = sanitizeSettingsPatch({ profileEdit, defaultProfile }, state);
      const replay = applySettingsDelta(state, structuredClone(delta));
      expect(replay).toEqual(settings);
      expect(replay.profiles.some((profile) => profile.id === replay.defaultProfile)).toBe(true);
      state = replay;
    };
    const old = state.profiles[0];
    apply({ op: 'remove', index: 0 });
    expect(state.defaultProfile).toBe('windows-powershell');
    apply({ op: 'insert', index: 2, profile: old }, old.id);
    expect(state.defaultProfile).toBe(old.id);
    apply({ op: 'move', index: 2, to: 0 });
    expect(state).toEqual(createDefaultSettings());
    apply({ op: 'insert', index: 1, profile: old });
    expect(state.profiles[1].id).toBe('pwsh-2');
  });

  it('ignores imperative edits in JSON files and whole profile replacements in patches', () => {
    const base = createDefaultSettings();
    expect(sanitizeSettings({ profileEdit: { op: 'remove', index: 0 } }).settings).toEqual(base);
    expect(sanitizeSettingsPatch({ profiles: [base.profiles[1]], version: 42 }, base).settings).toBe(base);
  });

  it('leaves all settings intact on invalid operations, including the only profile', () => {
    const root = createDefaultSettings();
    const base = { ...root, profiles: [root.profiles[0]] };
    for (const profileEdit of [
      null, { op: 'remove', index: 0 }, { op: 'move', index: 0, to: 1 },
      { op: 'move', index: 1, to: 0 }, { op: 'replace', index: 0, profile: { commandline: '' } },
      { op: 'insert', index: 0.5, profile: base.profiles[0] }, { op: 'anything', index: 0 },
      { op: 'insert', index: -1 }, { op: 'remove', index: NaN },
    ]) {
      const result = sanitizeSettingsPatch({ profileEdit, gitStatus: false }, base);
      expect(result.settings).toBe(base);
      expect(result.warnings.length).toBeGreaterThan(0);
      expect(result.delta).toEqual({});
    }
  });
});
