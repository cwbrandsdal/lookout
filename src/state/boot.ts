import type { SessionInfo } from '../shared/host-protocol';
import type { SettingsUpdate } from '../shared/settings-update';
import { catchUpSettings, receiveSettings } from './settings-sync';
import { installWindowEffects } from './window-effects';
import { DEFAULT_SIDEBAR_WIDTH, findTabOfPane, getState, patchRuntime, pushToast, setState, useApp, type TabRuntime } from './store';
import {
  broadcastTargets,
  closePane,
  commandFinished,
  confirmPaste,
  confirmWindowClose,
  findProfile,
  getActiveTab,
  getKeymap,
  handleWindowAction,
  hydrateWindow,
  isPaneVisible,
  newTab,
  paneNotification,
  requestWindowClose,
  restartPane,
  runCommand,
  snapshotWindow,
} from './actions';
import { eventChord, isAltGr } from '../terminal/keymap';
import { terminals } from '../terminal/terminal-manager';

let booted = false;

export async function boot(): Promise<void> {
  if (booted) {
    return;
  }
  booted = true;

  const bridge = window.lookout;
  if (!bridge) {
    setState({ bootError: 'The Electron preload bridge is unavailable.' });
    return;
  }

  // Listeners first, so nothing sent during boot is lost.
  const queuedActions: Parameters<typeof handleWindowAction>[0][] = [];
  let actionsReady = false;
  bridge.onAction((action) => (actionsReady ? handleWindowAction(action) : queuedActions.push(action)));
  let earlySettings: SettingsUpdate[] | undefined = [];
  bridge.onSettings((update) => earlySettings ? earlySettings.push(update) : receiveSettings(update));
  bridge.onWorkspaces((workspaces) => setState({ workspaces }));
  bridge.onRecentDirectories((recentDirectories) => setState({ recentDirectories }));
  bridge.onWindowFlags((flags) => {
    setState({ flags });
    if (!flags.focused) {
      terminals.blurAll();
    } else {
      const tab = getActiveTab();
      if (tab) {
        patchRuntime(tab.focusedPaneId, { bell: false, activity: false });
      }
    }
  });
  let closePending = false;
  bridge.onCloseRequested(() => {
    if (!getState().windowId && !getState().bootError) closePending = true;
    else requestWindowClose();
  });
  bridge.onUpdateState((update) => {
    const blockedBefore = getState().update.phase === 'downloaded' ? getState().update.error : undefined;
    setState({ update });
    // "Restart to install" was held back (the administrator window is open).
    if (update.phase === 'downloaded' && update.error && update.error !== blockedBefore) {
      pushToast({ tone: 'info', title: 'Update waiting', body: update.error });
    }
  });

  // The host port can arrive before the bootstrap reply.
  const connected = new Promise<void>((resolve) => {
    terminals.host.onConnected = (isReconnect) => {
      resolve();
      if (!isReconnect || !Object.keys(getState().runtime).length) return;
      terminals.hostRestarted();
      pushToast({ tone: 'error', title: 'The terminal host restarted', body: 'Press Enter in a pane to start a new shell.' });
    };
  });
  let payload;
  try {
    payload = await bridge.bootstrap();
  } catch (error) {
    setState({ bootError: error instanceof Error ? error.message : String(error) });
    if (closePending) requestWindowClose();
    return;
  }

  const tabs: TabRuntime[] = payload.window.tabs.map((tab) => ({ ...tab, zoomedPaneId: null, broadcast: false }));
  setState({
    windowId: payload.windowId,
    windowKind: payload.windowKind,
    elevated: payload.elevated,
    homeDir: payload.homeDir,
    appVersion: payload.appVersion,
    windowsBuild: payload.windowsBuild,
    settingsPath: payload.settingsPath,
    settings: payload.settings,
    settingsRevision: payload.settingsRevision,
    settingsWarnings: payload.settingsWarnings,
    workspaces: payload.workspaces,
    recentDirectories: payload.recentDirectories,
    restoredPaneIds: new Set(payload.restoredPaneIds),
    // The drop-down terminal starts with the slim rail: it is about the terminal.
    sidebarCollapsed: payload.window.sidebarCollapsed ?? payload.windowKind === 'quake',
    sidebarWidth: payload.window.sidebarWidth ?? DEFAULT_SIDEBAR_WIDTH,
    tabs,
    activeTabId: payload.window.activeTabId && tabs.some((tab) => tab.id === payload.window.activeTabId) ? payload.window.activeTabId : (tabs[0]?.id ?? null),
  });

  if (closePending) requestWindowClose();
  for (const update of earlySettings) {
    if ('delta' in update && update.revision > getState().settingsRevision + 1) {
      try {
        await catchUpSettings(update.revision);
      } catch {
        setState({ bootError: 'Could not refresh settings during startup.' });
        return;
      }
    }
    receiveSettings(update);
  }
  earlySettings = undefined;
  terminals.init({
    settings: getState().settings,
    windowsBuild: payload.windowsBuild,
    hooks: {
      closePane: (paneId) => closePane(paneId, { force: true }),
      restartPane: (paneId) => restartPane(paneId),
      confirmPaste,
      broadcastTargets,
      isPaneVisible,
      notify: paneNotification,
      openContextMenu: (paneId, x, y) => window.dispatchEvent(new CustomEvent('lookout:pane-menu', { detail: { paneId, x, y } })),
      onCommandFinished: commandFinished,
      showLinkHint: (text, x, y) => window.dispatchEvent(new CustomEvent('lookout:link-hint', { detail: { text, x, y } })),
    },
  });

  useApp.subscribe((state, previous) => {
    if (state.settings === previous.settings) return;
    terminals.applySettings(state.settings, (paneId) => {
      const tab = findTabOfPane(paneId);
      return tab ? findProfile(tab.panes[paneId].profileId) : undefined;
    });
  });

  // Keep transfer ownership and queued actions in main until this renderer
  // has successfully reclaimed its sessions. Retry can then list them again.
  const live = new Map<string, SessionInfo>();
  let pendingActions = payload.pendingActions;
  if (payload.resumeGeneration !== undefined) {
    try {
      for (const session of await terminals.host.list()) {
        if (session.paneId) live.set(session.paneId, session);
      }
      const moved = { ...payload.transferredSessions };
      for (const id of payload.movedPaneIds ?? []) moved[id] = live.get(id)?.sessionId ?? null;
      await hydrateWindow(tabs, live, moved);
      pendingActions = await bridge.finishResume(payload.resumeGeneration);
    } catch (error) {
      // A timeout does not mean the user's original shells have gone away.
      setState({ bootError: error instanceof Error ? error.message : String(error) });
      return;
    }
  } else if (tabs.length) {
    await hydrateWindow(tabs, live);
  }

  installKeyboard();
  const stopEffects = installWindowEffects(bridge);
  window.addEventListener('pagehide', stopEffects, { once: true });
  window.addEventListener('beforeunload', () => bridge.saveWindow(snapshotWindow()));

  // Read-only debug handle for automated UI tests (the renderer is sandboxed).
  Object.assign(window, {
    __lookoutDebug: {
      state: getState,
      bufferText: (paneId: string) => terminals.bufferText(paneId),
      info: (paneId: string) => terminals.debugInfo(paneId),
      run: (command: Parameters<typeof runCommand>[0], args?: Parameters<typeof runCommand>[1]) => runCommand(command, args),
    },
  });

  setState({ ready: true });
  actionsReady = true;
  for (const action of [...pendingActions, ...queuedActions.splice(0)]) {
    handleWindowAction(action);
  }

  if (!getState().tabs.length) {
    // The last resumed session may have exited gracefully while the
    // finishResume reply was in flight. Don't open a replacement shell.
    if (tabs.length && payload.windowKind !== 'quake') {
      bridge.saveWindow(snapshotWindow());
      confirmWindowClose();
      return;
    }
    newTab();
  }

  if (payload.notices.length) {
    // First run: one calm summary instead of a toast per imported/skipped item.
    const isSkip = (line: string) => /skipp|unsupported|not installed/i.test(line);
    const skipped = payload.notices.filter(isSkip).length;
    const details = payload.notices.filter((line) => !isSkip(line) && !/^Terminal font:/i.test(line)).slice(0, 4);
    if (skipped) {
      details.push(`${skipped} Windows Terminal profile${skipped === 1 ? ' was' : 's were'} skipped (not available on this PC).`);
    }
    pushToast({ tone: 'success', title: 'Lookout is set up', body: details.join('\n') || undefined, timeoutMs: 12000 });
  }
  const { settingsWarnings } = getState();
  if (settingsWarnings.length) {
    pushToast({ tone: 'error', title: 'Some settings were ignored', body: settingsWarnings.slice(0, 3).join('\n'), timeoutMs: 10000 });
  }

  void bridge.getUpdateState().then((update) => setState({ update }));

  // One-time hint for the spatial pane controls.
  try {
    if (!localStorage.getItem('lookout.tip.paneAnchors')) {
      localStorage.setItem('lookout.tip.paneAnchors', '1');
      window.setTimeout(() => {
        pushToast({
          tone: 'info',
          title: 'Split where you look',
          body: 'Move to any edge of a terminal and click + to open a pane on that side (right-click it to pick a profile).\nDrag a pane by its header to dock it, swap it, or move it to another tab or window.',
          timeoutMs: 14000,
        });
      }, 2500);
    }
  } catch {
    // Storage unavailable: skip the tip.
  }

  // Tell main what the key left of 1 types here, so Win+` works on every layout.
  const keyboard = (navigator as Navigator & { keyboard?: { getLayoutMap(): Promise<Map<string, string>> } }).keyboard;
  void keyboard
    ?.getLayoutMap()
    .then((layout) => {
      const key = layout.get('Backquote');
      if (key) {
        bridge.reportKeyboardLayout(key);
      }
    })
    .catch(() => undefined);

  // HostClient drains any queued shell launches before onConnected. Let
  // ConPTY start in parallel with React layout and WebGL initialization.
  return connected;
}

// ---------------------------------------------------------------------------
// Keyboard
// ---------------------------------------------------------------------------

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) {
    return false;
  }
  if (target.classList.contains('xterm-helper-textarea')) {
    return false;
  }
  return target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName);
}

const ALWAYS_GLOBAL = new Set(['commandPalette', 'openSettings', 'newTab', 'newWindow', 'nextTab', 'prevTab', 'switchToTab', 'toggleSidebar', 'toggleFullscreen', 'toggleDevTools']);

function installKeyboard(): void {
  window.addEventListener(
    'keydown',
    (event) => {
      if (event.defaultPrevented || event.isComposing || event.key === 'Process') {
        return;
      }
      // Settings is recording a shortcut: let the recorder have every key.
      if (document.documentElement.hasAttribute('data-lookout-recording')) {
        return;
      }
      // Nothing focused (e.g. the instant after a dialog closed): typing belongs to the
      // terminal. Focusing now routes this key's character into it instead of losing it.
      const uiNow = getState().ui;
      if ((event.target === document.body || event.target === document.documentElement) && !uiNow.palette && !uiNow.dialog && !uiNow.contextMenu && !uiNow.settingsOpen) {
        const tab = getActiveTab();
        if (tab) {
          terminals.focus(tab.focusedPaneId);
        }
      }
      // AltGr characters (@ { [ ] } \ $ € on Nordic layouts) must always reach the shell.
      if (isAltGr(event)) {
        return;
      }

      const chord = eventChord(event);
      if (!chord) {
        return;
      }

      const binding = getKeymap().get(chord);
      if (!binding) {
        return;
      }

      const { ui } = getState();
      const editable = isEditableTarget(event.target);
      const overlayOpen = Boolean(ui.palette || ui.dialog || ui.settingsOpen || ui.contextMenu);
      if ((editable || overlayOpen) && !ALWAYS_GLOBAL.has(binding.command)) {
        return;
      }

      if (runCommand(binding.command, binding.args)) {
        event.preventDefault();
        event.stopPropagation();
      }
    },
    true,
  );

  window.addEventListener('blur', () => terminals.blurAll());
}
