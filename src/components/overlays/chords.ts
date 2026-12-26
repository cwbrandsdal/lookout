// Chord lookup for menus and the palette.
//
// Stricter than `chordForCommand` in keymap.ts, which matches an args-less
// binding for any args (so "Split right with Ubuntu" would show the plain
// split chord) and an args binding for an args-less query (a user's
// `splitRight {profile}` chord would label plain "Split pane right"). Here a
// chord is shown only when the binding's args are exactly what the entry runs.

import type { CommandId } from '../../shared/commands';
import { getKeymap } from '../../state/actions';
import { bindingArgsKey, formatChord } from '../../terminal/keymap';

type Args = Record<string, string | number | boolean>;

// getKeymap() replaces its map when settings change. Build the reverse lookup
// once for each map, preserving the first binding for each exact argument set.
const indexes = new WeakMap<ReturnType<typeof getKeymap>, Map<CommandId, Map<string, string>>>();

export function chordFor(command: CommandId, args?: Args): string | undefined {
  const keymap = getKeymap();
  let index = indexes.get(keymap);
  if (!index) {
    index = new Map();
    for (const binding of keymap.values()) {
      let variants = index.get(binding.command);
      if (!variants) {
        variants = new Map();
        index.set(binding.command, variants);
      }
      const key = bindingArgsKey(binding.args);
      if (!variants.has(key)) {
        variants.set(key, binding.chord);
      }
    }
    indexes.set(keymap, index);
  }
  return index.get(command)?.get(bindingArgsKey(args));
}

/** Display label (`Ctrl+Shift+T`) for a command's chord, if bound. */
export function chordLabel(command: CommandId, args?: Args): string | undefined {
  const chord = chordFor(command, args);
  return chord ? formatChord(chord) : undefined;
}

/** Canonical chord split into display keys: `alt+shift+plus` → ['Alt', 'Shift', '+']. */
export function chordKeys(chord: string): string[] {
  return chord.split('+').map((part) => formatChord(part));
}
