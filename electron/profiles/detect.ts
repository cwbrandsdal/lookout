import { execFile } from 'node:child_process';
import { access, lstat, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { expandEnvVars, getEnv, joinCommandLine, quoteArg } from '../../src/shared/commandline';
import type { ProfileDefinition, ShellKind } from '../../src/shared/settings';
import { loadSshConfigHosts } from './ssh-config';
import { allocateProfileIds, slug } from './profile-ids';

export type DynamicSource = 'pwsh' | 'wsl' | 'visualStudio';

async function isFile(file: string): Promise<boolean> {
  try {
    return (await stat(file)).isFile();
  } catch {
    // Store AppExecLink aliases are runnable reparse points. stat follows them
    // and fails with EACCES, while lstat/access can verify the alias itself.
    if (!/[\\/]Microsoft[\\/]WindowsApps[\\/]/i.test(file)) return false;
    try {
      await access(file);
      return (await lstat(file)).isSymbolicLink();
    } catch {
      return false;
    }
  }
}

async function firstFile(candidates: string[]): Promise<string | undefined> {
  // Start the probes together, then stop waiting once the preferred path is known.
  const paths = [...new Set(candidates)].map(async (path) => await isFile(path) ? path : undefined);
  for (const pending of paths) {
    const path = await pending;
    if (path) return path;
  }
  return undefined;
}

function run(file: string, args: string[], env: NodeJS.ProcessEnv, timeout: number): Promise<string> {
  return new Promise((resolve) => {
    try {
      execFile(file, args, { env, windowsHide: true, timeout, encoding: 'utf8', maxBuffer: 2 * 1024 * 1024 },
        (error, stdout) => resolve(error ? '' : stdout));
    } catch {
      resolve('');
    }
  });
}

function profile(id: string, name: string, commandline: string, shellKind: ShellKind): ProfileDefinition {
  return { id, name, commandline, shellKind, source: 'detected' };
}

/** Read-only, bounded probes. A failed or unavailable probe never prevents other discoveries. */
export async function detectProfiles(
  options: { env?: NodeJS.ProcessEnv; timeoutMs?: number; dynamicSources?: ReadonlySet<DynamicSource> } = {},
): Promise<ProfileDefinition[]> {
  try {
    const env = options.env ?? process.env;
    const timeout = Number.isFinite(options.timeoutMs) ? Math.max(1, options.timeoutMs!) : 8_000;
    const systemRoot = getEnv(env, 'SystemRoot') ?? 'C:\\Windows';
    const system32 = join(systemRoot, 'System32');
    const local = getEnv(env, 'LOCALAPPDATA');
    const programFiles = getEnv(env, 'ProgramW6432') ?? getEnv(env, 'ProgramFiles') ?? 'C:\\Program Files';
    const programFilesX86 = getEnv(env, 'ProgramFiles(x86)') ?? 'C:\\Program Files (x86)';
    const probe = (file: string, args: string[]) => run(file, args, env, Math.min(timeout, 3_000));
    const where = (name: string) => probe(join(system32, 'where.exe'), [name]);
    const registry = (key: string, args: string[]) => probe(join(system32, 'reg.exe'), ['query', key, ...args]);

    // A standalone Windows Terminal import needs only the dynamic providers
    // referenced in its settings. Full discovery still runs every group.
    const requested = options.dynamicSources;
    const discover = (source: DynamicSource | 'other', scan: () => Promise<ProfileDefinition[]>) =>
      requested && (source === 'other' || !requested.has(source)) ? Promise.resolve([]) : scan();

    // A known installation lets the profile helper start while PATH and
    // preview discovery complete, even when PATH contains slow directories.
    const preferredPwsh = !requested || requested.has('pwsh')
      ? firstFile([
        join(programFiles, 'PowerShell', '7', 'pwsh.exe'),
        ...(local ? [join(local, 'Microsoft', 'WindowsApps', 'pwsh.exe')] : []),
      ]).then((path) => path ? profile('pwsh', 'PowerShell', quoteArg(path), 'pwsh') : undefined)
      : Promise.resolve(undefined);
    const powershells = discover('pwsh', async () => {
      if (requested) {
        const primary = await preferredPwsh;
        if (primary) return [primary];
      }
      const [preferred, onPath, folders] = await Promise.all([
        preferredPwsh,
        where('pwsh.exe'),
        readdir(join(programFiles, 'PowerShell')).catch(() => [] as string[]),
      ]);
      const paths = onPath.trim().split(/\r?\n/).filter(Boolean);
      const stable = preferred ? [] : paths.filter((path) => !/preview/i.test(path));
      const preview = [
        ...folders.filter((folder) => /preview/i.test(folder)).sort().map((folder) => join(programFiles, 'PowerShell', folder, 'pwsh.exe')),
        ...(local ? [join(local, 'Microsoft', 'WindowsApps', 'pwsh-preview.exe')] : []),
        ...paths.filter((path) => /preview/i.test(path)),
      ];
      const [stablePath, previewPath] = await Promise.all([firstFile(stable), firstFile(preview)]);
      const result: ProfileDefinition[] = [];
      if (preferred) result.push(preferred);
      else if (stablePath) result.push(profile('pwsh', 'PowerShell', quoteArg(stablePath), 'pwsh'));
      if (previewPath && quoteArg(previewPath).toLowerCase() !== result[0]?.commandline.toLowerCase()) {
        result.push(profile(result.length ? 'pwsh-preview' : 'pwsh', 'PowerShell Preview', quoteArg(previewPath), 'pwsh'));
      }
      return result;
    });

    const windowsShells = discover('other', async () => {
      const candidates = [
        profile('windows-powershell', 'Windows PowerShell', join(system32, 'WindowsPowerShell', 'v1.0', 'powershell.exe'), 'powershell'),
        profile('cmd', 'Command Prompt', join(system32, 'cmd.exe'), 'cmd'),
      ];
      const present = await Promise.all(candidates.map((item) => isFile(item.commandline)));
      return candidates.filter((_, index) => present[index]).map((item) => ({ ...item, commandline: quoteArg(item.commandline) }));
    });

    const git = discover('other', async () => {
      const key = await registry('HKLM\\SOFTWARE\\GitForWindows', ['/v', 'InstallPath']);
      const install = key.match(/InstallPath\s+REG_(?:EXPAND_)?SZ\s+(.+)/i)?.[1].trim();
      const roots = [install, join(programFiles, 'Git'), join(programFilesX86, 'Git'),
        ...(local ? [join(local, 'Programs', 'Git')] : [])].filter((value): value is string => !!value);
      const paths = roots.map((root) => join(expandEnvVars(root, env), 'bin', 'bash.exe'));
      const path = await firstFile(paths);
      return path ? [profile('git-bash', 'Git Bash', `"${path}" --login -i`, 'bash')] : [];
    });

    const wsl = discover('wsl', async () => {
      const output = await registry('HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Lxss', ['/s', '/v', 'DistributionName']);
      const names = [...output.matchAll(/DistributionName\s+REG_SZ\s+([^\r\n]+)/gi)]
        .map((match) => match[1].trim()).filter((name) => name && !/^docker-desktop/i.test(name));
      return [...new Set(names)].sort().map((name) => ({
        ...profile(`wsl-${slug(name)}`, name, joinCommandLine(['wsl.exe', '-d', name]), 'wsl'),
        startingDirectory: '~',
      }));
    });

    const visualStudio = discover('visualStudio', async () => {
      const path = join(programFilesX86, 'Microsoft Visual Studio', 'Installer', 'vswhere.exe');
      if (!await isFile(path)) return [];
      const output = await probe(path, ['-all', '-prerelease', '-format', 'json']);
      if (!output) return [];
      const instances: unknown = JSON.parse(output.replace(/^\uFEFF/, ''));
      if (!Array.isArray(instances)) return [];
      const groups = await Promise.all(instances.map(async (value: unknown): Promise<ProfileDefinition[]> => {
        if (!value || typeof value !== 'object') return [];
        const instance = value as Record<string, unknown>;
        if (typeof instance.installationPath !== 'string' || typeof instance.instanceId !== 'string') return [];
        const catalog = instance.catalog as Record<string, unknown> | undefined;
        const major = String(instance.installationVersion ?? '').split('.')[0];
        const productLine = typeof catalog?.productLineVersion === 'string' ? catalog.productLineVersion : major;
        const suffix = `${productLine}${instance.isPrerelease ? ' [Preview]' : ''}`;
        const module = join(instance.installationPath, 'Common7', 'Tools', 'Microsoft.VisualStudio.DevShell.dll');
        const script = join(instance.installationPath, 'Common7', 'Tools', 'VsDevCmd.bat');
        const [hasModule, hasScript] = await Promise.all([isFile(module), isFile(script)]);
        const result: ProfileDefinition[] = [];
        if (hasModule) {
          result.push({
            ...profile(`vs-powershell-${slug(instance.instanceId)}`, `Developer PowerShell for VS ${suffix}`,
              `powershell.exe -NoExit -Command "&{Import-Module """${module}"""; Enter-VsDevShell ${instance.instanceId} -SkipAutomaticLocation -SetDefaultWindowTitle}"`, 'powershell'),
            startingDirectory: instance.installationPath,
          });
        }
        if (hasScript) {
          result.push({
            ...profile(`vs-cmd-${slug(instance.instanceId)}`, `Developer Command Prompt for VS ${suffix}`,
              `cmd.exe /k "${script}"`, 'cmd'),
            startingDirectory: instance.installationPath,
          });
        }
        return result;
      }));
      return groups.flat();
    });

    const ssh = discover('other', async () => {
      const home = getEnv(env, 'USERPROFILE') ?? homedir();
      const hosts = await loadSshConfigHosts(join(home, '.ssh', 'config'), { env });
      const executable = join(system32, 'OpenSSH', 'ssh.exe');
      return hosts.map((host) => profile(`ssh-${slug(host)}`, `SSH ${host}`,
        `"${executable}" ${quoteArg(host)}`, 'ssh'));
    });

    const agents = discover('other', async () => {
      const [claude, codex, shells] = await Promise.all([where('claude'), where('codex'), powershells]);
      const shell = shells.find((item) => item.id === 'pwsh');
      return ([['claude', 'Claude Code', claude], ['codex', 'Codex', codex]] as const)
        .filter(([, , found]) => !!found.trim()).map(([id, name]) => ({
          ...profile(id, name, shell?.commandline ?? 'powershell.exe', shell?.shellKind ?? 'powershell'),
          startupCommand: id,
        }));
    });

    const azure = discover('other', async () => {
      const shell = await preferredPwsh ?? (await powershells).find((item) => item.id === 'pwsh');
      if (!shell) return [];
      // Do load the profile: Use-Az helpers live there. Never invoke the helpers themselves.
      const executable = shell.commandline.replace(/^"|"$/g, '');
      const output = await run(executable, ['-NoLogo', '-NonInteractive', '-Command',
        "Get-Command -Name 'Use-Az*' -CommandType Function,Alias -ErrorAction SilentlyContinue | ForEach-Object Name"], env, timeout);
      return [...new Set(output.split(/\r?\n/).map((line) => line.trim()).filter((name) => /^Use-Az[\w-]*$/i.test(name)))]
        .sort().map((name) => ({
          ...profile(slug(name), `Azure · ${name.slice(6) || 'Default'}`, shell.commandline, 'pwsh'),
          startupCommand: name,
        }));
    });

    const results = await Promise.allSettled([powershells, windowsShells, git, wsl, visualStudio, ssh, agents, azure]);
    const profiles = results.flatMap((result) => result.status === 'fulfilled' ? result.value : []);
    const allocateId = allocateProfileIds();
    return profiles.map((item) => ({ ...item, id: allocateId(item.id) }));
  } catch {
    return [];
  }
}

/**
 * Preserve saved edits. Missing detected entries remain, hidden. An unchanged
 * scan returns the original array so background discovery can skip a save.
 */
export function mergeDetectedProfiles(existing: ProfileDefinition[], detected: ProfileDefinition[]): ProfileDefinition[] {
  if (existing.length === detected.length && existing.every((item, index) => item.id === detected[index].id)) return existing;
  const currentIds = new Set(detected.map((item) => item.id));
  const existingIds = new Set(existing.map((item) => item.id));
  const shouldHide = (item: ProfileDefinition) => item.source === 'detected' && !item.hidden && !currentIds.has(item.id);
  if (!existing.some(shouldHide) && !detected.some((item) => !existingIds.has(item.id))) return existing;
  const result = existing.map((item) => shouldHide(item) ? { ...item, hidden: true } : { ...item });
  for (const item of detected) {
    if (!existingIds.has(item.id)) {
      result.push({ ...item });
      existingIds.add(item.id);
    }
  }
  return result;
}
