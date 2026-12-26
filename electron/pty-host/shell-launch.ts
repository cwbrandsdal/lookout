// Injection approach adapted from VS Code terminalEnvironment.ts (Microsoft Corporation, MIT).
import { randomBytes } from 'node:crypto';
import { lstatSync, statSync } from 'node:fs';
import path from 'node:path';
import {
  detectShellKind,
  expandEnvVars,
  getEnv,
  splitCommandLine,
} from '../../src/shared/commandline';
import type { ShellLaunch, ShellLaunchInput } from '../../src/shared/pty';

function isFile(file: string): boolean {
  try {
    return statSync(file, { throwIfNoEntry: false })?.isFile() ?? false;
  } catch {
    // Store AppExecLink aliases cannot be followed by Node's stat, but Windows
    // CreateProcess can execute them. This includes the Store pwsh.exe alias.
    try {
      return lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink() ?? false;
    } catch {
      return false;
    }
  }
}

function missingDirectory(directory: string): boolean {
  try {
    return !statSync(directory, { throwIfNoEntry: false })?.isDirectory();
  } catch {
    // The directory itself can be inaccessible even if a file is executable.
    return false;
  }
}

/** Preserve search order and recheck the filesystem on every new launch. */
function resolveExecutable(file: string, input: ShellLaunchInput): string {
  const extensions = path.extname(file) ? [''] : [...new Set(['', ...(getEnv(input.env, 'PATHEXT') ?? '.COM;.EXE;.BAT;.CMD').split(';')])];
  const explicit = /[\\/]/.test(file) || path.isAbsolute(file);
  const directories = explicit ? [''] : ['', ...(getEnv(input.env, 'PATH') ?? '').split(path.delimiter)];
  const seen = new Set<string>();
  for (const directory of directories) {
    const candidate = path.resolve(input.cwd, directory.replace(/^"|"$/g, ''), file);
    if (seen.has(candidate)) continue;
    seen.add(candidate);
    // Skip all PATHEXT probes for missing directories on long Windows PATHs.
    if (!explicit && extensions.length > 1 && missingDirectory(path.dirname(candidate))) continue;
    for (const extension of extensions) {
      const target = candidate + extension;
      if (isFile(target)) return target;
    }
  }
  return file;
}

const MANAGED_KEYS = new Set([
  'term', 'colorterm', 'term_program', 'lookout_nonce', 'lookout_shell_integration',
  'lookout_shell_login', 'lookout_startup_command',
]);

function prepareEnvironment(input: ShellLaunchInput, replacePrompt: boolean): Record<string, string> {
  const env = { ...input.env };
  // Remove Windows case variants in a single pass before adding our overrides.
  for (const key of Object.keys(env)) {
    const lower = key.toLowerCase();
    if (MANAGED_KEYS.has(lower) || (replacePrompt && lower === 'prompt')) delete env[key];
  }
  env.TERM = 'xterm-256color';
  env.COLORTERM = 'truecolor';
  env.TERM_PROGRAM = 'Lookout';
  env.LOOKOUT_NONCE = randomBytes(16).toString('hex');
  return env;
}

function hasPowerShellCommand(args: string[]): boolean {
  return args.some((arg) => {
    const name = arg.replace(/^[-/]/, '').toLowerCase();
    if (!/^[-/]/.test(arg) || !name) {
      return false;
    }
    // PowerShell accepts unambiguous prefixes as well as the special -ec alias.
    // -e is also treated conservatively: it is ambiguous with ExecutionPolicy in some versions.
    return ['command', 'commandwithargs', 'file', 'encodedcommand'].some((option) => option.startsWith(name))
      || name === 'ec' || name === 'cwa';
  });
}

function bashPath(file: string): string {
  return file.replace(/\\/g, '/').replace(/^([a-z]):/i, (_, drive: string) => `/${drive.toLowerCase()}`);
}

/** Build raw argv: node-pty's Windows argsToCommandLine performs the CRT quoting itself. */
export function buildShellLaunch(input: ShellLaunchInput): ShellLaunch {
  const command = input.commandline.trim();
  const [executable, ...args] = splitCommandLine(command.includes('%') || command.startsWith('~') ? expandEnvVars(command, input.env) : command);
  if (!executable) {
    throw new Error('A shell executable is required');
  }
  const file = resolveExecutable(executable, input);
  const shellKind = detectShellKind(file);
  const env = prepareEnvironment(input, shellKind === 'cmd' && input.shellIntegration);
  let integrated = false;

  if (shellKind === 'pwsh' || shellKind === 'powershell') {
    if (!hasPowerShellCommand(args)) {
      if (input.shellIntegration) {
        const script = path.join(input.shellIntegrationDir, 'lookout.ps1').replace(/'/g, "''");
        // UTF-16LE -EncodedCommand avoids two parsers' quoting of spaces, apostrophes,
        // and embedded quotes in paths. Profiles still load before this command.
        const command = `try { . '${script}' } catch {}`;
        args.push('-NoExit', '-EncodedCommand', Buffer.from(command, 'utf16le').toString('base64'));
        integrated = true;
        if (input.startupCommand) {
          env.LOOKOUT_STARTUP_COMMAND = input.startupCommand;
        }
      } else if (input.startupCommand) {
        args.push('-NoExit', '-EncodedCommand', Buffer.from(input.startupCommand, 'utf16le').toString('base64'));
      }
    }
    // Existing -Command/-File/-EncodedCommand owns execution. Appending another command
    // or changing its source changes user semantics, so a startup command is dropped.
  } else if (shellKind === 'cmd') {
    if (input.shellIntegration) {
      const prompt = getEnv(input.env, 'PROMPT') ?? '$P$G';
      // CMD PROMPT supports $e (ESC), but not BEL: consistently use ST ($e\).
      env.PROMPT = `$e]633;D$e\\$e]633;A$e\\$e]633;P;Cwd=$P$e\\${prompt}$e]633;B$e\\`;
      integrated = true;
    }
    if (input.startupCommand && !args.some((arg) => /^\/[ck]/i.test(arg))) {
      // Expand through CMD itself so node-pty cannot backslash-escape embedded CMD
      // quotes. CALL also expands %variables% inside the startup source.
      env.LOOKOUT_STARTUP_COMMAND = input.startupCommand;
      args.push('/k', 'call', '%LOOKOUT_STARTUP_COMMAND%');
    }
  } else if (shellKind === 'bash' && /^bash(?:\.exe)?$/i.test(path.win32.basename(file))) {
    // --init-file is ignored for -c/scripts; never silently change those launches.
    const hasCommand = args.some((arg) => /^-[^-]*c/.test(arg) || arg === '--command');
    const hasScript = args.some((arg) => !arg.startsWith('-'));
    if (input.shellIntegration && !hasCommand && !hasScript) {
      const bashArgs: string[] = [];
      for (const arg of args) {
        if (arg === '--login' || /^-[il]+$/.test(arg) && arg.includes('l')) {
          env.LOOKOUT_SHELL_LOGIN = '1';
          if (arg !== '--login' && arg.includes('i')) {
            bashArgs.push('-i');
          }
        } else {
          bashArgs.push(arg);
        }
      }
      // Bash requires long options before short options. Keep -i (and other user flags).
      args.splice(0, args.length, '--init-file', bashPath(path.join(input.shellIntegrationDir, 'lookout.bash')), ...bashArgs);
      integrated = true;
      if (input.startupCommand) {
        env.LOOKOUT_STARTUP_COMMAND = input.startupCommand;
      }
    }
  }
  // WSL, SSH and unknown interpreters have incompatible remote/argument semantics;
  // do not append startup source or forward the integration startup variable to them.
  if (file.includes('\0') || args.some((arg) => arg.includes('\0'))) {
    throw new Error('Shell command line contains a NUL character');
  }
  if (integrated) {
    env.LOOKOUT_SHELL_INTEGRATION = '1';
  }
  return { file, args, env, shellKind, integrated };
}
