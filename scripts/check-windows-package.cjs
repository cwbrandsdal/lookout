const { existsSync, readFileSync } = require('node:fs');
const { join } = require('node:path');

// Check the actual packaged files before NSIS or the release publisher runs.
// Falling back to the upstream binary would restore the concurrent-exit race.
module.exports = async ({ appOutDir, electronPlatformName }) => {
  if (electronPlatformName !== 'win32') return;
  const resources = join(appOutDir, 'resources');
  const pty = join(resources, 'app.asar.unpacked', 'node_modules', 'node-pty');
  const runtime = join(pty, 'build', 'Release');
  const compiled = readFileSync(join(__dirname, '..', 'native', 'conpty', 'build', 'Release', 'conpty.node'));
  if (!readFileSync(join(runtime, 'conpty.node')).equals(compiled) ||
      existsSync(join(pty, 'prebuilds', 'win32-x64', 'conpty.node'))) {
    throw new Error('The Windows package must contain only the synchronized ConPTY bridge');
  }
  for (const file of ['conpty.dll', 'OpenConsole.exe']) {
    if (!existsSync(join(runtime, 'conpty', file))) throw new Error('Missing ConPTY runtime file ' + file);
  }
};
