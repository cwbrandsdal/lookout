// Measure the built app with real cmd.exe sessions, ConPTY and isolated test data.
// Run after npm run build. Pass --root <other checkout> to use the same driver there.
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { _electron as electron } from 'playwright-core';

const { values } = parseArgs({
  options: {
    root: { type: 'string' },
    exe: { type: 'string' },
    'verify-package': { type: 'boolean', default: false },
    switches: { type: 'string', default: '0' },
    keys: { type: 'string', default: '0' },
    tabs: { type: 'string', default: '8' },
    panes: { type: 'string', default: '1' },
    lines: { type: 'string', default: '4000' },
    producer: { type: 'string', default: 'type' },
    cycles: { type: 'string', default: '3' },
    gpu: { type: 'string', default: 'auto' },
    idle: { type: 'string', default: '0' },
    soak: { type: 'string', default: '0' },
  },
});
const root = path.resolve(values.root ?? path.join(path.dirname(fileURLToPath(import.meta.url)), '..'));
const switches = Number(values.switches);
const keys = Number(values.keys);
const tabs = Number(values.tabs);
const panes = Number(values.panes);
const lines = Number(values.lines);
const cycles = Number(values.cycles);
const idle = Number(values.idle);
const soak = Number(values.soak);
assert.ok([tabs, panes, lines, cycles, idle, soak, switches, keys].every(Number.isSafeInteger));
assert.ok(tabs > 0 && panes > 0 && panes <= 8 && tabs * panes <= 128);
assert.ok(lines > 0 && lines <= 200_000 && cycles > 0 && idle >= 0 && soak >= 0 && switches >= 0);
assert.ok(keys >= 0 && keys <= 1000);
assert.ok(['type', 'node'].includes(values.producer));
assert.ok(['auto', 'off'].includes(values.gpu));
assert.ok(!values['verify-package'] || values.exe, '--verify-package needs a packaged --exe');
const total = tabs * panes;
const temp = await realpath(os.tmpdir());
const userData = await mkdtemp(path.join(temp, 'lookout-perf-'));
const env = { ...process.env, LOOKOUT_TEST: '1', LOOKOUT_USER_DATA_DIR: userData };
for (const name of ['ELECTRON_RUN_AS_NODE', 'LOOKOUT_TEST_ELEVATED', 'LOOKOUT_TEST_USER_INSTANCE_DIR',
  'LOOKOUT_TEST_HANDOFF', 'VITE_DEV_SERVER_URL', 'LOOKOUT_DEVTOOLS']) {
  delete env[name];
}
const round = (n) => Math.round(n * 100) / 100;
const result = { tabs, panes, lines, cycles, switches, soak, gpu: values.gpu, producer: values.producer, idle, outputMs: [], tabSwitchMs: [], tabCommitMs: [], promptMs: [] };
const issues = [];
let app;
let page;

async function seed() {
  // /d prevents cmd AutoRun scripts. No first-run import, auto-updates, user profiles or global hooks.
  const settings = {
    version: 2, defaultProfile: 'bench',
    profiles: [{ id: 'bench', name: 'Benchmark', shellKind: 'cmd', commandline: '%SystemRoot%\\System32\\cmd.exe /d /q' }],
    window: { restoreSession: true, restoreBuffers: true, keepRunningInTray: false },
    terminal: { gpuAcceleration: values.gpu, scrollback: 10_000 },
    gitStatus: false, notifications: { enabled: false },
  };
  const specs = Array.from({ length: tabs }, (_, index) => {
    const ids = Array.from({ length: panes }, (_, pane) => 'p-' + index + '-' + pane);
    const children = ids.map((paneId) => ({ type: 'pane', paneId }));
    return {
      id: 't-' + index, focusedPaneId: ids[0],
      panes: Object.fromEntries(ids.map((id) => [id, { id, profileId: 'bench', cwd: userData }])),
      layout: panes === 1 ? children[0] : { type: 'split', direction: 'row', sizes: ids.map(() => 1 / panes), children },
    };
  });
  const state = {
    version: 2, firstRunComplete: true, windows: [{ id: 'benchmark', kind: 'normal', tabs: specs, activeTabId: specs.at(-1).id }],
    workspaces: [], closedTabs: [], recentDirectories: [],
  };
  await writeFile(path.join(userData, 'settings.json'), JSON.stringify(settings));
  await writeFile(path.join(userData, 'state.json'), JSON.stringify(state));
  const data = Array.from({ length: lines }, (_, i) =>
    '\x1b[36mjob ' + String(i).padStart(6, '0') + '\x1b[0m  INFO  processed item with 64 bytes, status=OK\r\n').join('') + 'PERF-END\r\n';
  result.sourceBytes = Buffer.byteLength(data);
  await writeFile(path.join(userData, 'output.txt'), data);
  if (values.producer === 'node') {
    await writeFile(path.join(userData, 'emit.cjs'), "process.stdout.write(require('node:fs').readFileSync('output.txt'));\n");
  }
}

async function metrics() {
  return app.evaluate(({ app: current }) => {
    const list = current.getAppMetrics();
    return {
      privateMiB: Math.round(list.reduce((sum, p) => sum + p.memory.privateBytes, 0) / 1024),
      cpuMs: Math.round(list.reduce((sum, p) => sum + p.cpu.cumulativeCPUUsage, 0) * 1000),
      processes: list.length,
      memory: list.map((p) => ({ type: p.type, name: p.name ?? '', privateMiB: Math.round(p.memory.privateBytes / 1024) })),
    };
  });
}

async function launch() {
  const start = performance.now();
  app = await electron.launch({
    executablePath: values.exe ? path.resolve(values.exe) : path.join(root, 'node_modules', 'electron', 'dist', 'electron.exe'),
    args: values.exe ? [] : [root], cwd: root, env, timeout: 60_000,
  });
  page = await app.firstWindow();
  page.on('pageerror', (error) => issues.push(error.message));
  page.on('crash', () => issues.push('Renderer crashed'));
  page.setDefaultTimeout(60_000);
  await page.waitForFunction(() => document.querySelector('.xterm') && window.__lookoutDebug?.state().ready);
  const viewMs = round(performance.now() - start);
  await page.waitForFunction(() => {
    const debug = window.__lookoutDebug;
    const state = debug.state();
    return debug.info(state.tabs.find((tab) => tab.id === state.activeTabId).focusedPaneId)?.commands > 0;
  });
  const activeMs = round(performance.now() - start);
  await page.waitForFunction((count) => {
    const debug = window.__lookoutDebug;
    const ids = Object.keys(debug.state().runtime);
    return ids.length === count && ids.every((id) => debug.info(id)?.commands > 0 && debug.state().runtime[id].status === 'running');
  }, total);
  return { viewMs, activeMs, allMs: round(performance.now() - start) };
}

// Exercise dynamic imports in the actual packaged app without making any
// update requests. The regular shell launch already checks node-pty and ConPTY.
async function verifyPackage() {
  await app.evaluate(async ({ app }) => {
    if (!app.isPackaged) throw new Error('Expected the packaged app');
    const { createRequire } = process.getBuiltinModule('node:module');
    const { join } = process.getBuiltinModule('node:path');
    const { existsSync } = process.getBuiltinModule('node:fs');
    const load = createRequire(join(app.getAppPath(), 'dist-electron', 'main.cjs'));
    const conpty = load('node-pty/lib/utils').loadNativeModule('conpty');
    if (conpty.dir !== '../build/Release/') throw new Error('Expected the synchronized ConPTY bridge');
    const { autoUpdater } = load('./auto-updater.cjs');
    for (const method of ['checkForUpdates', 'downloadUpdate', 'quitAndInstall']) {
      if (typeof autoUpdater[method] !== 'function') throw new Error('Missing updater method ' + method);
    }
    for (const file of ['app-icon.ico', 'native/LookoutHandoff.exe', 'native/LookoutHandoffProxy.dll', 'native/conpty.dll',
      'shell-integration/lookout.ps1', 'shell-integration/lookout.bash']) {
      if (!existsSync(join(process.resourcesPath, file))) throw new Error('Missing resource ' + file);
    }
    const reader = load(join(process.resourcesPath, 'native', 'lookout_environment.node'));
    const entries = await reader.readEnvironment();
    if (!Array.isArray(entries.system) || !Array.isArray(entries.user)) throw new Error('Environment reader failed');
  });
}

async function quit() {
  const started = performance.now();
  const closed = app.waitForEvent('close', { timeout: 30_000 });
  await page.evaluate(() => window.lookout.quit()).catch(() => {});
  await closed;
  app = null;
  return round(performance.now() - started);
}

async function command(input) {
  // Time until the next OSC prompt has actually been parsed. Polling the entire
  // scrollback for a sentinel during output would itself dominate the benchmark.
  const { paneId, elapsedMs } = await page.evaluate(async (input) => {
    const debug = window.__lookoutDebug;
    const state = debug.state();
    const paneId = state.tabs.find((tab) => tab.id === state.activeTabId).focusedPaneId;
    const started = performance.now();
    debug.run('sendInput', { input: input + '\r' });
    if (!debug.state().runtime[paneId]?.inputSincePrompt) throw new Error('Command did not reach the shell');
    while (debug.state().runtime[paneId]?.inputSincePrompt) {
      if (performance.now() - started > 60_000) throw new Error('Timed out waiting for cmd prompt');
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
    return { paneId, elapsedMs: performance.now() - started };
  }, input);
  return { paneId, ms: round(elapsedMs) };
}

// Measure a real keydown through ConPTY and xterm. The first animation frame
// observing the parsed echo is a paint opportunity, not GPU presentation time.
async function keyFrames(count) {
  const paneId = await page.evaluate(() => {
    const state = window.__lookoutDebug.state();
    return state.tabs.find((tab) => tab.id === state.activeTabId).focusedPaneId;
  });
  await page.locator('[data-pane-id="' + paneId + '"] .xterm').click();
  const times = [];
  await page.waitForTimeout(250);
  for (let i = 0; i < count + 5; i++) {
    const key = 'jksldfnacm'[i % 10];
    const probe = await page.evaluateHandle(({ paneId, key }) => {
      const read = () => window.__lookoutDebug.bufferText(paneId).replace(/\s/g, '');
      const suffix = read().slice(-9) + key;
      // Return the promise in an object so the test driver can press the key.
      return { result: new Promise((resolve) => {
        const timeout = setTimeout(() => resolve(null), 5000);
        window.addEventListener('keydown', () => {
          const start = performance.now();
          const frame = () => {
            const elapsed = performance.now() - start;
            if (read().endsWith(suffix)) {
              clearTimeout(timeout);
              resolve(elapsed);
            } else if (elapsed < 5000) requestAnimationFrame(frame);
          };
          requestAnimationFrame(frame);
        }, { capture: true, once: true });
      }) };
    }, { paneId, key });
    await page.keyboard.press(key);
    const elapsed = await probe.evaluate(({ result }) => result);
    await probe.dispose();
    assert.ok(elapsed !== null, 'Missing keystroke echo');
    if (i >= 5) times.push(round(elapsed));
    await page.waitForTimeout(12 + (i * 13) % 40);
  }
  await page.keyboard.press('Escape');
  return times;
}

async function switchTab() {
  const { commit, elapsed } = await page.evaluate(async () => {
    const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));
    await frame();
    const debug = window.__lookoutDebug;
    const { tabs, activeTabId } = debug.state();
    const next = tabs[(tabs.findIndex((tab) => tab.id === activeTabId) + 1) % tabs.length];
    const selector = '[data-pane-id="' + next.focusedPaneId + '"] .xterm';
    // Record the React DOM commit separately. Two animation frames give xterm
    // a chance to paint, but can't distinguish two fast commits at 60 Hz.
    let commit;
    const observer = new MutationObserver(() => {
      if (document.querySelector(selector)) {
        commit = performance.now() - start;
        observer.disconnect();
      }
    });
    if (tabs.length > 1) observer.observe(document.body, { childList: true, subtree: true });
    const start = performance.now();
    debug.run('nextTab');
    await frame();
    await frame();
    const elapsed = performance.now() - start;
    observer.disconnect();
    if (debug.state().activeTabId !== next.id || !document.querySelector(selector) || (tabs.length > 1 && commit === undefined)) {
      throw new Error('Expected terminal did not mount after tab switch');
    }
    return { commit, elapsed };
  });
  if (commit !== undefined) result.tabCommitMs.push(round(commit));
  return round(elapsed);
}

async function cycle(index) {
  result.tabSwitchMs.push(await switchTab());
  const { ms: promptMs } = await command('echo PING-' + index);
  result.promptMs.push(promptMs);
  // cmd's type emits many small console writes. The optional Node producer
  // delivers the same bytes in bulk, including process startup in the time.
  // sendInput interprets backslash escapes in its command text.
  const producer = values.producer === 'node' ? '"' + process.execPath.replaceAll('\\', '/') + '" emit.cjs' : 'type output.txt';
  const output = await command(producer + ' & echo DONE-' + index);
  result.outputMs.push(output.ms);
  const verified = await page.evaluate(({ id, lines, index }) => {
    const debug = window.__lookoutDebug;
    // Normalize row wraps, including narrow splits. Check the full retained
    // suffix even when the output exceeds the 10k-line scrollback.
    const text = debug.bufferText(id).replace(/\s/g, '');
    const start = text.lastIndexOf('PERF-END');
    if (start < 0 || !text.slice(start).includes('DONE-' + index)) return false;
    const rowsPerJob = Math.ceil(57 / debug.info(id).cols);
    const retained = Math.min(lines, Math.floor(9800 / rowsPerJob));
    const last = Array.from(text.slice(0, start).matchAll(/job(\d{6})INFOprocesseditemwith64bytes,status=OK/g)).slice(-retained);
    return last.length === retained && last.every((match, i) => Number(match[1]) === lines - retained + i);
  }, { id: output.paneId, lines, index });
  assert.ok(verified, 'Incomplete or misordered output at next prompt');
  return output.paneId;
}

try {
  await seed();
  result.launch = await launch();
  result.usedWebgl = await page.evaluate(() => {
    const debug = window.__lookoutDebug;
    return debug.info(debug.state().tabs.at(-1).focusedPaneId).webgl;
  });
  result.start = await metrics();
  if (idle) {
    await page.waitForTimeout(idle * 1000);
    result.afterIdle = await metrics();
  }
  if (keys) result.keyFrameMs = await keyFrames(keys);
  const written = new Set();
  for (let i = 0; i < cycles; i++) written.add(await cycle(i));
  if (soak || switches) {
    // Keep the test out of the way during an extended run. Lookout keeps parsing
    // hidden windows. Sample retained memory separately from peak allocations.
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].hide());
    const cdp = await page.context().newCDPSession(page);
    const begin = performance.now();
    result.samples = [];
    const sample = async () => {
      await cdp.send('HeapProfiler.collectGarbage');
      const { usedSize } = await cdp.send('Runtime.getHeapUsage');
      const { nodes, jsEventListeners } = await cdp.send('Memory.getDOMCounters');
      const counts = await page.evaluate(() => {
        const debug = window.__lookoutDebug;
        const info = Object.keys(debug.state().runtime).map((id) => debug.info(id));
        return {
          webgl: info.filter((pane) => pane?.webgl).length,
          commands: info.reduce((total, pane) => total + (pane?.commands ?? 0), 0),
        };
      });
      const data = { ...counts, seconds: round((performance.now() - begin) / 1000), heapMiB: round(usedSize / 2 ** 20),
        nodes, jsEventListeners, ...await metrics() };
      result.samples.push(data);
      console.error(JSON.stringify(data));
    };
    await sample();
    // Switch without sending anything to separate view churn from output.
    if (switches) {
      result.switchOnlyMs = [];
      for (let index = 0; index < switches; index++) {
        result.switchOnlyMs.push(await switchTab());
        if ((index + 1) % 64 === 0) await sample();
      }
    }
    const soakStart = performance.now();
    let nextSample = 60_000;
    while (performance.now() - soakStart < soak * 1000) {
      written.add(await cycle(result.outputMs.length));
      await page.waitForTimeout(5000);
      if (performance.now() - soakStart >= nextSample) {
        await sample();
        nextSample += 60_000;
      }
    }
    await sample();
    if (switches && idle) {
      await page.waitForTimeout(idle * 1000);
      await sample();
    }
    await cdp.detach();
  }
  result.afterOutput = await metrics();
  const sessions = await page.evaluate(() => Object.values(window.__lookoutDebug.state().runtime).map((pane) => pane.sessionId).sort());
  const started = performance.now();
  await page.reload();
  // A hidden window can get animation frames only once per second after a
  // reload. Sample session state independently of paints on both builds.
  await page.waitForFunction(() => {
    const state = window.__lookoutDebug?.state();
    const active = state?.tabs.find((tab) => tab.id === state.activeTabId);
    return state?.ready && active && document.querySelector('.xterm')
      && Object.keys(active.panes).every((id) => state.runtime[id]?.status === 'running');
  }, undefined, { polling: 10 });
  result.visibleReattachMs = round(performance.now() - started);
  await page.waitForFunction((count) => {
    const debug = window.__lookoutDebug;
    return debug?.state().ready && Object.values(debug.state().runtime).filter((p) => p.status === 'running').length === count;
  }, total, { polling: 10 });
  result.reattachMs = round(performance.now() - started);
  assert.deepEqual(await page.evaluate(() => Object.values(window.__lookoutDebug.state().runtime).map((pane) => pane.sessionId).sort()), sessions);
  await page.waitForFunction((ids) => ids.every((id) => window.__lookoutDebug.bufferText(id).includes('PERF-END')), [...written], { polling: 100 });
  result.historyReattachMs = round(performance.now() - started);
  result.quitMs = await quit();
  const files = await readdir(path.join(userData, 'buffers'));
  assert.equal(files.filter((file) => file.endsWith('.vt')).length, total);
  for (const id of written) assert.ok((await readFile(path.join(userData, 'buffers', id + '.vt'), 'utf8')).includes('PERF-END'));
  result.restore = await launch();
  await page.waitForFunction((ids) => ids.every((id) => window.__lookoutDebug.bufferText(id).includes('PERF-END')), [...written], { polling: 100 });
  result.afterRestore = await metrics();
  if (values['verify-package']) await verifyPackage();
  result.finalQuitMs = await quit();
  assert.deepEqual(issues, []);
  console.log(JSON.stringify(result));
} finally {
  if (app) await app.close().catch(() => {});
  const actual = await realpath(userData);
  if (path.dirname(actual) === temp && path.basename(actual).startsWith('lookout-perf-')) {
    await rm(actual, { recursive: true, force: true, maxRetries: 6, retryDelay: 250 });
  }
}
