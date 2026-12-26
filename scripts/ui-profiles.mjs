// Real scroll anchoring, pointer and keyboard regressions at the profile windowing threshold.
// Build first. LOOKOUT_EXE optionally points to a local packaged Lookout.exe.
import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { _electron as electron } from 'playwright-core';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const temp = await realpath(os.tmpdir());
const dir = await mkdtemp(path.join(temp, 'lookout-ui-profiles-'));
const env = { ...process.env, LOOKOUT_TEST: '1', LOOKOUT_USER_DATA_DIR: dir };
for (const name of ['ELECTRON_RUN_AS_NODE', 'LOOKOUT_TEST_ELEVATED', 'LOOKOUT_TEST_USER_INSTANCE_DIR',
  'LOOKOUT_TEST_HANDOFF', 'VITE_DEV_SERVER_URL', 'LOOKOUT_DEVTOOLS']) delete env[name];

const profiles = Array.from({ length: 129 }, (_, i) => ({
  id: 'p' + i, name: i === 95 ? 'Zebra' : 'Host ' + i, source: i === 119 ? 'detected' : 'user',
  commandline: '%SystemRoot%\\System32\\cmd.exe /d /q', shellKind: 'cmd', startingDirectory: dir,
}));
const issues = [];
let app;
try {
  await writeFile(path.join(dir, 'settings.json'), JSON.stringify({
    version: 2, defaultProfile: 'p0', profiles, gitStatus: false,
    notifications: { enabled: false }, window: { keepRunningInTray: false },
  }));
  await writeFile(path.join(dir, 'state.json'), JSON.stringify({
    version: 2, firstRunComplete: true, windows: [], workspaces: [], closedTabs: [], recentDirectories: [],
  }));
  const packaged = process.env.LOOKOUT_EXE;
  app = await electron.launch({
    executablePath: packaged ? path.resolve(packaged) : path.join(root, 'node_modules', 'electron', 'dist', 'electron.exe'),
    args: packaged ? [] : [root], cwd: root, env, timeout: 60_000,
  });
  const page = await app.firstWindow();
  page.on('pageerror', (err) => issues.push(err.message));
  page.setDefaultTimeout(10_000);
  await page.setViewportSize({ width: 1100, height: 680 });
  await page.waitForFunction(() => window.__lookoutDebug?.state().ready && document.querySelector('.xterm'));
  const settle = () => page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  const position = async (locator) => {
    const box = await locator.boundingBox();
    assert.ok(box);
    return [Math.round(box.x + box.width / 2), Math.round(box.y + box.height / 2)];
  };

  // Keyboard scroll must not replace a type-ahead target with the row
  // Chromium moves under a stationary pointer. Wheel scrolling should.
  await page.locator('[title^="New tab with profile"]').click();
  const active = () => page.locator('.ov-menu__item.is-active').getAttribute('data-index');
  const row = page.locator('.ov-menu__item[data-index="4"]');
  const point = await position(row);
  await page.mouse.move(...point);
  await page.keyboard.press('z');
  await settle();
  assert.equal(await active(), '95');
  await page.mouse.wheel(0, -390);
  await page.waitForFunction(([x, y]) => {
    const hit = document.elementFromPoint(x, y)?.closest('[data-index]');
    return hit && hit.dataset.index !== '95' && hit.classList.contains('is-active');
  }, point);
  await page.keyboard.press('Escape');

  // Leaving and returning to exactly the same pixel must re-open Tab color.
  await page.locator('[title="Tab actions"]').click();
  const tabColor = page.locator('.ov-menu__item', { hasText: 'Tab color' });
  const colorPoint = await position(tabColor);
  await page.mouse.move(...colorPoint);
  const submenu = page.locator('.ov-menu[data-level="1"]');
  await submenu.waitFor();
  await page.mouse.move(1, 1);
  await page.keyboard.press('ArrowLeft');
  await page.keyboard.press('ArrowDown');
  await submenu.waitFor({ state: 'detached' });
  await page.mouse.move(...colorPoint);
  await submenu.waitFor();
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');

  await page.evaluate(() => window.__lookoutDebug.run('openSettings'));
  await page.locator('.settings-nav__item', { hasText: 'Profiles' }).click();
  const list = page.locator('ul[aria-label="Profiles"]');
  await list.waitFor();
  const align = async (id, action) => {
    await list.evaluate((el) => el.closest('.settings-scroll').scrollTop = el.offsetTop + 3500);
    const target = list.locator('[data-profile-id="' + id + '"] [title="' + action + '"]');
    await target.evaluate((el) => el.scrollIntoView({ block: 'center' }));
    await settle();
    return position(target);
  };
  const clickAndWait = async (xy, size) => {
    await page.mouse.click(...xy);
    await page.waitForFunction((n) => window.__lookoutDebug.state().settings.profiles.length === n, size);
    await settle();
  };
  // Do not relocate the pointer between mutations. At the threshold, an
  // unexpected scroll could delete a completely unrelated profile.
  const remove = await align('p120', 'Delete');
  await clickAndWait(remove, 128);
  await clickAndWait(remove, 127);
  const ids = await page.evaluate(() => window.__lookoutDebug.state().settings.profiles.map((p) => p.id));
  assert.deepEqual(ids, profiles.filter((_, i) => i !== 120 && i !== 121).map((p) => p.id));
  const copy = await align('p119', 'Duplicate');
  for (const size of [128, 129, 130]) await clickAndWait(copy, size);
  const copies = await page.evaluate(() => window.__lookoutDebug.state().settings.profiles.slice(120, 123).map((p) => p.name));
  assert.deepEqual(copies, Array(3).fill('Host 119 (copy)'));
  assert.deepEqual(issues, []);
  console.log('Passed profile menu input, submenu return and repeated Delete/Duplicate across 128 rows.');
} finally {
  if (app) await app.close();
  const actual = await realpath(dir);
  if (path.dirname(actual) === temp && path.basename(actual).startsWith('lookout-ui-profiles-')) {
    await rm(actual, { recursive: true, force: true, maxRetries: 6, retryDelay: 250 });
  }
}
