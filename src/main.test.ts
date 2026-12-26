import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BootstrapPayload, WindowAction } from './shared/ipc';
import { createDefaultSettings } from './shared/settings-defaults';

const { host, start, adopt, showStoppedShell, render } = vi.hoisted(() => ({
  host: { onConnected: (_reconnect: boolean) => {}, list: vi.fn() },
  start: vi.fn().mockResolvedValue(undefined),
  adopt: vi.fn().mockResolvedValue('attached'),
  showStoppedShell: vi.fn(),
  render: vi.fn(),
}));
vi.mock('react-dom/client', () => ({ createRoot: () => ({ render }) }));
vi.mock('./App', () => ({ default: () => null }));
vi.mock('./terminal/terminal-manager', () => ({ terminals: { init: vi.fn(), host, start, adopt, showStoppedShell } }));
vi.mock('./state/window-effects', () => ({ installWindowEffects: vi.fn() }));

function fixture(resume: Pick<BootstrapPayload, 'resumeGeneration' | 'transferredSessions' | 'movedPaneIds'> = {}) {
  const payload = {
    window: {
      tabs: [{ id: 'tab', focusedPaneId: 'pane', panes: { pane: { id: 'pane', profileId: 'cmd' } } }],
    },
    settings: createDefaultSettings(), settingsRevision: 0, settingsWarnings: [], restoredPaneIds: [],
    pendingActions: [] as WindowAction[], notices: [], homeDir: 'C:/test', ...resume,
  };
  const bridge = {
    bootstrap: vi.fn(async () => payload),
    finishResume: vi.fn<(generation: number) => Promise<WindowAction[]>>().mockResolvedValue([]),
    getUpdateState: async () => ({ phase: 'idle' }),
    onAction: vi.fn<(listener: (action: WindowAction) => void) => void>(),
    onSettings: vi.fn(), onWorkspaces: vi.fn(), onRecentDirectories: vi.fn(), onWindowFlags: vi.fn(),
    onCloseRequested: vi.fn<(listener: () => void) => void>(), closeConfirmed: vi.fn(), saveWindow: vi.fn(), onUpdateState: vi.fn(),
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
  it('replays only newer settings changes sent during bootstrap before initializing terminals', async () => {
    const { bridge, payload } = fixture();
    payload.settingsRevision = 3;
    bridge.bootstrap.mockImplementationOnce(async () => {
      const notify = bridge.onSettings.mock.calls[0][0];
      notify({ revision: 2, delta: { gitStatus: false }, warnings: [] });
      const edit = { op: 'insert', index: 0, profile: { id: 'new', name: 'New', commandline: 'cmd' } };
      notify({ revision: 4, delta: { profileEdit: edit }, warnings: [] });
      notify({ revision: 4, delta: { profileEdit: edit }, warnings: [] });
      host.onConnected(false);
      return payload;
    });
    await import('./main');
    const { getState } = await import('./state/store');
    const { terminals } = await import('./terminal/terminal-manager');
    expect(getState().settingsRevision).toBe(4);
    expect(getState().settings.gitStatus).toBe(true);
    expect(getState().settings.profiles.map((profile) => profile.id)).toEqual(['new', 'pwsh', 'windows-powershell', 'cmd']);
    expect(terminals.init).toHaveBeenCalledWith(expect.objectContaining({ settings: getState().settings }));
  });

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
    expect(bridge.finishResume).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('accepts a port delivered before the bootstrap response', async () => {
    const { bridge, payload } = fixture();
    bridge.bootstrap.mockImplementationOnce(async () => {
      host.onConnected(false);
      return payload;
    });
    await import('./main');
    expect(render).toHaveBeenCalledOnce();
    expect(start).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps the layout in main if closed before receiving the bootstrap snapshot', async () => {
    const { bridge } = fixture();
    bridge.bootstrap.mockImplementationOnce(async () => {
      bridge.onCloseRequested.mock.calls[0][0]();
      throw new Error('closed');
    });
    await import('./main');
    expect(bridge.closeConfirmed).toHaveBeenCalledOnce();
    expect(bridge.saveWindow).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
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
    expect(bridge.finishResume).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
  });

  it('leaves the transfer and actions available for Retry on a listing timeout', async () => {
    const { bridge } = fixture({ resumeGeneration: 0, transferredSessions: { pane: null } });
    host.list.mockRejectedValueOnce(new Error('timeout'));
    await import('./main');
    const { getState } = await import('./state/store');
    expect(getState().bootError).toBe('timeout');
    expect(render).toHaveBeenCalledOnce();
    expect(bridge.finishResume).not.toHaveBeenCalled();
    expect(showStoppedShell).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
  });

  it('reclaims a stopped transfer before taking queued actions, including generation zero', async () => {
    const { bridge } = fixture({ resumeGeneration: 0, transferredSessions: { pane: null } });
    host.list.mockResolvedValueOnce([]);
    bridge.finishResume.mockImplementationOnce(async () => {
      bridge.onAction.mock.calls[0][0]({ type: 'open-settings', section: 'later' });
      return [{ type: 'open-settings', section: 'initial' }];
    });
    await import('./main');
    const { getState } = await import('./state/store');
    expect(bridge.finishResume).toHaveBeenCalledExactlyOnceWith(0);
    expect(showStoppedShell).toHaveBeenCalledOnce();
    expect(showStoppedShell).toHaveBeenCalledBefore(bridge.finishResume);
    expect(getState().ui.settingsSection).toBe('later');
    expect(start).not.toHaveBeenCalled();
  });

  it('keeps a moved shell stopped across later reloads', async () => {
    const { bridge } = fixture({ resumeGeneration: 2, movedPaneIds: ['pane'] });
    host.list.mockResolvedValueOnce([]);
    await import('./main');
    expect(showStoppedShell).toHaveBeenCalledOnce();
    expect(bridge.finishResume).toHaveBeenCalledExactlyOnceWith(2);
    expect(start).not.toHaveBeenCalled();
  });

  it('reattaches the current session after an explicit restart of a moved pane', async () => {
    const { bridge } = fixture({ resumeGeneration: 3, movedPaneIds: ['pane'] });
    const session = { paneId: 'pane', sessionId: 'replacement', kind: 'shell' };
    host.list.mockResolvedValueOnce([session]);
    await import('./main');
    expect(adopt).toHaveBeenCalledExactlyOnceWith('pane', 'replacement', expect.anything(), session);
    expect(adopt).toHaveBeenCalledBefore(bridge.finishResume);
    expect(showStoppedShell).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
  });
});
