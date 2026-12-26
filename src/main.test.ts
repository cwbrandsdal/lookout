import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WindowAction } from './shared/ipc';
import { createDefaultSettings } from './shared/settings-defaults';

const { host, start, render } = vi.hoisted(() => ({
  host: { onConnected: (_reconnect: boolean) => {}, list: vi.fn() },
  start: vi.fn().mockResolvedValue(undefined),
  render: vi.fn(),
}));
vi.mock('react-dom/client', () => ({ createRoot: () => ({ render }) }));
vi.mock('./App', () => ({ default: () => null }));
vi.mock('./terminal/terminal-manager', () => ({ terminals: { init: vi.fn(), host, start } }));
vi.mock('./state/window-effects', () => ({ installWindowEffects: vi.fn() }));

function fixture() {
  const payload = {
    window: {
      tabs: [{ id: 'tab', focusedPaneId: 'pane', panes: { pane: { id: 'pane', profileId: 'cmd' } } }],
    },
    settings: createDefaultSettings(), settingsWarnings: [], restoredPaneIds: [],
    pendingActions: [] as WindowAction[], notices: [], reconnecting: false, homeDir: 'C:/test',
  };
  const bridge = {
    bootstrap: vi.fn(async () => payload), requestHostPort: vi.fn(),
    getUpdateState: async () => ({ phase: 'idle' }),
    onAction: vi.fn<(listener: (action: WindowAction) => void) => void>(),
    onSettings: vi.fn(), onWorkspaces: vi.fn(), onRecentDirectories: vi.fn(), onWindowFlags: vi.fn(),
    onCloseRequested: vi.fn(), onUpdateState: vi.fn(),
  };
  vi.stubGlobal('window', { setTimeout, clearTimeout, addEventListener: vi.fn(), lookout: bridge });
  vi.stubGlobal('document', { getElementById: vi.fn() });
  return { bridge, payload };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.resetModules();
  vi.clearAllMocks();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('initial render', () => {
  it('queues the shell before layout and drains boot actions in order while waiting for the port', async () => {
    const { bridge, payload } = fixture();
    payload.pendingActions.push({ type: 'open-settings', section: 'initial' });
    bridge.bootstrap.mockImplementationOnce(async () => {
      bridge.onAction.mock.calls[0][0]({ type: 'open-settings', section: 'later' });
      return payload;
    });
    await import('./main');
    const { getState } = await import('./state/store');
    expect(getState().ui.settingsSection).toBe('later');
    expect(start).toHaveBeenCalledOnce();
    expect(render).not.toHaveBeenCalled();
    host.onConnected(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(render).toHaveBeenCalledOnce();
    expect(bridge.requestHostPort).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('mounts once when a slow host finally connects after the fallback', async () => {
    fixture();
    await import('./main');
    await vi.advanceTimersByTimeAsync(125);
    expect(render).toHaveBeenCalledOnce();
    host.onConnected(false);
    await vi.runAllTimersAsync();
    expect(render).toHaveBeenCalledOnce();
    expect(start).toHaveBeenCalledOnce();
  });

  it('renders a bootstrap error without waiting for a port or creating a replacement shell', async () => {
    const { bridge } = fixture();
    bridge.bootstrap.mockRejectedValueOnce(new Error('bootstrap failed'));
    await import('./main');
    const { getState } = await import('./state/store');
    expect(getState().bootError).toBe('bootstrap failed');
    expect(render).toHaveBeenCalledOnce();
    expect(bridge.requestHostPort).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
  });
});
