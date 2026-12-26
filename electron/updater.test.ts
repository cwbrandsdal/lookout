import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ appListeners: [] as Array<[string, () => void]> }));

vi.mock('electron', () => ({
  app: {
    isPackaged: false,
    getVersion: () => '0.0.0-test',
    on: (event: string, listener: () => void) => mocks.appListeners.push([event, listener]),
  },
}));
import { createUpdater as create, normalizeReleaseNotes, type AppUpdateState, type UpdaterOptions } from './updater';

function mockProvider() {
  return Object.assign(new EventEmitter(), {
    autoDownload: false,
    autoInstallOnAppQuit: false,
    checkForUpdates: vi.fn(async () => null),
    downloadUpdate: vi.fn(async () => []),
    quitAndInstall: vi.fn(),
  });
}

let provider: ReturnType<typeof mockProvider>;
const load = vi.fn(() => provider as unknown as import('electron-updater').AppUpdater);
const createUpdater = (options: UpdaterOptions) => create(options, load);

beforeEach(() => {
  vi.useFakeTimers();
  provider = mockProvider();
  load.mockClear();
  mocks.appListeners.length = 0;
});

function emitApp(event: string): void {
  for (const [name, listener] of mocks.appListeners) {
    if (name === event) listener();
  }
}

afterEach(() => {
  vi.useRealTimers();
});

describe('createUpdater', () => {
  it('is inert in unpackaged builds', async () => {
    const states: AppUpdateState[] = [];
    const instance = createUpdater({ onState: (state) => states.push(state) });
    expect(instance.getState()).toMatchObject({ phase: 'unsupported', currentVersion: '0.0.0-test' });
    await instance.check();
    vi.advanceTimersByTime(24 * 60 * 60 * 1000);
    expect(provider.checkForUpdates).not.toHaveBeenCalled();
    instance.dispose();
  });

  it('auto-downloads, installs on quit, checks after 10 s and every 6 h', async () => {
    const states: AppUpdateState[] = [];
    const instance = createUpdater({ onState: (state) => states.push(state), isPackaged: true, currentVersion: '1.0.0' });
    expect(load).not.toHaveBeenCalled();
    vi.advanceTimersByTime(9_999);
    expect(load).not.toHaveBeenCalled();
    expect(provider.checkForUpdates).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(provider.autoDownload).toBe(true);
    expect(provider.autoInstallOnAppQuit).toBe(true);
    expect(provider.checkForUpdates).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(6 * 60 * 60 * 1000);
    expect(provider.checkForUpdates).toHaveBeenCalledTimes(2);
    expect(load).toHaveBeenCalledTimes(1);

    provider.emit('checking-for-update');
    provider.emit('update-available', { version: '1.1.0', releaseNotes: [{ note: ' A ' }, { note: 'B' }] });
    provider.emit('download-progress', { percent: 50, bytesPerSecond: 1, transferred: 5, total: 10 });
    expect(instance.getState()).toMatchObject({ phase: 'downloading', availableVersion: '1.1.0', percent: 50, releaseNotes: 'A\n\nB' });

    // No restart is ever triggered on its own.
    provider.emit('update-downloaded', { version: '1.1.0', downloadedFile: 'C:\\x.exe' });
    expect(instance.getState()).toMatchObject({ phase: 'downloaded', percent: 100, downloadedFile: 'C:\\x.exe' });
    await instance.check();
    expect(provider.checkForUpdates).toHaveBeenCalledTimes(2);
    vi.runOnlyPendingTimers();
    expect(provider.quitAndInstall).not.toHaveBeenCalled();
    expect(states.map((state) => state.phase)).toEqual(['checking', 'available', 'downloading', 'downloaded']);

    // Explicit install only.
    instance.install();
    vi.runOnlyPendingTimers();
    expect(provider.quitAndInstall).toHaveBeenCalledWith(false, true);
    instance.dispose();
  });

  it('reports errors and only downloads when an update is available', async () => {
    const instance = createUpdater({ onState: () => undefined, isPackaged: true, currentVersion: '1.0.0' });
    load.mockImplementationOnce(() => { throw new Error('unavailable'); });
    expect(await instance.check()).toMatchObject({ phase: 'error', error: 'unavailable' });
    provider.checkForUpdates.mockRejectedValueOnce(new Error('offline'));
    expect(await instance.check()).toMatchObject({ phase: 'error', error: 'offline' });

    provider.emit('update-not-available');
    await instance.download();
    expect(provider.downloadUpdate).not.toHaveBeenCalled();
    provider.emit('update-available', { version: '2.0.0' });
    await instance.download();
    expect(provider.downloadUpdate).toHaveBeenCalledTimes(1);
    instance.install();
    expect(provider.quitAndInstall).not.toHaveBeenCalled();
    instance.dispose();
  });

  it('can be turned off with a reason (the administrator window)', async () => {
    const instance = createUpdater({ onState: () => undefined, isPackaged: true, disabledReason: 'Updates install from the normal Lookout window.' });
    expect(instance.getState()).toMatchObject({ phase: 'unsupported', error: 'Updates install from the normal Lookout window.' });
    await instance.check();
    vi.advanceTimersByTime(24 * 60 * 60 * 1000);
    expect(provider.checkForUpdates).not.toHaveBeenCalled();
    expect(mocks.appListeners).toEqual([]);
    instance.dispose();
  });

  it('never loads the provider when disposed before the first check', async () => {
    const instance = createUpdater({ isPackaged: true, onState: () => {} });
    instance.dispose();
    await instance.check();
    vi.advanceTimersByTime(60_000);
    expect(load).not.toHaveBeenCalled();
  });

  it('holds an update back while something blocks the install', async () => {
    let blocker: string | undefined = 'Close the administrator window first.';
    const states: AppUpdateState[] = [];
    const instance = createUpdater({ onState: (state) => states.push(state), isPackaged: true, currentVersion: '1.0.0', installBlocker: () => blocker });
    await instance.check();
    provider.emit('update-downloaded', { version: '1.1.0' });

    instance.install();
    vi.runOnlyPendingTimers();
    expect(provider.quitAndInstall).not.toHaveBeenCalled();
    expect(instance.getState()).toMatchObject({ phase: 'downloaded', error: 'Close the administrator window first.' });
    emitApp('will-quit');
    expect(provider.autoInstallOnAppQuit).toBe(false);

    blocker = undefined;
    emitApp('will-quit');
    expect(provider.autoInstallOnAppQuit).toBe(true);
    instance.install();
    vi.runOnlyPendingTimers();
    expect(provider.quitAndInstall).toHaveBeenCalledWith(false, true);
    instance.dispose();
  });

  it('normalizes release notes', () => {
    expect(normalizeReleaseNotes(null)).toBeUndefined();
    expect(normalizeReleaseNotes('x')).toBe('x');
    expect(normalizeReleaseNotes([{ note: '' }, { note: null }])).toBeUndefined();
  });
});
