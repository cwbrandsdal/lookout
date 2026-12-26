// First-run settings: detected shells + Windows Terminal import + Lookout v1
// migration, merged into one LookoutSettings. buildInitialSettings is pure;
// runFirstRun gathers its inputs and never throws.

import { win32 } from 'node:path';

import { BUILTIN_SCHEMES } from '../src/shared/color-schemes';
import { expandEnvVars, splitCommandLine } from '../src/shared/commandline';
import type { ColorScheme, FontSettings, KeybindingEntry, LookoutSettings, ProfileDefinition } from '../src/shared/settings';
import { createDefaultSettings, DEFAULT_FONT_FACE, FALLBACK_PROFILE_IDS, sanitizeSettings } from '../src/shared/settings-defaults';
import type { V1Migration } from './migrate-v1';
import { detectProfiles as defaultDetectProfiles } from './profiles/detect';
import { importWindowsTerminal as defaultImportWindowsTerminal, type WtImportResult } from './profiles/windows-terminal';

export interface FirstRunInput {
  defaults: LookoutSettings;
  detected: ProfileDefinition[];
  wtImport: WtImportResult | null;
  v1: V1Migration | null;
  /** Used to compare command lines (`%SystemRoot%` etc.). Default: SystemRoot/windir = C:\Windows. */
  env?: Record<string, string | undefined>;
}

export interface FirstRunResult {
  settings: LookoutSettings;
  summary: string[];
  /** Tabs from Windows Terminal's saved window layout (state.json), if it kept one. */
  wtLayouts?: WtImportResult['layouts'];
}

/**
 * Nerd Font "Propo" variants are proportional and misalign in a terminal grid; the
 * plain "Nerd Font" family has the same glyphs at a fixed advance. Registry-style
 * names ("… Regular") are reduced to the family name.
 */
export function normalizeTerminalFontFace(face: string): string {
  let result = face.trim().replace(/\s+/g, ' ').replace(/ Regular$/i, '');
  result = result.replace(/ Nerd Font Propo\b/i, ' Nerd Font');
  return result.trim();
}

interface CommandKey {
  baseAndArgs: string;
  absolutePath?: string;
}

function commandKey(commandline: string, env: Record<string, string | undefined>): CommandKey | null {
  const [exe, ...args] = splitCommandLine(expandEnvVars(commandline.trim(), env));
  if (!exe) return null;
  const normalized = win32.normalize(exe).toLowerCase();
  return {
    baseAndArgs: `${win32.basename(normalized).replace(/\.exe$/, '')}\u0000${args.join('\u0000').toLowerCase()}`,
    absolutePath: win32.isAbsolute(normalized) ? normalized.replace(/\.exe$/, '') : undefined,
  };
}

// Group by executable name and arguments in detection order. A bare name
// matches any installation, but two absolute paths must agree.
function indexCommands(profiles: ProfileDefinition[], env: Record<string, string | undefined>) {
  const groups = new Map<string, Array<{ profile: ProfileDefinition; absolutePath?: string }>>();
  function add(profile: ProfileDefinition): void {
    const key = commandKey(profile.commandline, env);
    if (!key) return;
    const group = groups.get(key.baseAndArgs);
    const entry = { profile, absolutePath: key.absolutePath };
    if (group) group.push(entry);
    else groups.set(key.baseAndArgs, [entry]);
  }
  function find(commandline: string, consumed?: Set<string>): ProfileDefinition | undefined {
    const key = commandKey(commandline, env);
    if (!key) return undefined;
    return groups.get(key.baseAndArgs)?.find(({ profile, absolutePath }) =>
      !consumed?.has(profile.id) && (!absolutePath || !key.absolutePath || absolutePath === key.absolutePath))?.profile;
  }
  for (const profile of profiles) add(profile);
  return { add, find };
}

function sameScheme(left: ColorScheme, right: ColorScheme): boolean {
  return (Object.keys(left) as Array<keyof ColorScheme>).every((key) =>
    key === 'name' ? left.name.toLowerCase() === right.name.toLowerCase() : left[key].toLowerCase() === right[key]?.toLowerCase());
}

function withNormalizedFont(profile: ProfileDefinition): ProfileDefinition {
  if (!profile.font?.face) return profile;
  return { ...profile, font: { ...profile.font, face: normalizeTerminalFontFace(profile.font.face) } };
}

export function buildInitialSettings(input: FirstRunInput): FirstRunResult {
  const { defaults, detected, wtImport, v1 } = input;
  const env = input.env ?? { SystemRoot: 'C:\\Windows', windir: 'C:\\Windows' };
  const summary: string[] = [];

  // ---- Profiles ----
  // Detected shells (or the built-in fallbacks when detection found nothing)...
  const base = detected.length ? detected.map((profile) => ({ ...profile })) : defaults.profiles.map((profile) => ({ ...profile }));
  summary.push(detected.length
    ? `Detected ${detected.length} shell profile(s).`
    : 'Shell detection found nothing; using the built-in PowerShell / Windows PowerShell / Command Prompt profiles.');

  // ...overridden by Windows Terminal profiles (WT order first: that is the order the user knows).
  const idMap = new Map<string, string>();
  const ordered: ProfileDefinition[] = [];
  const orderedIds = new Set<string>();
  const baseById = new Map<string, ProfileDefinition>();
  if (wtImport?.profiles.length) {
    for (const profile of base) if (!baseById.has(profile.id)) baseById.set(profile.id, profile);
  }
  let commands: ReturnType<typeof indexCommands> | undefined;
  for (const wtProfile of wtImport?.profiles ?? []) {
    const exact = orderedIds.has(wtProfile.id) ? undefined : baseById.get(wtProfile.id);
    const match = exact ?? (commands ??= indexCommands(base, env)).find(wtProfile.commandline, orderedIds);
    const id = match?.id ?? wtProfile.id;
    idMap.set(wtProfile.id, id);
    if (orderedIds.has(id)) continue;
    orderedIds.add(id);
    ordered.push(withNormalizedFont({ ...match, ...wtProfile, id, source: 'windows-terminal' }));
  }
  const profiles = [...ordered, ...base.filter((profile) => !orderedIds.has(profile.id))];
  if (wtImport) {
    summary.push(`Imported ${wtImport.profiles.length} Windows Terminal profile(s) from ${wtImport.sourcePath}.`);
  }

  // ...plus whatever migrated v1 panes need.
  if (v1) {
    const profileIds = new Set(profiles.map((profile) => profile.id));
    let mergedCommands: ReturnType<typeof indexCommands> | undefined;
    for (const needed of v1.profiles) {
      if (profileIds.has(needed.id)) continue;
      mergedCommands ??= indexCommands(profiles, env);
      const duplicate = mergedCommands.find(needed.commandline);
      // Keep the id resolvable for migrated panes, but do not list the same shell twice.
      profiles.push({ ...needed, ...(duplicate ? { hidden: true } : {}) });
      profileIds.add(needed.id);
      mergedCommands.add(needed);
    }
    if (v1.referencedProfileIds.includes('pwsh') && !profileIds.has('pwsh')) {
      // v1 started `pwsh`, falling back to Windows PowerShell; keep that behaviour for migrated panes.
      const windowsPowerShell = profiles.find((profile) => profile.id === 'windows-powershell');
      profiles.push({
        id: 'pwsh',
        name: 'PowerShell',
        commandline: windowsPowerShell?.commandline ?? '%SystemRoot%\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
        shellKind: 'powershell',
        hidden: true,
        source: 'migrated',
      });
      summary.push('PowerShell 7 was not found; migrated v1 panes will use Windows PowerShell.');
    }
  }

  // ---- Default profile ----
  // WT's default, else pwsh, else Windows PowerShell, else cmd, else the first visible profile.
  const wtDefault = wtImport?.defaultProfileId ? idMap.get(wtImport.defaultProfileId) ?? wtImport.defaultProfileId : undefined;
  const visible = (id: string | undefined) => profiles.some((profile) => profile.id === id && !profile.hidden);
  const defaultProfile = [wtDefault, ...FALLBACK_PROFILE_IDS].find(visible)
    ?? profiles.find((profile) => !profile.hidden)?.id ?? 'pwsh';

  // ---- Font ---- (defaults < v1 < WT `profiles.defaults`)
  const font: FontSettings = { ...defaults.font };
  let fontSource = 'default';
  if (v1) {
    const { face, ...metrics } = v1.font;
    Object.assign(font, metrics);
    if (face) {
      font.face = normalizeTerminalFontFace(face);
      fontSource = font.face === face ? 'Lookout v1' : `Lookout v1 ("${face}")`;
    }
  }
  if (wtImport?.font) {
    const { face, ...metrics } = wtImport.font;
    Object.assign(font, metrics);
    if (face) {
      font.face = normalizeTerminalFontFace(face);
      fontSource = 'Windows Terminal';
    }
  }
  if (!font.face.trim()) font.face = DEFAULT_FONT_FACE;
  summary.push(`Terminal font: ${font.face} ${font.size}pt (${fontSource}).`);

  // ---- Schemes ---- (WT schemes appended; exact copies of built-ins are noise)
  const schemes = [...defaults.schemes];
  if (wtImport?.schemes.length) {
    const builtins = new Map(BUILTIN_SCHEMES.map((scheme) => [scheme.name.toLowerCase(), scheme]));
    const indices = new Map<string, number>();
    for (const [index, scheme] of schemes.entries()) {
      const key = scheme.name.toLowerCase();
      if (!indices.has(key)) indices.set(key, index);
    }
    for (const scheme of wtImport.schemes) {
      const key = scheme.name.toLowerCase();
      const builtin = builtins.get(key);
      if (builtin && sameScheme(builtin, scheme)) continue;
      const index = indices.get(key) ?? schemes.length;
      schemes[index] = scheme;
      indices.set(key, index);
    }
    summary.push(`Imported ${schemes.length - defaults.schemes.length} custom color scheme(s) from Windows Terminal.`);
  }

  // ---- Keybindings ---- (already mapped to Lookout commands; profile references remapped)
  const keybindings = new Map<string, KeybindingEntry>(defaults.keybindings.map((entry) => [entry.keys, entry]));
  for (const entry of wtImport?.keybindings ?? []) {
    const profile = entry.args?.profile;
    const args = typeof profile === 'string' && idMap.has(profile) ? { ...entry.args, profile: idMap.get(profile)! } : entry.args;
    keybindings.delete(entry.keys);
    keybindings.set(entry.keys, { ...entry, ...(args ? { args } : {}) });
  }
  if (wtImport?.keybindings.length) summary.push(`Imported ${wtImport.keybindings.length} Windows Terminal keybinding(s).`);
  for (const warning of wtImport?.warnings ?? []) summary.push(`Windows Terminal: ${warning}`);

  if (v1) {
    summary.push(`Migrated ${v1.stats.spaces} Lookout v1 project space(s) to workspaces (${v1.stats.openSpaces} reopened as tabs).`);
    for (const warning of v1.warnings) summary.push(`Lookout v1: ${warning}`);
  }

  const draft: LookoutSettings = {
    ...defaults,
    profiles,
    defaultProfile,
    font,
    schemes,
    keybindings: [...keybindings.values()],
    window: { ...defaults.window, ...(v1 ? { restoreSession: v1.restoreSession } : {}) },
  };
  const { settings, warnings } = sanitizeSettings(draft, defaults);
  for (const warning of warnings) summary.push(`Adjusted: ${warning}`);
  // An imported profile can inherit the detected shell's id. Use the same
  // mapping for persisted tabs and their splits as for keybindings.
  function remap<T extends { profileId?: string }>(pane: T): T {
    const id = pane.profileId && idMap.get(pane.profileId);
    return id && id !== pane.profileId ? { ...pane, profileId: id } : pane;
  }
  const wtLayouts = wtImport?.layouts.map((tab) =>
    tab.panes ? { ...remap(tab), panes: tab.panes.map(remap) } : remap(tab));
  return { settings, summary, wtLayouts };
}

export interface FirstRunDeps {
  defaults?: LookoutSettings;
  /** The v1 migration (StateStore.getV1Migration()), or a loader for it. */
  v1?: V1Migration | null | (() => V1Migration | null | Promise<V1Migration | null>);
  detectProfiles?: () => Promise<ProfileDefinition[]>;
  importWindowsTerminal?: (options: { detected: ProfileDefinition[] }) => Promise<WtImportResult | null>;
  env?: Record<string, string | undefined>;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Gathers first-run inputs (each step isolated by try/catch) and builds the initial settings. */
export async function runFirstRun(deps: FirstRunDeps = {}): Promise<FirstRunResult> {
  const failures: string[] = [];
  const defaults = deps.defaults ?? createDefaultSettings();

  // Migration, shell discovery and Windows Terminal file I/O are independent.
  // Only dynamic Windows Terminal profiles need the shared detection result.
  const detection = Promise.resolve().then(() => (deps.detectProfiles ?? defaultDetectProfiles)()).catch((error: unknown) => {
    failures.push(`Shell detection failed: ${errorMessage(error)}`);
    return [];
  });
  const importer = deps.importWindowsTerminal;
  const [imported, migrated] = await Promise.allSettled([
    importer ? detection.then((detected) => importer({ detected })) : defaultImportWindowsTerminal({ detected: () => detection }),
    Promise.resolve().then(() => typeof deps.v1 === 'function' ? deps.v1() : deps.v1 ?? null),
  ]);
  const detected = await detection;
  if (imported.status === 'rejected') failures.push(`Windows Terminal import failed: ${errorMessage(imported.reason)}`);
  if (migrated.status === 'rejected') failures.push(`Lookout v1 migration failed: ${errorMessage(migrated.reason)}`);

  const result = buildInitialSettings({
    defaults, detected, env: deps.env ?? process.env,
    wtImport: imported.status === 'fulfilled' ? imported.value : null,
    v1: migrated.status === 'fulfilled' ? migrated.value : null,
  });
  return { ...result, summary: [...failures, ...result.summary] };
}
