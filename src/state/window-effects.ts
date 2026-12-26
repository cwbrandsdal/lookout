import type { LookoutBridge, TaskbarProgress } from '../shared/ipc';
import { requiresRestart, snapshotWindow, tabTitle } from './actions';
import { findTabOfPane, getState, gitKey, selectActiveTab, setState, useApp, type AppState } from './store';

type Bridge = Pick<LookoutBridge, 'saveWindow' | 'setTitle' | 'setProgress' | 'gitWatch' | 'gitUnwatch' | 'onGit'>;

const priority = { none: 0, normal: 1, paused: 2, indeterminate: 3, error: 4 };

function taskbarProgress(runtime: AppState['runtime']): TaskbarProgress {
  let mode: TaskbarProgress['mode'] = 'none';
  let value = 0;
  for (const id in runtime) {
    const progress = runtime[id].progress;
    if (!progress) continue;
    const next = progress.state === 2 ? 'error' : progress.state === 3 ? 'indeterminate' : progress.state === 4 ? 'paused' : 'normal';
    if (priority[next] > priority[mode]) {
      mode = next;
      value = progress.value / 100;
      if (mode === 'error') break;
    }
  }
  return { mode, value };
}

/** Sync the OS window, persistence and Git from the latest state, never from intermediate OSC events. */
export function installWindowEffects(bridge: Bridge): () => void {
  let saveTimer: ReturnType<typeof setTimeout> | undefined;
  let statusTimer: ReturnType<typeof setTimeout> | undefined;
  let gitTimer: ReturnType<typeof setTimeout> | undefined;
  let publishTimer: ReturnType<typeof setTimeout> | undefined;
  const updates = new Map<string, AppState['git'][string]>();
  const watched = new Map<string, string>();

  const save = () => {
    saveTimer = undefined;
    bridge.saveWindow(snapshotWindow());
  };
  const scheduleSave = () => {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(save, 150);
  };

  const offGit = bridge.onGit((cwd, status) => {
    const key = gitKey(cwd);
    if (!watched.has(key)) return;
    updates.set(key, status);
    // One shared repository can publish dozens of cwd updates in a burst.
    // Copy the status map and notify subscribers just once per frame.
    publishTimer ??= setTimeout(() => {
      publishTimer = undefined;
      const { git, settings } = getState();
      let next = git;
      for (const [folder, value] of updates) {
        if (!settings.gitStatus || !watched.has(folder) || git[folder] === value) continue;
        if (next === git) next = { ...git };
        next[folder] = value;
      }
      updates.clear();
      if (next !== git) setState({ git: next });
    }, 16);
  });

  const syncGit = () => {
    gitTimer = undefined;
    const { tabs, runtime, settings, git } = getState();
    const wanted = new Set<string>();
    if (settings.gitStatus) {
      for (const tab of tabs) {
        for (const id in tab.panes) {
          const pane = runtime[id];
          if (!pane?.cwd || pane.shellKind === 'ssh') continue;
          const key = gitKey(pane.cwd);
          wanted.add(key);
          if (!watched.has(key)) {
            watched.set(key, pane.cwd);
            bridge.gitWatch(pane.cwd);
          }
        }
      }
    }
    let retained = git;
    for (const [key, cwd] of watched) {
      if (wanted.has(key)) continue;
      watched.delete(key);
      updates.delete(key);
      bridge.gitUnwatch(cwd);
      if (Object.hasOwn(git, key)) {
        if (retained === git) retained = { ...git };
        delete retained[key];
      }
    }
    if (retained !== git) setState({ git: retained });
  };

  const scheduleGit = () => {
    gitTimer ??= setTimeout(syncGit, 300);
  };

  let lastProgress: TaskbarProgress | undefined;
  let lastTitle: string | undefined;
  let previousRuntime: AppState['runtime'] | undefined;
  const syncStatus = () => {
    statusTimer = undefined;
    const state = getState();
    const { runtime } = state;
    if (previousRuntime !== runtime) {
      // Closing a pane already changes the tabs array. Check only additions and
      // changed folders here, without building a string of every path per update.
      if (previousRuntime) {
        let cwdChanged = false;
        let shellChanged = false;
        let restartChanged = false;
        for (const id in runtime) {
          const prior = previousRuntime[id];
          const next = runtime[id];
          if (prior === next) continue;
          if (prior?.cwd !== next.cwd) cwdChanged = true;
          if (!restartChanged && (prior?.status !== next.status || prior?.transferred !== next.transferred)) {
            const spec = findTabOfPane(id)?.panes[id];
            restartChanged = !!spec && requiresRestart(spec, prior) !== requiresRestart(spec, next);
          }
          if (prior?.shellKind !== next.shellKind) shellChanged = true;
          if (cwdChanged && restartChanged) break;
        }
        // A stopped transfer must survive even if this renderer disappears
        // before the next debounced layout save or the final quit request.
        if (restartChanged) {
          clearTimeout(saveTimer);
          save();
        } else if (cwdChanged) scheduleSave();
        if (state.settings.gitStatus && (cwdChanged || shellChanged)) scheduleGit();
      }
      previousRuntime = runtime;
      const progress = taskbarProgress(runtime);
      if (progress.mode !== lastProgress?.mode || progress.value !== lastProgress.value) {
        lastProgress = progress;
        bridge.setProgress(progress);
      }
    }

    const tab = selectActiveTab(state);
    const title = tab ? tabTitle(tab) : '';
    if (title !== lastTitle) {
      lastTitle = title;
      bridge.setTitle(title);
    }
  };

  const unsubscribe = useApp.subscribe((state, previous) => {
    const tabsChanged = state.tabs !== previous.tabs;
    const activeChanged = state.activeTabId !== previous.activeTabId;
    if (tabsChanged || activeChanged || state.sidebarCollapsed !== previous.sidebarCollapsed || state.sidebarWidth !== previous.sidebarWidth) {
      scheduleSave();
    }
    if (state.settings.gitStatus !== previous.settings.gitStatus || (tabsChanged && state.settings.gitStatus)) scheduleGit();
    if (state.runtime !== previous.runtime || tabsChanged || activeChanged || state.settings !== previous.settings) {
      // Timers keep working in hidden terminal windows, even without animation frames.
      statusTimer ??= setTimeout(syncStatus, 16);
    }
  });

  save();
  syncStatus();
  syncGit();
  return () => {
    unsubscribe();
    offGit();
    clearTimeout(statusTimer);
    clearTimeout(saveTimer);
    clearTimeout(gitTimer);
    clearTimeout(publishTimer);
    updates.clear();
    for (const cwd of watched.values()) bridge.gitUnwatch(cwd);
  };
}
