import { readFile, readdir, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, join, parse, resolve } from 'node:path';
import { expandEnvVars } from '../../src/shared/commandline';

const MAX_CONFIG_FILES = 256;

function* statements(text: string): Generator<string[]> {
  for (const line of text.split(/\r?\n/)) {
    // Most lines describe a host. Only Host and Include can add aliases.
    // Fall back to full tokenization for potentially quoted keywords.
    if (!/^[\s=]*(?:host|include)[\s=]/i.test(line) && !line.includes('"') && !line.includes("'")) continue;
    const tokens: string[] = [];
    let token = '';
    let quote = '';
    for (let i = 0; i < line.length; i += 1) {
      const char = line[i];
      if (char === '\\' && i + 1 < line.length && /[\s"'\\#]/.test(line[i + 1])) {
        token += line[++i];
      } else if (quote) {
        if (char === quote) quote = '';
        else token += char;
      } else if (char === '"' || char === "'") {
        quote = char;
      } else if (char === '#') {
        break;
      } else if (/\s/.test(char) || (char === '=' && (tokens.length === 0 || (tokens.length === 1 && !token)))) {
        if (token) tokens.push(token);
        token = '';
      } else {
        token += char;
      }
    }
    if (token) tokens.push(token);
    yield tokens;
  }
}

function addHosts(hosts: Map<string, string>, values: string[]): void {
  for (const host of values) {
    if (host && !/[*?!]/.test(host)) {
      const key = host.toLowerCase();
      if (!hosts.has(key)) hosts.set(key, host);
    }
  }
}

/** Concrete aliases only; does not interpret HostName, Match, or execute any SSH commands. */
export function parseSshConfigHosts(text: string): string[] {
  const hosts = new Map<string, string>();
  for (const [keyword, ...values] of statements(text)) {
    if (keyword?.toLowerCase() === 'host') addHosts(hosts, values);
  }
  return [...hosts.values()];
}

function wildcard(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+^${}()|\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  try {
    return new RegExp(`^${escaped}$`, process.platform === 'win32' ? 'i' : '');
  } catch {
    return /$a/;
  }
}

async function expandInclude(pattern: string, failed: (error: unknown) => void): Promise<string[]> {
  const absolute = resolve(pattern);
  if (!/[*?[]/.test(absolute)) return [absolute];
  const root = parse(absolute).root;
  let paths = [root];
  for (const part of absolute.slice(root.length).split(/[\\/]/)) {
    if (!/[*?[]/.test(part)) {
      paths = paths.map((parent) => join(parent, part));
      continue;
    }
    const matcher = wildcard(part);
    const matches = await Promise.all(paths.map(async (parent) => {
      const entries = await readdir(parent).catch((error: unknown) => {
        failed(error);
        return [] as string[];
      });
      return entries.filter((entry) => matcher.test(entry)).sort().map((entry) => join(parent, entry));
    }));
    paths = matches.flat();
  }
  return paths;
}

/**
 * Load a user SSH config and its Include fragments. As in OpenSSH, relative
 * Includes are rooted at the user config directory, even inside included files.
 * Missing files, Include cycles, and unreadable fragments are ignored.
 */
export async function loadSshConfigHosts(
  filePath: string,
  options: { env?: NodeJS.ProcessEnv; maxDepth?: number; signal?: AbortSignal; onIncomplete?: () => void } = {},
): Promise<string[]> {
  const env = options.env ?? process.env;
  const base = dirname(resolve(filePath));
  const visited = new Set<string>();
  // Repeated and nested Includes share work only within this discovery.
  // Track canonical files separately so aliases count once toward the limit.
  const resolved = new Map<string, Promise<string | undefined>>();
  const includes = new Map<string, string[]>();
  const hosts = new Map<string, string>();
  const maxDepth = options.maxDepth ?? 16;

  function failed(error: unknown): void {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code !== 'ENOENT' && code !== 'ENOTDIR') options.onIncomplete?.();
  }

  function atLimit(): boolean {
    if (options.signal?.aborted) return true;
    if (visited.size < MAX_CONFIG_FILES) return false;
    options.onIncomplete?.();
    return true;
  }

  function resolveFile(file: string): Promise<string | undefined> {
    let pending = resolved.get(file);
    if (!pending) {
      pending = realpath(file).catch((error: unknown) => {
        failed(error);
        return undefined;
      });
      resolved.set(file, pending);
    }
    return pending;
  }

  async function visit(file: string, depth: number): Promise<void> {
    if (options.signal?.aborted) return;
    try {
      const canonical = await resolveFile(file);
      if (!canonical) return;
      const key = process.platform === 'win32' ? canonical.toLowerCase() : canonical;
      if (visited.has(key)) return;
      visited.add(key);
      const text = await readFile(canonical, 'utf8');
      if (text.includes('\0')) return options.onIncomplete?.();
      for (const [keyword, ...values] of statements(text)) {
        if (keyword?.toLowerCase() === 'host') addHosts(hosts, values);
        if (keyword?.toLowerCase() !== 'include') continue;
        if (depth >= maxDepth) {
          options.onIncomplete?.();
          continue;
        }
        for (const value of values) {
          if (atLimit()) break;
          const expanded = expandEnvVars(value, env);
          const pattern = isAbsolute(expanded) ? expanded : resolve(base, expanded);
          let files = includes.get(pattern);
          if (!files) {
            files = await expandInclude(pattern, failed);
            includes.set(pattern, files);
          }
          for (const [index, included] of files.entries()) {
            if (atLimit()) break;
            // Resolve just the next path during this read. Keep file contents,
            // alias precedence and the visit limit in depth-first order.
            const next = files[index + 1];
            if (next && resolved.size + 1 < MAX_CONFIG_FILES) void resolveFile(next);
            await visit(included, depth + 1);
          }
        }
      }
    } catch (error) {
      failed(error);
    }
  }

  await visit(filePath, 0);
  return [...hosts.values()];
}
