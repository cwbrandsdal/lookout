import * as graphemes from '@xterm/addon-unicode-graphemes';
import * as unicode11 from '@xterm/addon-unicode11';
import type { ITerminalAddon as HeadlessAddon, Terminal as Headless } from '@xterm/headless';
import type { ITerminalAddon, Terminal } from '@xterm/xterm';
import type { UnicodeVersion } from './settings';

// The xterm bundles are webpack CJS: esbuild sees their named exports, Node's
// ESM loader (vitest) only sees `default`.
export function xtermModule<T extends object>(namespace: T, probe: keyof T): T {
  if (typeof namespace[probe] === 'function') {
    return namespace;
  }
  const fallback = (namespace as unknown as { default?: unknown }).default;
  return (fallback && typeof fallback === 'object' ? fallback : namespace) as T;
}

const Unicode11Addon = xtermModule(unicode11, 'Unicode11Addon').Unicode11Addon;
const UnicodeGraphemesAddon = xtermModule(graphemes, 'UnicodeGraphemesAddon').UnicodeGraphemesAddon;

/** Both xterms expose the same Unicode API. Load the other provider on first switch. */
export function selectUnicode(term: Terminal | Headless, version: UnicodeVersion): void {
  const unicode = term.unicode;
  const id = version === 'graphemes' ? '15-graphemes' : '11';
  if (unicode.activeVersion === id) return;
  if (!unicode.versions.includes(id)) {
    const addon = version === 'graphemes' ? new UnicodeGraphemesAddon() : new Unicode11Addon();
    term.loadAddon(addon as ITerminalAddon & HeadlessAddon);
  }
  unicode.activeVersion = id;
}
