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
    tabs: { type: 'string', default: '8' },
    panes: { type: 'string', default: '1' },
    lines: { type: 'string', default: '4000' },
    cycles: { type: 'string', default: '3' },
    gpu: { type: 'string', default: 'auto' },
    idle: { type: 'string', default: '0' },
    soak: { type: 'string', default: '0' },
  },
});
const root = path.resolve(values.root ?? path.join(path.dirname(fileURLToPath(import.meta.url)), '..'));
const tabs = Number(values.tabs);
const panes = Number(values.panes);
const lines = Number(values.lines);
const cycles = Number(values.cycles);
const idle = Number(values.idle);
const soak = Number(values.soak);
assert.ok([tabs, panes, lines, cycles, idle, soak].every(Number.isSafeInteger));
assert.ok(tabs > 0 && panes > 0 && panes <= 8 && tabs * panes <= 128);
assert.ok(lines > 0 && lines <= 200_000 && cycles > 0 && idle >= 0 && soak >= 0);
assert.ok(['auto', 'off'].includes(values.gpu));
const total = tabs * panes;
const temp = await realpath(os.tmpdir());
const userData = await mkdtemp(path.join(temp, 'lookout-perf-'));
const env = { ...process.env, LOOKOUT_TEST: '1', LOOKOUT_USER_DATA_DIR: userData };
for (const name of ['ELECTRON_RUN_AS_NODE', 'LOOKOUT_TEST_ELEVATED', 'LOOKOUT_TEST_USER_INSTANCE_DIR',
  'LOOKOUT_TEST_HANDOFF', 'VITE_DEV_SERVER_URL', 'LOOKOUT_DEVTOOLS']) {
  delete env[name];
}
const round = (n) => Math.round(n * 100) / 100;
const result = { tabs, panes, lines, cycles, gpu: values.gpu, idle, outputMs: [], tabSwitchMs: [], promptMs: [] };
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
}

async function metrics() {
  return app.evaluate(({ app: current }) => {
    const list = current.getAppMetrics();
    return {
      privateMiB: Math.round(list.reduce((sum, p) => sum + p.memory.privateBytes, 0) / 1024),
      cpuMs: Math.round(list.reduce((sum, p) => sum + p.cpu.cumulativeCPUUsage, 0) * 1000),
      processes: list.length,
    };
  });
}

async function launch() {
  const start = performance.now();
  app = await electron.launch({
    executablePath: path.join(root, 'node_modules', 'electron', 'dist', 'electron.exe'),
    args: [root], cwd: root, env, timeout: 60_000,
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

async function cycle(index) {
  const ms = await page.evaluate(async () => {
    const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));
    await frame();
    const start = performance.now();
    window.__lookoutDebug.run('nextTab');
    await frame();
    await frame();
    return performance.now() - start;
  });
  result.tabSwitchMs.push(round(ms));
  const { ms: promptMs } = await command('echo PING-' + index);
  result.promptMs.push(promptMs);
  const output = await command('type output.txt');
  result.outputMs.push(output.ms);
  const verified = await page.evaluate(({ id, lines }) => {
    const debug = window.__lookoutDebug;
    const text = debug.bufferText(id);
    if (!text.includes('PERF-END')) return false;
    if (debug.info(id).cols < 62 || lines > 9500) return true;
    const last = Array.from(text.matchAll(/job (\d{6})  INFO/g)).slice(-lines);
    return last.length === lines && last.every((match, i) => Number(match[1]) === i);
  }, { id: output.paneId, lines });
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
  const written = new Set();
  for (let i = 0; i < cycles; i++) written.add(await cycle(i));
  if (soak) {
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
      const data = { seconds: round((performance.now() - begin) / 1000), heapMiB: round(usedSize / 2 ** 20),
        nodes, jsEventListeners, ...await metrics() };
      result.samples.push(data);
      console.error(JSON.stringify(data));
    };
    await sample();
    let nextSample = 60_000;
    while (performance.now() - begin < soak * 1000) {
      written.add(await cycle(result.outputMs.length));
      await page.waitForTimeout(5000);
      if (performance.now() - begin >= nextSample) {
        await sample();
        nextSample += 60_000;
      }
    }
    await sample();
    await cdp.detach();
  }
  result.afterOutput = await metrics();
  const sessions = await page.evaluate(() => Object.values(window.__lookoutDebug.state().runtime).map((pane) => pane.sessionId).sort());
  const started = performance.now();
  await page.reload();
  await page.waitForFunction((count) => {
    const debug = window.__lookoutDebug;
    return debug?.state().ready && Object.values(debug.state().runtime).filter((p) => p.status === 'running').length === count;
  }, total);
  result.reattachMs = round(performance.now() - started);
  assert.deepEqual(await page.evaluate(() => Object.values(window.__lookoutDebug.state().runtime).map((pane) => pane.sessionId).sort()), sessions);
  await page.waitForFunction((ids) => ids.every((id) => window.__lookoutDebug.bufferText(id).includes('PERF-END')), [...written], { polling: 100 });
  result.quitMs = await quit();
  const files = await readdir(path.join(userData, 'buffers'));
  assert.equal(files.filter((file) => file.endsWith('.vt')).length, total);
  for (const id of written) assert.ok((await readFile(path.join(userData, 'buffers', id + '.vt'), 'utf8')).includes('PERF-END'));
  result.restore = await launch();
  await page.waitForFunction((ids) => ids.every((id) => window.__lookoutDebug.bufferText(id).includes('PERF-END')), [...written], { polling: 100 });
  result.afterRestore = await metrics();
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
