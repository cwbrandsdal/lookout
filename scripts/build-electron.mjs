import { build, context } from 'esbuild';
import { graphemesSource } from './graphemes.mjs';

const watchMode = process.argv.includes('--watch');

const sharedOptions = {
  bundle: true,
  // main + preload run in Electron; pty-host runs as an Electron utilityProcess.
  entryPoints: {
    main: 'electron/main.ts',
    // Keep the updater and its dependencies out of the first window's startup.
    'auto-updater': 'electron-updater',
    preload: 'electron/preload.ts',
    'pty-host': 'electron/pty-host/host.ts',
    'conout-worker': 'electron/pty-host/conout-worker.ts',
  },
  external: ['electron', 'node-pty'],
  plugins: [{
    name: 'xterm-graphemes',
    setup(builder) {
      builder.onLoad({ filter: /[\\/]addon-unicode-graphemes[\\/]lib[\\/]addon-unicode-graphemes\.m?js$/ },
        () => ({ contents: graphemesSource(), loader: 'js' }));
    },
  }],
  format: 'cjs',
  logLevel: 'info',
  minify: !watchMode,
  outExtension: { '.js': '.cjs' },
  outdir: 'dist-electron',
  platform: 'node',
  sourcemap: watchMode ? 'inline' : true,
  target: 'node22',
};

if (watchMode) {
  const ctx = await context(sharedOptions);
  await ctx.watch();
  console.log('Electron sources are being watched...');
  await new Promise(() => {});
} else {
  await build(sharedOptions);
}
