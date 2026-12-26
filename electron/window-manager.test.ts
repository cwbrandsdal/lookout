import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { createDefaultSettings } from '../src/shared/settings-defaults';
import { WindowManager } from './window-manager';

vi.mock('electron', () => ({
  app: { accessibilitySupportEnabled: true },
  nativeTheme: { shouldUseDarkColors: true },
  BrowserWindow: class extends EventEmitter {
    webContents = Object.assign(new EventEmitter(), {
      setWindowOpenHandler: vi.fn(),
      send: vi.fn(),
    });
    loadFile = vi.fn();
    loadURL = vi.fn();
    isDestroyed = () => false;
  },
}));
vi.mock('./paths', () => ({ paths: {} }));

function setup(isQuitting = () => false) {
  const manager = new WindowManager({
    getSettings: createDefaultSettings, isQuitting,
    onWindowClosed: vi.fn(), onRendererDetached: vi.fn(), onSpecChanged: vi.fn(),
  });
  const window = manager.create({ id: 'destination' }, [{ type: 'new-tab' }], { at: { x: 0, y: 0 } });
  window.transferredSessions = { stopped: null, live: 'original' };
  window.resuming = true;
  return { manager, window, contents: window.win.webContents };
}

describe('renderer recovery', () => {
  it('forwards screen reader support so menu and profile rows remain accessible', () => {
    const { manager, window, contents } = setup();
    Object.assign(window.win, { isMaximized: () => false, isFullScreen: () => false, isFocused: () => true });
    manager.sendFlags(window);
    expect(contents.send).toHaveBeenCalledWith('lookout:window-flags', {
      accessibilitySupport: true, maximized: false, fullscreen: false, focused: true,
    });
  });

  it('does not reveal late windows or create a new quake window after quit starts', () => {
    let quitting = false;
    const { manager, window } = setup(() => quitting);
    const show = vi.fn();
    Object.assign(window.win, { show, focus: vi.fn(), isMinimized: () => false, isVisible: () => false });
    const create = vi.fn(() => window);
    quitting = true;
    window.win.emit('ready-to-show');
    manager.reveal(window);
    manager.toggleQuake(create);
    expect(show).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
  });

  it('claims a transfer once, draining earlier actions before the final save', () => {
    const { manager, window, contents } = setup();
    manager.dispatch(window, { type: 'split-pane', direction: 'right' });
    manager.dispatch(window, { type: 'save-window' });
    expect(contents.send).not.toHaveBeenCalled();
    expect(manager.finishResume(window, 0)).toEqual([
      { type: 'new-tab' }, { type: 'split-pane', direction: 'right' }, { type: 'save-window' },
    ]);
    expect(window.rendererReady).toBe(true);
    expect(window.resuming).toBe(false);
    expect(window.transferredSessions).toBeUndefined();
    expect(window.movedPaneIds).toEqual(['stopped', 'live']);
    expect(() => manager.finishResume(window, 0)).toThrow('Window changed');
    manager.dispatch(window, { type: 'open-settings' });
    expect(contents.send).toHaveBeenCalledExactlyOnceWith('lookout:action', { type: 'open-settings' });
  });

  it.each(['did-start-navigation', 'render-process-gone'])('preserves pending work across %s', (event) => {
    const { manager, window, contents } = setup();
    contents.emit(event, { isMainFrame: true, isSameDocument: false });
    expect(window.resuming).toBe(false);
    expect(window.rendererReady).toBe(false);
    expect(window.rendererGeneration).toBe(1);
    window.resuming = true;
    expect(() => manager.finishResume(window, 0)).toThrow('Window changed');
    expect(window.transferredSessions).toEqual({ stopped: null, live: 'original' });
    expect(manager.finishResume(window, 1)).toEqual([{ type: 'new-tab' }]);
    contents.emit(event, { isMainFrame: true, isSameDocument: false });
    window.resuming = true;
    expect(manager.finishResume(window, 2)).toEqual([]);
    expect(window.movedPaneIds).toEqual(['stopped', 'live']);
  });
});
