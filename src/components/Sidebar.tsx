import { memo, useEffect, useMemo, useRef, useState, type DragEvent, type PointerEvent as ReactPointerEvent } from 'react';
import { BellRing, ChevronDown, Command, Download, LayoutTemplate, PanelLeftClose, PanelLeftOpen, Plus, Radio, Settings, Shield, Trash2, X } from 'lucide-react';
import { useShallow } from 'zustand/react/shallow';

import lookoutLogo from '/app-icon.png';
import { openNewTabMenu, openTabMenu, openWorkspaceMenu } from './overlays/menus';
import { CommandDuration } from './CommandDuration';
import { LayoutGlyph } from './LayoutGlyph';
import { createTabListSelector, createTabRowSelector } from './pane-selectors';
import { TAB_MIME, trackResize } from './ui-helpers';
import {
  activateTab,
  closeTab,
  deleteWorkspace,
  findProfile,
  moveTabToNewWindow,
  newTab,
  openWorkspace,
  renameTab,
  reorderTab,
  saveTabAsWorkspace,
  shortenPath,
  tabTitle,
} from '../state/actions';
import { patchUi, setState, useApp } from '../state/store';
import type { WorkspaceTemplate } from '../shared/session';

export const Sidebar = memo(function Sidebar() {
  const selectTabs = useMemo(() => createTabListSelector(), []);
  const tabs = useApp(selectTabs);
  const { collapsed, workspaces, elevated, update, paneDragging, newTabTarget } = useApp(
    useShallow((state) => ({
      collapsed: state.sidebarCollapsed,
      workspaces: state.workspaces,
      elevated: state.elevated,
      update: state.update,
      // Offer "new tab" only when the dragged pane shares its tab with others.
      paneDragging: Boolean(
        state.ui.paneDrag && Object.keys(state.tabs.find((entry) => state.ui.paneDrag!.paneId in entry.panes)?.panes ?? {}).length > 1,
      ),
      newTabTarget: state.ui.paneDrag?.target?.kind === 'newTab',
    })),
  );
  const [dropBefore, setDropBefore] = useState<string | null | undefined>(undefined);
  const [workspacesOpen, setWorkspacesOpen] = useState(true);
  const openWorkspaceIds = useMemo(() => new Set(tabs.map((tab) => tab.workspaceId).filter(Boolean)), [tabs]);

  return (
    <aside className="sidebar">
      <header className="sidebar__head drag">
        <img alt="" className="sidebar__logo" src={lookoutLogo} />
        {!collapsed ? <span className="sidebar__wordmark">Lookout</span> : null}
        {elevated && !collapsed ? (
          <span className="sidebar__admin" title="This window runs as administrator">
            <Shield size={11} /> Admin
          </span>
        ) : null}
        {!collapsed ? (
          <div className="sidebar__new no-drag">
            <button className="icon-btn" onClick={() => newTab()} title="New tab (Ctrl+Shift+T)" type="button">
              <Plus size={15} />
            </button>
            <button
              className="icon-btn icon-btn--sm"
              onClick={(event) => {
                const rect = event.currentTarget.getBoundingClientRect();
                openNewTabMenu(rect.left, rect.bottom + 4);
              }}
              title="New tab with profile (Ctrl+Shift+Space)"
              type="button"
            >
              <ChevronDown size={12} />
            </button>
          </div>
        ) : null}
      </header>

      <div
        className="sidebar__tabs"
        onDragLeave={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget as Node)) {
            setDropBefore(undefined);
          }
        }}
        onDragOver={(event) => {
          if (event.dataTransfer.types.includes(TAB_MIME) && event.target === event.currentTarget) {
            event.preventDefault();
            setDropBefore(null);
          }
        }}
        onDrop={(event) => {
          const tabId = event.dataTransfer.getData(TAB_MIME);
          if (tabId) {
            event.preventDefault();
            reorderTab(tabId, null);
          }
          setDropBefore(undefined);
        }}
        role="tablist"
      >
        {tabs.map((tab, index) => (
          <TabRow
            collapsed={collapsed}
            dropIndicator={dropBefore === tab.id}
            index={index}
            key={tab.id}
            onDropBefore={setDropBefore}
            tabId={tab.id}
          />
        ))}
        {dropBefore === null ? <div className="tabrow__drop-end" /> : null}
        {paneDragging && !collapsed ? (
          <div className={`tabrow-drop-new ${newTabTarget ? 'is-target' : ''}`}>
            <Plus size={12} /> Drop here for a new tab
          </div>
        ) : null}
        {collapsed ? (
          <button className="icon-btn sidebar__rail-new" onClick={() => newTab()} title="New tab (Ctrl+Shift+T)" type="button">
            <Plus size={15} />
          </button>
        ) : null}
      </div>

      {!collapsed ? (
        <section className="sidebar__section">
          <header className="sidebar__section-head">
            <button className="sidebar__section-toggle" onClick={() => setWorkspacesOpen((open) => !open)} type="button">
              <ChevronDown className={workspacesOpen ? '' : 'is-collapsed'} size={11} />
              Workspaces
            </button>
            <button className="icon-btn icon-btn--sm" onClick={() => saveTabAsWorkspace()} title="Save current tab as a workspace" type="button">
              <Plus size={12} />
            </button>
          </header>
          {workspacesOpen ? (
            <div className="sidebar__workspaces">
              {workspaces.length ? (
                workspaces.map((workspace) => (
                  <WorkspaceRow
                    elevated={elevated}
                    key={workspace.id}
                    open={openWorkspaceIds.has(workspace.id)}
                    workspace={workspace}
                  />
                ))
              ) : (
                <p className="sidebar__hint">Save a tab’s panes, folders and commands as a workspace to reopen it in one click.</p>
              )}
            </div>
          ) : null}
        </section>
      ) : null}

      <footer className="sidebar__foot">
        <button className="icon-btn" onClick={() => patchUi({ settingsOpen: !useApp.getState().ui.settingsOpen })} title="Settings (Ctrl+,)" type="button">
          <Settings size={14} />
        </button>
        {!collapsed ? (
          <button className="sidebar__palette" onClick={() => patchUi({ palette: { mode: 'all', query: '' } })} title="Command palette (Ctrl+Shift+P)" type="button">
            <Command size={12} />
            <span>Search tabs, commands…</span>
          </button>
        ) : null}
        {update.phase === 'downloaded' ? (
          <button className="sidebar__update" onClick={() => window.lookout.installUpdate()} title={update.error ?? `Restart to install ${update.availableVersion ?? ''}`} type="button">
            <Download size={12} />
            {!collapsed ? <span>Update</span> : null}
          </button>
        ) : null}
        <button
          className="icon-btn"
          onClick={() => setState((state) => ({ sidebarCollapsed: !state.sidebarCollapsed }))}
          title={collapsed ? 'Expand sidebar (Ctrl+Shift+B)' : 'Collapse sidebar (Ctrl+Shift+B)'}
          type="button"
        >
          {collapsed ? <PanelLeftOpen size={14} /> : <PanelLeftClose size={14} />}
        </button>
      </footer>

      {!collapsed ? <SidebarResizer /> : null}
    </aside>
  );
});

const WorkspaceRow = memo(function WorkspaceRow({ workspace, elevated, open }: { workspace: WorkspaceTemplate; elevated: boolean; open: boolean }) {
  return (
    <div
      className="workspace-row"
      data-workspace-id={workspace.id}
      onContextMenu={(event) => {
        event.preventDefault();
        openWorkspaceMenu(workspace.id, event.clientX, event.clientY);
      }}
    >
      <button className="workspace-row__main" onClick={() => openWorkspace(workspace.id)} title={workspace.rootPath} type="button">
        <LayoutTemplate className="workspace-row__icon" size={12} />
        <span className="truncate">{workspace.name}</span>
        {workspace.elevate ? (
          <span className="workspace-row__admin" title={elevated ? 'Runs as administrator' : 'Opens in the administrator window'}>
            <Shield size={11} />
          </span>
        ) : null}
        {open ? <span className="dot dot--accent" title="Open" /> : null}
      </button>
      <button className="icon-btn icon-btn--sm icon-btn--danger workspace-row__delete" onClick={() => deleteWorkspace(workspace.id)} title="Delete workspace" type="button">
        <Trash2 size={11} />
      </button>
    </div>
  );
});

function SidebarResizer() {
  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    event.preventDefault();
    const startX = event.clientX;
    const startWidth = useApp.getState().sidebarWidth;
    trackResize(event.currentTarget, event.pointerId, (moveEvent) => {
      const width = Math.round(Math.min(420, Math.max(176, startWidth + moveEvent.clientX - startX)));
      if (width !== useApp.getState().sidebarWidth) {
        setState({ sidebarWidth: width });
      }
    });
  };

  return <div className="sidebar__resizer" onDoubleClick={() => setState({ sidebarWidth: 232 })} onPointerDown={onPointerDown} />;
}

interface TabRowProps {
  tabId: string;
  index: number;
  collapsed: boolean;
  dropIndicator: boolean;
  onDropBefore: (tabId: string | null | undefined) => void;
}

const TabRow = memo(function TabRow({ tabId, index, collapsed, dropIndicator, onDropBefore }: TabRowProps) {
  const selectRow = useMemo(() => createTabRowSelector(tabId, index, collapsed), [tabId, index, collapsed]);
  const row = useApp(selectRow);
  const active = row?.active ?? false;
  const rowRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (active) {
      rowRef.current?.scrollIntoView({ block: 'nearest' });
    }
  }, [active]);

  if (!row) {
    return null;
  }
  const { tab, paneCount, status, paneTarget, renaming } = row;
  const { runtime: focused, git, cwd, homeDir } = row.display;
  const title = tabTitle(tab);

  const onDragStart = (event: DragEvent<HTMLDivElement>) => {
    event.dataTransfer.setData(TAB_MIME, tab.id);
    event.dataTransfer.effectAllowed = 'move';
    patchUi({ draggingTabId: tab.id });
  };

  const onDragEnd = (event: DragEvent<HTMLDivElement>) => {
    patchUi({ draggingTabId: null });
    onDropBefore(undefined);
    const outside = event.clientX < 0 || event.clientY < 0 || event.clientX > window.innerWidth || event.clientY > window.innerHeight;
    if (outside && event.dataTransfer.dropEffect === 'none') {
      moveTabToNewWindow(tab.id, { x: event.screenX, y: event.screenY });
    }
  };

  const onDragOver = (event: DragEvent<HTMLDivElement>) => {
    if (event.dataTransfer.types.includes(TAB_MIME)) {
      event.preventDefault();
      event.stopPropagation();
      onDropBefore(tab.id);
    }
  };

  const onDrop = (event: DragEvent<HTMLDivElement>) => {
    const tabId = event.dataTransfer.getData(TAB_MIME);
    event.preventDefault();
    event.stopPropagation();
    if (tabId) {
      reorderTab(tabId, tab.id);
    }
    onDropBefore(undefined);
  };

  const branch = git ? `${git.branch}${git.dirty ? '*' : ''}` : null;
  const shortCwd = collapsed ? '' : shortenPath(cwd, homeDir);
  const secondLine = collapsed ? null : focused?.commandRunning ? (
    <>
      ▶ {focused.currentCommand || 'running'}
      {focused.commandStartedAt ? <> · <CommandDuration startedAt={focused.commandStartedAt} /></> : null}
    </>
  ) : shortCwd && shortCwd !== title
    ? shortCwd
    : focused?.kind === 'handoff'
      ? 'Opened from Windows'
      : findProfile(tab.panes[tab.focusedPaneId]?.profileId).name;

  return (
    <div
      aria-selected={active}
      className={['tabrow', active ? 'is-active' : '', dropIndicator ? 'is-drop-before' : '', paneTarget ? 'is-pane-target' : '', status.failed ? 'has-error' : ''].filter(Boolean).join(' ')}
      data-tab-id={tab.id}
      draggable={!renaming}
      onAuxClick={(event) => {
        if (event.button === 1) {
          event.preventDefault();
          closeTab(tab.id);
        }
      }}
      onClick={() => activateTab(tab.id)}
      onContextMenu={(event) => {
        event.preventDefault();
        openTabMenu(tab.id, event.clientX, event.clientY);
      }}
      onDoubleClick={() => patchUi({ renamingTabId: tab.id })}
      onDragEnd={onDragEnd}
      onDragOver={onDragOver}
      onDragStart={onDragStart}
      onDrop={onDrop}
      ref={rowRef}
      role="tab"
      style={tab.color ? { ['--tab-color' as string]: tab.color } : undefined}
      title={collapsed ? `${title}${cwd ? `\n${cwd}` : ''}` : undefined}
    >
      <span className="tabrow__glyph">
        {status.progress ? (
          <ProgressRing state={status.progress.state} value={status.progress.value} />
        ) : (
          <LayoutGlyph active={active} attention={status.attention} focusedPaneId={tab.focusedPaneId} layout={tab.layout} zoomedPaneId={tab.zoomedPaneId} />
        )}
        {collapsed && status.attention.size > 0 && !active ? <span className="tabrow__rail-dot dot dot--accent" /> : null}
        {collapsed && index < 9 ? <span className="tabrow__rail-index">{index + 1}</span> : null}
      </span>

      {!collapsed ? (
        <span className="tabrow__body">
          {renaming ? (
            <RenameInput initial={tab.title ?? title} onDone={(value) => (value === null ? patchUi({ renamingTabId: null }) : (renameTab(tab.id, value), patchUi({ renamingTabId: null })))} />
          ) : (
            <span className="tabrow__title truncate">{title}</span>
          )}
          <span className="tabrow__meta">
            <span className={`truncate ${focused?.commandRunning ? 'tabrow__running' : ''}`}>{secondLine}</span>
            {branch && !focused?.commandRunning ? <span className="tabrow__branch truncate">{branch}</span> : null}
          </span>
        </span>
      ) : null}

      {!collapsed ? (
        <span className="tabrow__status">
          {tab.broadcast ? <Radio className="tabrow__broadcast" size={11} /> : null}
          {status.bell && !active ? <BellRing className="tabrow__bell" size={11} /> : status.attention.size > 0 && !active ? <span className="dot dot--accent" /> : null}
          {paneCount > 1 ? <span className="tabrow__count">{paneCount}</span> : null}
          <button
            className="icon-btn icon-btn--sm tabrow__close"
            onClick={(event) => {
              event.stopPropagation();
              closeTab(tab.id);
            }}
            title="Close tab (Ctrl+Shift+W closes the pane)"
            type="button"
          >
            <X size={12} />
          </button>
        </span>
      ) : null}
    </div>
  );
});

function ProgressRing({ state, value }: { state: number; value: number }) {
  const radius = 6;
  const circumference = 2 * Math.PI * radius;
  const indeterminate = state === 3;
  const fraction = indeterminate ? 0.3 : Math.max(0.04, value / 100);
  return (
    <svg className={`progress-ring ${indeterminate ? 'is-indeterminate' : ''} ${state === 2 ? 'is-error' : state === 4 ? 'is-paused' : ''}`} height={16} viewBox="0 0 16 16" width={16}>
      <circle className="progress-ring__track" cx={8} cy={8} r={radius} />
      <circle className="progress-ring__value" cx={8} cy={8} r={radius} strokeDasharray={`${circumference * fraction} ${circumference}`} transform="rotate(-90 8 8)" />
    </svg>
  );
}

function RenameInput({ initial, onDone }: { initial: string; onDone: (value: string | null) => void }) {
  const [value, setValue] = useState(initial);
  const ref = useRef<HTMLInputElement | null>(null);
  useEffect(() => {
    ref.current?.focus();
    ref.current?.select();
  }, []);

  return (
    <input
      className="input tabrow__rename"
      onBlur={() => onDone(value)}
      onChange={(event) => setValue(event.target.value)}
      onClick={(event) => event.stopPropagation()}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (event.key === 'Enter') {
          onDone(value);
        } else if (event.key === 'Escape') {
          onDone(null);
        }
      }}
      ref={ref}
      value={value}
    />
  );
}
