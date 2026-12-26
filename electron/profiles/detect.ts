import { execFile } from 'node:child_process';
import { access, lstat, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { expandEnvVars, getEnv, joinCommandLine, quoteArg } from '../../src/shared/commandline';
import type { ProfileDefinition, ShellKind } from '../../src/shared/settings';
import { loadSshConfigHosts } from './ssh-config';
import { allocateProfileIds, slug } from './profile-ids';

export type DynamicSource = 'pwsh' | 'wsl' | 'visualStudio';

const providers = ['pwsh', 'windows-powershell', 'cmd', 'git', 'wsl', 'visualStudio', 'ssh', 'claude', 'codex', 'azure'] as const;
export type ProfileProvider = typeof providers[number];
interface DetectionOptions {
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  dynamicSources?: ReadonlySet<DynamicSource>;
  signal?: AbortSignal;
}

function missing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

/** A failed read is different from an absent installation. */
async function isFile(file: string): Promise<boolean | undefined> {
  try {
    return (await stat(file)).isFile();
  } catch (error) {
    // Store AppExecLink aliases are runnable reparse points. stat follows them
    // and fails with EACCES, while lstat/access can verify the alias itself.
    if (!/[\\/]Microsoft[\\/]WindowsApps[\\/]/i.test(file)) return missing(error) ? false : undefined;
    try {
      await access(file);
      return (await lstat(file)).isSymbolicLink();
    } catch (aliasError) {
      return missing(aliasError) ? false : undefined;
    }
  }
}

async function firstFile(candidates: string[], failed: () => void): Promise<string | undefined> {
  // Probe together, preserving priority. Ignore failed alternatives if one works.
  const paths = [...new Set(candidates)];
  const probes = paths.map(isFile);
  let incomplete = false;
  for (const [index, probe] of probes.entries()) {
    const found = await probe;
    if (found) return paths[index];
    if (found === undefined) incomplete = true;
  }
  if (incomplete) failed();
}

function run(file: string, args: string[], env: NodeJS.ProcessEnv, timeout: number, failed: () => void, signal?: AbortSignal): Promise<string> {
  return new Promise((resolve) => {
    try {
      signal?.throwIfAborted();
      execFile(file, args, { env, signal, windowsHide: true, timeout, encoding: 'utf8', maxBuffer: 2 * 1024 * 1024 },
        (error, stdout, stderr) => {
          if (!error && !stdout.includes('\0')) return resolve(stdout);
          // where/reg use 1 for a miss. Timeouts, truncated output and ambiguous
          // registry failures must not make existing profiles disappear.
          const miss = error?.code === 1 && !error.killed && !error.signal && !signal?.aborted
            && (file.endsWith('where.exe') || (file.endsWith('reg.exe') && (!stderr || /unable to find|cannot find|not found/i.test(stderr))));
          if (!miss) failed();
          resolve('');
        });
    } catch {
      failed();
      resolve('');
    }
  });
}

function profile(id: string, name: string, commandline: string, shellKind: ShellKind): ProfileDefinition {
  return { id, name, commandline, shellKind, source: 'detected' };
}

/** Read-only, bounded probes. A failed or unavailable probe never prevents other discoveries. */
export async function detectProfiles(options: DetectionOptions = {}): Promise<ProfileDefinition[]> {
  return (await detectProfilesWithStatus(options)).profiles;
}

export async function detectProfilesWithStatus(options: DetectionOptions = {}) {
  const incompleteProviders = new Set<ProfileProvider>();
  const failed = (source: ProfileProvider) => () => { incompleteProviders.add(source); };
  try {
    const env = options.env ?? process.env;
    const { signal } = options;
    const timeout = Number.isFinite(options.timeoutMs) ? Math.max(1, options.timeoutMs!) : 8_000;
    const systemRoot = getEnv(env, 'SystemRoot') ?? 'C:\\Windows';
    const system32 = join(systemRoot, 'System32');
    const local = getEnv(env, 'LOCALAPPDATA');
    const programFiles = getEnv(env, 'ProgramW6432') ?? getEnv(env, 'ProgramFiles') ?? 'C:\\Program Files';
    const programFilesX86 = getEnv(env, 'ProgramFiles(x86)') ?? 'C:\\Program Files (x86)';
    const probe = (source: ProfileProvider, file: string, args: string[]) => run(file, args, env, Math.min(timeout, 3_000), failed(source), signal);
    const where = (source: 'pwsh' | 'claude' | 'codex') => probe(source, join(system32, 'where.exe'), [source === 'pwsh' ? 'pwsh.exe' : source]);
    const registry = (source: 'git' | 'wsl', key: string, args: string[]) => probe(source, join(system32, 'reg.exe'), ['query', key, ...args]);

    // Standalone Windows Terminal imports need only the providers they reference.
    const requested: ReadonlySet<ProfileProvider> | undefined = options.dynamicSources;
    const discover = async (source: ProfileProvider, scan: () => Promise<ProfileDefinition[]>) => {
      if (signal?.aborted || (requested && !requested.has(source))) {
        incompleteProviders.add(source);
        return [];
      }
      try {
        return await scan();
      } catch {
        incompleteProviders.add(source);
        return [];
      }
    };

    // A known installation lets the profile helper start while PATH and
    // preview discovery complete, even when PATH contains slow directories.
    const preferredPwsh = !requested || requested.has('pwsh')
      ? firstFile([
        join(programFiles, 'PowerShell', '7', 'pwsh.exe'),
        ...(local ? [join(local, 'Microsoft', 'WindowsApps', 'pwsh.exe')] : []),
      ], failed('pwsh')).then((path) => path ? profile('pwsh', 'PowerShell', quoteArg(path), 'pwsh') : undefined)
      : Promise.resolve(undefined);
    const powershells = discover('pwsh', async () => {
      if (requested) {
        const primary = await preferredPwsh;
        if (primary) return [primary];
      }
      const [preferred, onPath, folders] = await Promise.all([
        preferredPwsh,
        where('pwsh'),
        readdir(join(programFiles, 'PowerShell')).catch((error: unknown) => {
          if (!missing(error)) incompleteProviders.add('pwsh');
          return [] as string[];
        }),
      ]);
      const paths = onPath.trim().split(/\r?\n/).filter(Boolean);
      const stable = preferred ? [] : paths.filter((path) => !/preview/i.test(path));
      const preview = [
        ...folders.filter((folder) => /preview/i.test(folder)).sort().map((folder) => join(programFiles, 'PowerShell', folder, 'pwsh.exe')),
        ...(local ? [join(local, 'Microsoft', 'WindowsApps', 'pwsh-preview.exe')] : []),
        ...paths.filter((path) => /preview/i.test(path)),
      ];
      const [stablePath, previewPath] = await Promise.all([firstFile(stable, failed('pwsh')), firstFile(preview, failed('pwsh'))]);
      const result: ProfileDefinition[] = [];
      if (preferred) result.push(preferred);
      else if (stablePath) result.push(profile('pwsh', 'PowerShell', quoteArg(stablePath), 'pwsh'));
      if (previewPath && quoteArg(previewPath).toLowerCase() !== result[0]?.commandline.toLowerCase()) {
        result.push(profile(result.length ? 'pwsh-preview' : 'pwsh', 'PowerShell Preview', quoteArg(previewPath), 'pwsh'));
      }
      return result;
    });

    const windowsShell = (id: 'windows-powershell' | 'cmd', name: string, path: string, kind: ShellKind) =>
      discover(id, async () => await firstFile([path], failed(id)) ? [profile(id, name, quoteArg(path), kind)] : []);
    const windowsPS = windowsShell('windows-powershell', 'Windows PowerShell', join(system32, 'WindowsPowerShell', 'v1.0', 'powershell.exe'), 'powershell');
    const cmd = windowsShell('cmd', 'Command Prompt', join(system32, 'cmd.exe'), 'cmd');

    const git = discover('git', async () => {
      const key = await registry('git', 'HKLM\\SOFTWARE\\GitForWindows', ['/v', 'InstallPath']);
      const install = key.match(/InstallPath\s+REG_(?:EXPAND_)?SZ\s+(.+)/i)?.[1].trim();
      if (key.trim() && !install) incompleteProviders.add('git');
      const roots = [install, join(programFiles, 'Git'), join(programFilesX86, 'Git'),
        ...(local ? [join(local, 'Programs', 'Git')] : [])].filter((value): value is string => !!value);
      const paths = roots.map((root) => join(expandEnvVars(root, env), 'bin', 'bash.exe'));
      const path = await firstFile(paths, failed('git'));
      return path ? [profile('git-bash', 'Git Bash', `"${path}" --login -i`, 'bash')] : [];
    });

    const wsl = discover('wsl', async () => {
      const output = await registry('wsl', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Lxss', ['/s', '/v', 'DistributionName']);
      const distributions = [...output.matchAll(/DistributionName[ \t]+REG_SZ[ \t]+([^\r\n]+)/gi)];
      // A successful, empty reg query can print a localized zero-match footer.
      if (output.trim() && !distributions.length) {
        const zeroMatches = /^\D*0\D*$/.test(output) && !/DistributionName|REG_|HKEY_/i.test(output);
        if (!zeroMatches) incompleteProviders.add('wsl');
      }
      const names = distributions.map((match) => match[1].trim()).filter((name) => name && !/^docker-desktop/i.test(name));
      return [...new Set(names)].sort().map((name) => ({
        ...profile(`wsl-${slug(name)}`, name, joinCommandLine(['wsl.exe', '-d', name]), 'wsl'),
        startingDirectory: '~',
      }));
    });

    const visualStudio = discover('visualStudio', async () => {
      const path = join(programFilesX86, 'Microsoft Visual Studio', 'Installer', 'vswhere.exe');
      const vsFailed = failed('visualStudio');
      if (!await firstFile([path], vsFailed)) return [];
      const output = await probe('visualStudio', path, ['-all', '-prerelease', '-format', 'json']);
      const instances: unknown = JSON.parse(output.replace(/^\uFEFF/, ''));
      if (!Array.isArray(instances)) {
        vsFailed();
        return [];
      }
      const groups = await Promise.all(instances.map(async (value: unknown): Promise<ProfileDefinition[]> => {
        const instance = value as Record<string, unknown> | null;
        if (typeof instance?.installationPath !== 'string' || typeof instance.instanceId !== 'string') {
          vsFailed();
          return [];
        }
        const catalog = instance.catalog as Record<string, unknown> | undefined;
        const major = String(instance.installationVersion ?? '').split('.')[0];
        const productLine = typeof catalog?.productLineVersion === 'string' ? catalog.productLineVersion : major;
        const suffix = `${productLine}${instance.isPrerelease ? ' [Preview]' : ''}`;
        const module = join(instance.installationPath, 'Common7', 'Tools', 'Microsoft.VisualStudio.DevShell.dll');
        const script = join(instance.installationPath, 'Common7', 'Tools', 'VsDevCmd.bat');
        const [hasModule, hasScript] = await Promise.all([isFile(module), isFile(script)]);
        if (hasModule === undefined || hasScript === undefined) vsFailed();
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

    const ssh = discover('ssh', async () => {
      const home = getEnv(env, 'USERPROFILE') ?? homedir();
      const hosts = await loadSshConfigHosts(join(home, '.ssh', 'config'), { env, signal, onIncomplete: failed('ssh') });
      const executable = join(system32, 'OpenSSH', 'ssh.exe');
      return hosts.map((host) => profile(`ssh-${slug(host)}`, `SSH ${host}`,
        `"${executable}" ${quoteArg(host)}`, 'ssh'));
    });

    const agent = (id: 'claude' | 'codex', name: string) => discover(id, async () => {
      const [found, shells] = await Promise.all([where(id), powershells]);
      if (!found.trim()) return [];
      const shell = shells.find((item) => item.id === 'pwsh');
      return [{
        ...profile(id, name, shell?.commandline ?? 'powershell.exe', shell?.shellKind ?? 'powershell'),
        startupCommand: id,
      }];
    });
    const claude = agent('claude', 'Claude Code');
    const codex = agent('codex', 'Codex');

    const azure = discover('azure', async () => {
      const shell = await preferredPwsh ?? (await powershells).find((item) => item.id === 'pwsh');
      if (!shell) {
        if (incompleteProviders.has('pwsh')) incompleteProviders.add('azure');
        return [];
      }
      // Do load the profile: Use-Az helpers live there. Never invoke the helpers themselves.
      const executable = shell.commandline.replace(/^"|"$/g, '');
      const output = await run(executable, ['-NoLogo', '-NonInteractive', '-Command',
        "Get-Command -Name 'Use-Az*' -CommandType Function,Alias -ErrorAction SilentlyContinue | ForEach-Object Name"], env, timeout, failed('azure'), signal);
      return [...new Set(output.split(/\r?\n/).map((line) => line.trim()).filter((name) => /^Use-Az[\w-]*$/i.test(name)))]
        .sort().map((name) => ({
          ...profile(slug(name), `Azure · ${name.slice(6) || 'Default'}`, shell.commandline, 'pwsh'),
          startupCommand: name,
        }));
    });

    const results = await Promise.all([powershells, windowsPS, cmd, git, wsl, visualStudio, ssh, claude, codex, azure]);
    const allocateId = allocateProfileIds();
    const profiles = results.flat().map((item) => ({ ...item, id: allocateId(item.id) }));
    return { profiles, incompleteProviders };
  } catch {
    return { profiles: [], incompleteProviders: new Set(providers) };
  }
}

/** Use stable ids rather than editable names, commands or shell kinds. */
function providerOf(id: string): ProfileProvider | undefined {
  if (id === 'pwsh' || id === 'pwsh-preview') return 'pwsh';
  if (id === 'windows-powershell' || id === 'cmd' || id === 'claude' || id === 'codex') return id;
  if (id === 'git-bash') return 'git';
  if (id.startsWith('wsl-')) return 'wsl';
  if (id.startsWith('vs-powershell-') || id.startsWith('vs-cmd-')) return 'visualStudio';
  if (id.startsWith('ssh-')) return 'ssh';
  if (id.startsWith('use-az')) return 'azure';
}

/**
 * Preserve saved edits. Missing detected entries remain, hidden. An unchanged
 * scan returns the original array so background discovery can skip a save.
 */
export function mergeDetectedProfiles(
  existing: ProfileDefinition[], detected: ProfileDefinition[], incomplete?: ReadonlySet<ProfileProvider>,
): ProfileDefinition[] {
  if (existing.length === detected.length && existing.every((item, index) => item.id === detected[index].id)) return existing;
  const currentIds = new Set(detected.map((item) => item.id));
  const existingIds = new Set(existing.map((item) => item.id));
  const shouldHide = (item: ProfileDefinition) => {
    if (item.source !== 'detected' || item.hidden || currentIds.has(item.id)) return false;
    if (!incomplete?.size) return true;
    const source = providerOf(item.id);
    return source !== undefined && !incomplete.has(source);
  };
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
