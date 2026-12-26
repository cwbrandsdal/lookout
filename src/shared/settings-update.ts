import type { BellSettings, LookoutSettings, ProfileDefinition, TerminalBehaviorSettings } from './settings';

/** Indexes are valid only at the revision the edit was built against. */
export type ProfileEdit =
  | { op: 'insert' | 'replace'; index: number; profile: ProfileDefinition }
  | { op: 'remove'; index: number }
  | { op: 'move'; index: number; to: number };

/** Input from the UI. Small sections may contain just the fields being edited. */
export type SettingsPatch = Partial<Omit<LookoutSettings, 'version' | 'profiles' | 'font' | 'terminal' | 'window' | 'quake' | 'notifications'>> & {
  profileEdit?: ProfileEdit;
  font?: Partial<LookoutSettings['font']>;
  terminal?: Partial<Omit<TerminalBehaviorSettings, 'bell'>> & { bell?: Partial<BellSettings> };
  window?: Partial<LookoutSettings['window']>;
  quake?: Partial<LookoutSettings['quake']>;
  notifications?: Partial<LookoutSettings['notifications']>;
};

/** Main sends complete, validated sections and at most one validated profile edit. */
export type SettingsDelta = Partial<Omit<LookoutSettings, 'version' | 'profiles'>> & { profileEdit?: ProfileEdit };

export interface SettingsSnapshot {
  revision: number;
  warnings: string[];
  settings: LookoutSettings;
}

export type SettingsUpdate = SettingsSnapshot | { revision: number; warnings: string[]; delta: SettingsDelta };

export type SettingsReply =
  | { stale: true; revision: number }
  | { stale: false; revision: number; warnings: string[]; changed: boolean; addedId?: string };

export function editProfiles(profiles: ProfileDefinition[], edit: ProfileEdit): ProfileDefinition[] {
  const next = profiles.slice();
  switch (edit.op) {
    case 'insert': next.splice(edit.index, 0, edit.profile); break;
    case 'replace': next[edit.index] = edit.profile; break;
    case 'remove': next.splice(edit.index, 1); break;
    case 'move': next.splice(edit.to, 0, next.splice(edit.index, 1)[0]); break;
  }
  return next;
}

export function applySettingsDelta(current: LookoutSettings, { profileEdit, ...sections }: SettingsDelta): LookoutSettings {
  return { ...current, ...sections, profiles: profileEdit ? editProfiles(current.profiles, profileEdit) : current.profiles };
}
