// Clickable file paths (`src\app.ts:12:3`, `C:\logs\out.txt`, `./build/index.html(4,2)`)
// resolved against the pane's live working directory. URLs are handled by the
// web-links addon and OSC 8 hyperlinks by xterm's linkHandler.

import type { IBufferCellPosition, ILink, ILinkProvider, Terminal } from '@xterm/xterm';

import type { PathProbe } from '../shared/ipc';

export interface FileLinkTarget {
  path: string;
  isDirectory: boolean;
  line?: number;
  column?: number;
}

export interface FileLinkOptions {
  getCwd: () => string | undefined;
  probe: (inputs: string[], cwd: string) => Promise<PathProbe[]>;
  cache?: FileLinkCache;
  activate: (event: MouseEvent, target: FileLinkTarget) => void;
  hover?: (event: MouseEvent, target: FileLinkTarget) => void;
  leave?: () => void;
}

// When a path fails, group 1 consumes the run of dot-only segments. Retrying
// from each dot in a divider or a string of "../" would take quadratic time.
const CANDIDATE = /(?:[a-zA-Z]:[\\/]|\\\\|~[\\/]|\.{1,2}[\\/]|\/[a-zA-Z]\/)?(?:[\w.@$%+~-]+[\\/])*[\w@$%+~-][\w.@$%+~-]*(?::\d+(?::\d+)?|\(\d+(?:,\s?\d+)?\))?|(\.+(?:[\\/]\.+)*)/g;
const SUFFIX = /(?::(\d+)(?::(\d+))?|\((\d+)(?:,\s?(\d+))?\))$/;
const CACHE_TTL_MS = 8000;
const CACHE_LIMIT = 2000;

interface CacheEntry {
  probe?: PathProbe;
  pending?: Promise<void>;
  at: number;
}
export type FileLinkCache = Map<string, CacheEntry>;

function hasPathMarker(text: string): boolean {
  return text.includes('.') || text.includes('/') || text.includes('\\');
}

export function extractCandidates(text: string): Array<{ start: number; raw: string; path: string; line?: number; column?: number }> {
  const results: Array<{ start: number; raw: string; path: string; line?: number; column?: number }> = [];
  if (text.length < 3 || !hasPathMarker(text)) return results;
  // Skip whole words before the first possible path. Whitespace within
  // a (line, column) suffix can only occur after the path's first marker.
  CANDIDATE.lastIndex = text.lastIndexOf(' ', text.search(/[.\\/]/)) + 1;
  let match: RegExpExecArray | null;
  while ((match = CANDIDATE.exec(text))) {
    if (match[1]) continue;
    const raw = match[0];
    const start = match.index;
    if (raw.length < 3 || !hasPathMarker(raw) || text.endsWith('://', start)) continue;

    const suffix = SUFFIX.exec(raw);
    const path = suffix ? raw.slice(0, suffix.index) : raw;
    if (!path.includes('/') && !path.includes('\\') && !/\.[a-zA-Z][\w-]{0,9}$/.test(path)) {
      continue;
    }

    const line = suffix ? Number(suffix[1] ?? suffix[3]) : undefined;
    const column = suffix ? Number(suffix[2] ?? suffix[4]) || undefined : undefined;
    results.push({ start, raw, path: path.endsWith('.') ? path.replace(/(?<!\.)\.+$/, '') : path, line, column });
    if (results.length >= 24) {
      break;
    }
  }
  return results;
}

export function createFileLinkProvider(terminal: Terminal, options: FileLinkOptions): ILinkProvider {
  const cache = options.cache ?? new Map<string, CacheEntry>();

  return {
    provideLinks(bufferLineNumber, callback) {
      const cwd = options.getCwd();
      const line = terminal.buffer.active.getLine(bufferLineNumber - 1);
      if (!cwd || !line) {
        callback(undefined);
        return;
      }

      const text = line.translateToString(true);
      const candidates = extractCandidates(text);
      if (!candidates.length) {
        callback(undefined);
        return;
      }

      const now = Date.now();
      // Keep the actual entries for this line. Another pane may evict them
      // while the filesystem probe is outstanding.
      const entries = new Map<string, CacheEntry>();
      const missing: string[] = [];
      const waits = new Set<Promise<void>>();
      for (const { path } of candidates) {
        if (entries.has(path)) continue;
        const key = cwd + '\0' + path;
        let entry = cache.get(key);
        if (entry) cache.delete(key);
        if (!entry || now - entry.at > CACHE_TTL_MS || (!entry.probe && !entry.pending)) {
          entry = { at: now };
          missing.push(path);
        } else if (entry.pending) {
          waits.add(entry.pending);
        }
        entries.set(path, entry);
        cache.set(key, entry);
      }
      while (cache.size > CACHE_LIMIT) cache.delete(cache.keys().next().value!);

      const finish = () => {
        const links: ILink[] = [];
        for (const candidate of candidates) {
          const probe = entries.get(candidate.path)?.probe;
          if (!probe?.resolved) {
            continue;
          }

          const target: FileLinkTarget = { path: probe.resolved, isDirectory: probe.isDirectory, line: candidate.line, column: candidate.column };
          const start: IBufferCellPosition = { x: candidate.start + 1, y: bufferLineNumber };
          const end: IBufferCellPosition = { x: candidate.start + candidate.raw.length, y: bufferLineNumber };
          links.push({
            range: { start, end },
            text: candidate.raw,
            decorations: { pointerCursor: true, underline: true },
            activate: (event) => options.activate(event, target),
            hover: (event) => options.hover?.(event, target),
            leave: () => options.leave?.(),
          });
        }
        callback(links.length ? links : undefined);
      };

      if (missing.length) {
        const work = Promise.resolve().then(() => options.probe(missing, cwd)).then((probes) => {
          const at = Date.now();
          for (const probe of probes) {
            const entry = entries.get(probe.input);
            if (entry?.pending === work) {
              entry.probe = probe;
              entry.at = at;
            }
          }
        }).finally(() => {
          for (const path of missing) entries.get(path)!.pending = undefined;
        });
        for (const path of missing) entries.get(path)!.pending = work;
        waits.add(work);
      }
      if (!waits.size) {
        finish();
        return;
      }

      void Promise.allSettled(waits).then(() => {
        if (options.getCwd() !== cwd || terminal.buffer.active.getLine(bufferLineNumber - 1)?.translateToString(true) !== text) {
          callback(undefined);
          return;
        }
        // A slow probe can outlive its TTL. Prefer any newer result while
        // retaining the original if only the cache entry was evicted.
        for (const path of entries.keys()) {
          const latest = cache.get(cwd + '\0' + path);
          if (latest) entries.set(path, latest);
        }
        finish();
      });
    },
  };
}
