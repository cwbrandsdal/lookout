import { useMemo } from 'react';

import { gitKey, useApp, type AppState, type PaneRuntime, type TabRuntime } from '../state/store';

const HEADER_FIELDS = ['kind', 'title', 'commandRunning', 'commandStartedAt', 'currentCommand', 'lastCommand'] as const;
type HeaderRuntime = Pick<PaneRuntime, (typeof HEADER_FIELDS)[number]>;

interface PaneDisplay {
  runtime?: HeaderRuntime;
  cwd?: string;
  homeDir: string;
  git?: AppState['git'][string];
  profiles: AppState['settings']['profiles'];
  defaultProfile: string;
}

function sameHeader(left?: HeaderRuntime, right?: HeaderRuntime): boolean {
  if (left === right) {
    return true;
  }
  if (!left || !right) {
    return false;
  }
  return HEADER_FIELDS.every((field) => left[field] === right[field]);
}

/**
 * Pane headers, tab labels and the title bar all display the same metadata.
 * Progress and input bookkeeping can change frequently without affecting it.
 */
export function createPaneDisplaySelector(paneId?: string, fallbackCwd?: string, showGit = true) {
  let previous: PaneDisplay | undefined;
  let source: PaneRuntime | undefined;
  let key: string | undefined;
  return (state: AppState): PaneDisplay => {
    const runtime = paneId ? state.runtime[paneId] : undefined;
    const same = sameHeader(source, runtime);
    source = runtime;
    const cwd = runtime?.cwd ?? fallbackCwd;
    if (cwd !== previous?.cwd) {
      key = showGit && cwd ? gitKey(cwd) : undefined;
    }
    const git = key ? state.git[key] : undefined;
    const { profiles, defaultProfile } = state.settings;
    if (
      previous && same && previous.cwd === cwd && previous.git === git && previous.homeDir === state.homeDir &&
      previous.profiles === profiles && previous.defaultProfile === defaultProfile
    ) {
      return previous;
    }
    previous = { runtime, cwd, git, homeDir: state.homeDir, profiles, defaultProfile };
    return previous;
  };
}

export function usePaneDisplay(paneId?: string, fallbackCwd?: string, showGit = true) {
  const select = useMemo(() => createPaneDisplaySelector(paneId, fallbackCwd, showGit), [paneId, fallbackCwd, showGit]);
  return useApp(select);
}

/** Keep the list stable when focus or a divider changes inside one row. */
export function createTabListSelector() {
  let previous: AppState['tabs'] | undefined;
  let entries: { id: string; workspaceId?: string }[] = [];
  return ({ tabs }: Pick<AppState, 'tabs'>) => {
    if (previous !== tabs) {
      previous = tabs;
      if (tabs.length !== entries.length || tabs.some((tab, i) => tab.id !== entries[i].id || tab.workspaceId !== entries[i].workspaceId)) {
        entries = tabs.map(({ id, workspaceId }) => ({ id, workspaceId }));
      }
    }
    return entries;
  };
}

interface TabStatus {
  attention: Set<string>;
  bell: boolean;
  failed: boolean;
  progress: PaneRuntime['progress'];
}

/**
 * Each row observes its focused pane separately. For the other panes only the
 * glyph, alert and progress indicators matter. Reuse the previous snapshot on
 * unrelated updates, including title/command changes in an unfocused pane.
 */
export function createTabStatusSelector(paneIds: readonly string[]) {
  let previousRuntime: AppState['runtime'] | undefined;
  let status: TabStatus = { attention: new Set(), bell: false, failed: false, progress: undefined };

  return ({ runtime }: Pick<AppState, 'runtime'>): TabStatus => {
    if (previousRuntime === runtime) {
      return status;
    }
    previousRuntime = runtime;
    let { attention } = status;
    let bell = false;
    let failed = false;
    let progress: PaneRuntime['progress'];
    for (const id of paneIds) {
      const pane = runtime[id];
      const unseen = Boolean(pane?.bell || pane?.activity);
      if (unseen !== attention.has(id)) {
        // Keep the set passed to the memoized glyph stable until a dot changes.
        if (attention === status.attention) {
          attention = new Set(attention);
        }
        if (unseen) {
          attention.add(id);
        } else {
          attention.delete(id);
        }
      }
      if (pane) {
        bell ||= pane.bell;
        failed ||= pane.status === 'error';
        if (pane.progress && (!progress || pane.progress.state === 2)) {
          progress = pane.progress;
        }
      }
    }

    if (
      attention !== status.attention || bell !== status.bell || failed !== status.failed ||
      progress?.state !== status.progress?.state || progress?.value !== status.progress?.value
    ) {
      status = { attention, bell, failed, progress };
    }
    return status;
  };
}

interface TabRowState {
  tab: TabRuntime;
  paneCount: number;
  status: TabStatus;
  display: PaneDisplay;
  paneTarget: boolean;
  active: boolean;
  renaming: boolean;
}

/**
 * One subscription per tab. A reordered or closed tab can invalidate its old
 * index just before React reconciles the list, so check its identity first.
 */
export function createTabRowSelector(tabId: string, index: number, collapsed: boolean) {
  let previous: TabRowState | undefined;
  let paneCount = 0;
  let selectStatus: ReturnType<typeof createTabStatusSelector>;
  let selectDisplay: ReturnType<typeof createPaneDisplaySelector>;
  return (state: AppState): TabRowState | undefined => {
    const tab = state.tabs[index];
    if (tab?.id !== tabId) {
      return undefined;
    }
    if (previous?.tab.panes !== tab.panes) {
      const ids = Object.keys(tab.panes);
      paneCount = ids.length;
      selectStatus = createTabStatusSelector(ids);
    }
    if (previous?.tab.focusedPaneId !== tab.focusedPaneId || previous?.tab.panes !== tab.panes) {
      selectDisplay = createPaneDisplaySelector(tab.focusedPaneId, tab.panes[tab.focusedPaneId]?.cwd, !collapsed);
    }
    const display = selectDisplay(state);
    const status = selectStatus(state);
    const target = state.ui.paneDrag?.target;
    const paneTarget = target?.kind === 'tab' && target.tabId === tabId;
    const active = state.activeTabId === tabId;
    const renaming = state.ui.renamingTabId === tabId;
    if (
      previous?.tab === tab && previous.display === display && previous.status === status &&
      previous.paneTarget === paneTarget && previous.active === active && previous.renaming === renaming
    ) {
      return previous;
    }
    previous = { tab, paneCount, status, display, paneTarget, active, renaming };
    return previous;
  };
}
