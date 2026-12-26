import { defineConfig } from 'vitest/config';
import { graphemesSource } from './scripts/graphemes.mjs';

export default defineConfig({
  plugins: [{
    name: 'xterm-graphemes',
    enforce: 'pre',
    resolveId(id) { if (id === '@xterm/addon-unicode-graphemes') return '\0xterm-graphemes'; },
    load(id) { if (id === '\0xterm-graphemes') return graphemesSource(); },
  }],
  test: {
    include: ['src/**/*.test.ts', 'electron/**/*.test.ts'],
    environment: 'node',
    testTimeout: 30_000,
  },
});
