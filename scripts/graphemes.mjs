import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

// In 0.4.0 the trie reads its header at offset zero of a pooled Node Buffer.
// Use the addon's own browser decoder here too. Its Uint8Array starts at zero,
// so the mirror gets the same widths as the renderer without a huge allocation.
// Shadow Buffer in this module only, leaving the rest of Node untouched.
export function graphemesSource() {
  const file = createRequire(import.meta.url).resolve('@xterm/addon-unicode-graphemes/lib/addon-unicode-graphemes.mjs');
  return 'const Buffer = undefined;\n' + readFileSync(file, 'utf8');
}
