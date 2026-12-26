// state.json (windows, tabs, workspaces, recents) and buffers/ (serialized
// scrollback). State is treated immutably: every mutation produces a new
// snapshot, so a value returned by get() is never changed under the caller.

import { mkdir, readdir, readFile, rename, stat, unlink } from 'node:fs/promises';
import { join, win32 } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { buildGrid, sanitizeLayout } from '../src/shared/layout';
import { createEmptyState, isRestorableTab, newId } from '../src/shared/session';
import type { LayoutNode, PaneSpec, PersistedState, TabSpec, WindowBounds, WindowSpec, WorkspaceTemplate } from '../src/shared/session';
import { jsonObjectFile, readJsonWithBackup, writeFileAtomic } from './atomic-file';
import { directoryKey, migrateV1, type V1Migration } from './migrate-v1';

export const STATE_FILE_NAME = 'state.json';
export const V1_STATE_FILE_NAME = 'lookout-state.json';
export const V1_MIGRATED_FILE_NAME = 'lookout-state.v1-migrated.json';
export const BUFFERS_DIR_NAME = 'buffers';
export const MAX_RECENT_DIRECTORIES = 20;
export const MAX_CLOSED_TABS = 10;

const BUFFER_EXTENSION = '.vt';
const stateFile = jsonObjectFile();
const SAFE_PANE_ID = /^[A-Za-z0-9_-]{1,128}$/;
/** Bounded concurrency for `.vt` saves/prunes (keeps libuv pipelined without NTFS/AV storms). */
const BUFFER_IO_CONCURRENCY = 8;

export type StateChangeKind = 'windows' | 'workspaces' | 'recentDirectories' | 'closedTabs' | 'firstRunComplete';

export interface StateChange {
  kind: StateChangeKind;
  state: PersistedState;
}

export interface StateStoreOptions {
  /** Debounce for state.json writes. Default 400 ms. */
  saveDelayMs?: number;
}

// ---- Sanitizer --------------------------------------------------------------

type Obj = Record<string, unknown>;

function isObj(value: unknown): value is Obj {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function text(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
}

function stringRecord(value: unknown): Record<string, string> | undefined {
  if (!isObj(value)) return undefined;
  const entries = Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === 'string');
  return entries.length ? Object.fromEntries(entries) : undefined;
}

function sanitizePane(value: unknown, key: string): PaneSpec | null {
  if (!isObj(value)) return null;
  const id = text(value.id) ?? text(key);
  const profileId = text(value.profileId);
  if (!id || !profileId) return null;
  const pane: PaneSpec = { id, profileId };
  if (value.requiresRestart === true) pane.requiresRestart = true;
  for (const field of ['cwd', 'title', 'startupCommand', 'commandline'] as const) {
    const entry = text(value[field]);
    if (entry) pane[field] = entry;
  }
  const env = stringRecord(value.env);
  if (env) pane.env = env;
  return pane;
}

function collectLayoutPanes(node: LayoutNode, panes: Map<string, PaneSpec>, record: Record<string, PaneSpec>): string {
  if (node.type === 'pane') {
    record[node.paneId] = panes.get(node.paneId)!;
    return node.paneId;
  }
  let first = '';
  for (const child of node.children) {
    const leaf = collectLayoutPanes(child, panes, record);
    if (!first) first = leaf;
  }
  return first;
}

/** Validated layout + panes; panes missing from the layout are dropped. Null when nothing is usable. */
function sanitizePaneSet(layoutInput: unknown, panesInput: unknown): { layout: LayoutNode; panes: Record<string, PaneSpec>; firstPaneId: string } | null {
  const panes = new Map<string, PaneSpec>();
  if (isObj(panesInput)) {
    for (const [key, value] of Object.entries(panesInput)) {
      const pane = sanitizePane(value, key);
      if (pane && !panes.has(pane.id)) panes.set(pane.id, pane);
    }
  }
  if (!panes.size) return null;

  // An unusable tree with usable panes is rebuilt as a grid rather than losing the panes.
  const layout = sanitizeLayout(layoutInput, new Set(panes.keys()))
    ?? buildGrid([...panes.keys()], Math.ceil(Math.sqrt(panes.size)));
  const record: Record<string, PaneSpec> = {};
  return { layout, panes: record, firstPaneId: collectLayoutPanes(layout, panes, record) };
}

function sanitizeTab(value: unknown): TabSpec | null {
  if (!isObj(value)) return null;
  const set = sanitizePaneSet(value.layout, value.panes);
  if (!set) return null;
  const focused = text(value.focusedPaneId);
  const tab: TabSpec = {
    id: text(value.id) ?? newId(),
    layout: set.layout,
    panes: set.panes,
    focusedPaneId: focused && Object.hasOwn(set.panes, focused) ? focused : set.firstPaneId,
  };
  const title = text(value.title);
  if (title) tab.title = title;
  const color = text(value.color);
  if (color) tab.color = color;
  const workspaceId = text(value.workspaceId);
  if (workspaceId) tab.workspaceId = workspaceId;
  return tab;
}

function sanitizeBounds(value: unknown): WindowBounds | undefined {
  if (!isObj(value)) return undefined;
  const [x, y, width, height] = [value.x, value.y, value.width, value.height].map((entry) =>
    typeof entry === 'number' && Number.isFinite(entry) ? (Math.round(entry) || 0) : NaN);
  if ([x, y, width, height].some(Number.isNaN) || width < 100 || height < 100) return undefined;
  return { x, y, width, height };
}

/** Pane ids name files on a case-insensitive volume. Duplicates get new ids. */
function dedupePaneIds(tab: TabSpec, used: Set<string>): TabSpec {
  let map: Map<string, string> | undefined;
  for (const id of Object.keys(tab.panes)) {
    const next = used.has(id.toLowerCase()) ? newId() : id;
    if (next !== id) (map ??= new Map()).set(id, next);
    used.add(next.toLowerCase());
  }
  if (!map) return tab;

  const remapped = map;
  const remap = (node: LayoutNode): LayoutNode => (node.type === 'pane'
    ? { type: 'pane', paneId: remapped.get(node.paneId) ?? node.paneId }
    : { ...node, children: node.children.map(remap) });
  const panes: Record<string, PaneSpec> = {};
  for (const [id, pane] of Object.entries(tab.panes)) {
    const next = remapped.get(id) ?? id;
    panes[next] = { ...pane, id: next };
  }
  return { ...tab, layout: remap(tab.layout), panes, focusedPaneId: remapped.get(tab.focusedPaneId) ?? tab.focusedPaneId };
}

export function sanitizeWindow(value: unknown, usedPaneIds = new Set<string>()): WindowSpec | null {
  if (!isObj(value)) return null;
  const tabs: TabSpec[] = [];
  const tabIds = new Set<string>();
  for (const rawTab of Array.isArray(value.tabs) ? value.tabs : []) {
    const tab = sanitizeTab(rawTab);
    if (!tab || !isRestorableTab(tab)) continue;
    if (tabIds.has(tab.id)) tab.id = newId();
    tabIds.add(tab.id);
    tabs.push(dedupePaneIds(tab, usedPaneIds));
  }

  const active = text(value.activeTabId);
  const window: WindowSpec = {
    id: text(value.id) ?? newId(),
    kind: value.kind === 'quake' ? 'quake' : 'normal',
    tabs,
    activeTabId: active && tabIds.has(active) ? active : tabs[0]?.id ?? null,
  };
  const bounds = sanitizeBounds(value.bounds);
  if (bounds) window.bounds = bounds;
  if (typeof value.maximized === 'boolean') window.maximized = value.maximized;
  if (typeof value.sidebarCollapsed === 'boolean') window.sidebarCollapsed = value.sidebarCollapsed;
  if (typeof value.sidebarWidth === 'number' && Number.isFinite(value.sidebarWidth)) {
    window.sidebarWidth = Math.min(800, Math.max(120, Math.round(value.sidebarWidth)));
  }
  return window;
}

export function sanitizeWorkspace(value: unknown, now?: string): WorkspaceTemplate | null {
  if (!isObj(value)) return null;
  const set = sanitizePaneSet(value.layout, value.panes);
  if (!set) return null;
  const rootPath = text(value.rootPath);
  const createdAt = text(value.createdAt);
  const updatedAt = text(value.updatedAt);
  const fallbackNow = createdAt && updatedAt ? '' : (now ?? new Date().toISOString());
  const workspace: WorkspaceTemplate = {
    id: text(value.id) ?? newId(),
    name: text(value.name) ?? (rootPath ? win32.basename(rootPath) || rootPath : 'Workspace'),
    layout: set.layout,
    panes: set.panes,
    createdAt: createdAt ?? fallbackNow,
    updatedAt: updatedAt ?? fallbackNow,
  };
  if (rootPath) workspace.rootPath = rootPath;
  if (value.elevate === true) workspace.elevate = true;
  return workspace;
}

function sanitizeWorkspaces(rawInput: unknown): { workspaces: WorkspaceTemplate[]; dropped: number } {
  const rawWorkspaces = Array.isArray(rawInput) ? rawInput : [];
  const workspaces: WorkspaceTemplate[] = [];
  const workspaceIds = new Set<string>();
  for (const rawWorkspace of rawWorkspaces) {
    const workspace = sanitizeWorkspace(rawWorkspace);
    if (!workspace || workspaceIds.has(workspace.id)) continue;
    workspaceIds.add(workspace.id);
    workspaces.push(workspace);
  }
  return { workspaces, dropped: rawWorkspaces.length - workspaces.length };
}

/**
 * The workspaces saved by another Lookout instance (the administrator window reads
 * the normal instance's). Read-only and sanitized; an unreadable file gives [].
 */
export async function readWorkspaces(userDataDir: string): Promise<WorkspaceTemplate[]> {
  try {
    const read = await readJsonWithBackup(join(userDataDir, STATE_FILE_NAME), { ...stateFile, quarantineCorrupt: false });
    if (read.source === 'none' || !isObj(read.value)) return [];
    return sanitizeWorkspaces(read.value.workspaces).workspaces;
  } catch {
    return [];
  }
}

function dedupeDirectories(values: unknown[]): string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  for (const value of values) {
    const directory = text(value);
    if (!directory) continue;
    const key = directoryKey(directory);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(directory);
    if (result.length >= MAX_RECENT_DIRECTORIES) break;
  }
  return result;
}

/** Validates untrusted state. Tabs and workspaces without a usable pane are dropped; so are windows without tabs. */
export function sanitizeState(input: unknown): { state: PersistedState; warnings: string[] } {
  const warnings: string[] = [];
  const state = createEmptyState();
  if (input === undefined || input === null) return { state, warnings };
  if (!isObj(input)) {
    warnings.push('state.json did not contain an object; starting with an empty session.');
    return { state, warnings };
  }

  const usedPaneIds = new Set<string>();
  const windowIds = new Set<string>();
  const rawWindows = Array.isArray(input.windows) ? input.windows : [];
  let droppedTabs = 0;
  for (const rawWindow of rawWindows) {
    const window = sanitizeWindow(rawWindow, usedPaneIds);
    const rawTabCount = isObj(rawWindow) && Array.isArray(rawWindow.tabs) ? rawWindow.tabs.length : 0;
    droppedTabs += rawTabCount - (window?.tabs.length ?? 0);
    if (!window || !window.tabs.length) continue;
    if (windowIds.has(window.id)) window.id = newId();
    windowIds.add(window.id);
    state.windows.push(window);
  }
  if (droppedTabs > 0) warnings.push(`${droppedTabs} saved tab(s) had no usable panes and were dropped.`);

  const sanitizedWorkspaces = sanitizeWorkspaces(input.workspaces);
  state.workspaces = sanitizedWorkspaces.workspaces;
  if (sanitizedWorkspaces.dropped > 0) {
    warnings.push(`${sanitizedWorkspaces.dropped} saved workspace(s) were invalid and were dropped.`);
  }

  state.recentDirectories = dedupeDirectories(Array.isArray(input.recentDirectories) ? input.recentDirectories : []);
  if (Array.isArray(input.closedTabs)) {
    for (const rawTab of input.closedTabs) {
      if (state.closedTabs.length >= MAX_CLOSED_TABS) break;
      const tab = sanitizeTab(rawTab);
      if (tab) state.closedTabs.push(tab);
    }
  }
  state.firstRunComplete = input.firstRunComplete === true;
  return { state, warnings };
}

// ---- Store ------------------------------------------------------------------

function errorCode(error: unknown): string | undefined {
  return error && typeof error === 'object' && 'code' in error ? String((error as { code: unknown }).code) : undefined;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function runBounded<T>(items: readonly T[], concurrency: number, worker: (item: T) => Promise<void>): Promise<void> {
  if (!items.length) return;
  let nextIndex = 0;
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (nextIndex < items.length) {
      const index = nextIndex;
      nextIndex += 1;
      await worker(items[index]);
    }
  }));
}

async function isIdenticalFile(filePath: string, expected: Buffer): Promise<boolean> {
  try {
    const info = await stat(filePath);
    if (!info.isFile() || info.size !== expected.length) return false;
    return (await readFile(filePath)).equals(expected);
  } catch {
    return false;
  }
}

function stateFromMigration(migration: V1Migration): PersistedState {
  // v1 project spaces were agent launchers (claude/codex startup commands). Lookout is
  // terminal-first now: keep them all as one-click workspaces, but don't reopen dozens
  // of agent panes on first launch (the first window starts with one fresh tab).
  return {
    ...createEmptyState(),
    windows: [],
    workspaces: migration.workspaces,
    recentDirectories: migration.recentDirectories,
  };
}

export class StateStore {
  readonly path: string;
  readonly buffersDir: string;
  private readonly saveDelayMs: number;
  private state: PersistedState;
  private readonly warnings: string[];
  private readonly v1Migration: V1Migration | null;
  private readonly changeListeners = new Set<(change: StateChange) => void>();
  private readonly errorListeners = new Set<(error: Error) => void>();
  private saveTimer: NodeJS.Timeout | null = null;
  private dirty = false;
  private primaryUnreadable = false;
  private savePending = false;
  private saving: Promise<boolean> = Promise.resolve(true);
  private lastBufferSave: Promise<void> = Promise.resolve();
  private pendingBufferDeletes = new Set<Promise<void>>();
  private disposed = false;

  private constructor(userDataDir: string, state: PersistedState, v1Migration: V1Migration | null, warnings: string[], options: StateStoreOptions) {
    this.path = join(userDataDir, STATE_FILE_NAME);
    this.buffersDir = join(userDataDir, BUFFERS_DIR_NAME);
    this.state = state;
    this.v1Migration = v1Migration;
    this.warnings = warnings;
    this.saveDelayMs = options.saveDelayMs ?? 400;
  }

  static async open(userDataDir: string, options: StateStoreOptions = {}): Promise<StateStore> {
    await mkdir(userDataDir, { recursive: true });
    const warnings: string[] = [];
    const statePath = join(userDataDir, STATE_FILE_NAME);
    const v1Path = join(userDataDir, V1_STATE_FILE_NAME);
    const migratedPath = join(userDataDir, V1_MIGRATED_FILE_NAME);

    const read = await readJsonWithBackup(statePath, stateFile);
    if (read.source === 'backup') warnings.push(`${read.error ?? `${statePath} was missing.`} The previous session was restored from state.json.bak.`);
    else if (read.error) warnings.push(read.error);

    let state: PersistedState;
    let migration: V1Migration | null = null;
    let migratedNow = false;
    if (read.source !== 'none') {
      const sanitized = sanitizeState(read.value);
      state = sanitized.state;
      warnings.push(...sanitized.warnings);
    } else if (!read.error) {
      // No v2 state at all: migrate v1 if it is there.
      const v1 = await readJsonWithBackup(v1Path);
      if (v1.error) warnings.push(v1.error);
      migration = v1.source === 'none' ? null : migrateV1(v1.value);
      if (v1.source !== 'none' && !migration) warnings.push(`${v1Path} is not a Lookout v1 state file; it was left untouched.`);
      if (migration) {
        state = sanitizeState(stateFromMigration(migration)).state;
        warnings.push(...migration.warnings);
        migratedNow = true;
      } else {
        state = createEmptyState();
      }
    } else {
      state = createEmptyState();
    }

    // Settings first-run may not have completed after an earlier migration (crash, or
    // settings.json lost): offer the archived v1 data again for the settings import.
    if (!migration && !state.firstRunComplete) {
      try {
        migration = migrateV1(JSON.parse((await readFile(migratedPath, 'utf8')).replace(/^\uFEFF/, '')));
      } catch {
        migration = null;
      }
    }

    const store = new StateStore(userDataDir, state, migration, warnings, options);
    // A no-op layout update after recovery must still recreate the primary.
    // Leave an inaccessible primary alone until there is an actual change.
    if (read.source === 'backup' && (!read.error || read.corruptPath)) store.dirty = true;
    // An unreadable primary can still refer to buffers outside the backup.
    // A no-op flush must not authorize pruning until a real save succeeds.
    if (read.error && !read.corruptPath) {
      store.primaryUnreadable = true;
      store.saving = Promise.resolve(false);
    }
    // Persist repaired layouts before writing buffers under newly assigned ids.
    if (read.source === 'primary' && isObj(read.value) && Array.isArray(read.value.windows)
      && !isDeepStrictEqual(read.value.windows, state.windows)) store.dirty = true;
    if (migratedNow) {
      store.dirty = true;
      if (!await store.flush()) {
        warnings.push('Could not save the imported layout. The original v1 file was kept.');
        return store;
      }
      try {
        await rename(v1Path, migratedPath);
      } catch (error) {
        warnings.push(`Migrated ${v1Path} but could not rename it (${errorMessage(error)}).`);
      }
    }
    return store;
  }

  /** Current snapshot. Never mutate it; use the store methods. */
  get(): PersistedState {
    return this.state;
  }

  /** Problems found while loading (recovered files, dropped entries, migration notes). */
  getLoadWarnings(): string[] {
    return [...this.warnings];
  }

  /** The v1 migration result while settings first-run is still pending; otherwise null. */
  getV1Migration(): V1Migration | null {
    return this.state.firstRunComplete ? null : this.v1Migration;
  }

  onChange(listener: (change: StateChange) => void): () => void {
    this.changeListeners.add(listener);
    return () => this.changeListeners.delete(listener);
  }

  /** Save failures (the in-memory state stays authoritative and is retried on the next change). */
  onError(listener: (error: Error) => void): () => void {
    this.errorListeners.add(listener);
    return () => this.errorListeners.delete(listener);
  }

  /** Inserts or replaces a window (sanitized). Returns the stored spec, or null if invalid. */
  setWindow(spec: WindowSpec): WindowSpec | null {
    if (!isObj(spec)) return null;
    const targetId = text(spec.id);
    const used = new Set<string>();
    for (const other of this.state.windows) {
      if (other.id === targetId) continue;
      for (const tab of other.tabs) for (const paneId of Object.keys(tab.panes)) used.add(paneId.toLowerCase());
    }
    const window = sanitizeWindow(spec, used);
    if (!window) return null;
    const index = this.state.windows.findIndex((entry) => entry.id === window.id);
    if (index >= 0 && isDeepStrictEqual(this.state.windows[index], window)) return this.state.windows[index];
    const windows = [...this.state.windows];
    if (index >= 0) windows[index] = window;
    else windows.push(window);
    this.commit({ ...this.state, windows }, 'windows');
    return window;
  }

  removeWindow(id: string): void {
    if (!this.state.windows.some((window) => window.id === id)) return;
    this.commit({ ...this.state, windows: this.state.windows.filter((window) => window.id !== id) }, 'windows');
  }

  /** Inserts or replaces a workspace (keeps the original createdAt, bumps updatedAt). */
  upsertWorkspace(workspace: WorkspaceTemplate): WorkspaceTemplate | null {
    const now = new Date().toISOString();
    const sanitized = sanitizeWorkspace(workspace, now);
    if (!sanitized) return null;
    const existing = this.state.workspaces.find((entry) => entry.id === sanitized.id);
    const next: WorkspaceTemplate = { ...sanitized, createdAt: existing?.createdAt ?? sanitized.createdAt, updatedAt: now };
    const workspaces = existing
      ? this.state.workspaces.map((entry) => (entry.id === next.id ? next : entry))
      : [...this.state.workspaces, next];
    this.commit({ ...this.state, workspaces }, 'workspaces');
    return next;
  }

  /**
   * Copies workspaces from another instance, keeping their timestamps. A copy that
   * is the same age or newer here (edited in this instance since) is kept.
   * Returns true when anything changed.
   */
  importWorkspaces(incoming: readonly WorkspaceTemplate[]): boolean {
    if (!incoming.length) return false;
    const indexById = new Map(this.state.workspaces.map((entry, index) => [entry.id, index] as const));
    let nextWorkspaces: WorkspaceTemplate[] | null = null;
    for (const candidate of incoming) {
      const workspace = sanitizeWorkspace(candidate);
      if (!workspace) continue;
      const list = nextWorkspaces ?? this.state.workspaces;
      const existingIndex = indexById.get(workspace.id);
      if (existingIndex !== undefined) {
        if (!(Date.parse(workspace.updatedAt) > Date.parse(list[existingIndex].updatedAt))) continue;
        nextWorkspaces ??= [...this.state.workspaces];
        nextWorkspaces[existingIndex] = workspace;
      } else {
        nextWorkspaces ??= [...this.state.workspaces];
        indexById.set(workspace.id, nextWorkspaces.length);
        nextWorkspaces.push(workspace);
      }
    }
    if (!nextWorkspaces) return false;
    this.commit({ ...this.state, workspaces: nextWorkspaces }, 'workspaces');
    return true;
  }

  deleteWorkspace(id: string): boolean {
    if (!this.state.workspaces.some((workspace) => workspace.id === id)) return false;
    this.commit({ ...this.state, workspaces: this.state.workspaces.filter((workspace) => workspace.id !== id) }, 'workspaces');
    return true;
  }

  /** Most recent first; case- and trailing-slash-insensitive dedupe; at most 20. */
  addRecentDirectory(directory: string): void {
    const trimmed = typeof directory === 'string' ? directory.trim() : '';
    if (!trimmed || this.state.recentDirectories[0] === trimmed) return;
    const recentDirectories = dedupeDirectories([trimmed, ...this.state.recentDirectories]);
    if (isDeepStrictEqual(recentDirectories, this.state.recentDirectories)) return;
    this.commit({ ...this.state, recentDirectories }, 'recentDirectories');
  }

  /** Remembers a closed tab for "reopen closed tab" (most recent first, at most 10). */
  pushClosedTab(tab: TabSpec): void {
    const sanitized = sanitizeTab(tab);
    if (!sanitized) return;
    if (this.state.closedTabs.length > 0 && isDeepStrictEqual(this.state.closedTabs[0], sanitized)) return;
    const closedTabs = [sanitized, ...this.state.closedTabs.filter((entry) => entry.id !== sanitized.id)].slice(0, MAX_CLOSED_TABS);
    this.commit({ ...this.state, closedTabs }, 'closedTabs');
  }

  popClosedTab(): TabSpec | null {
    const [tab, ...closedTabs] = this.state.closedTabs;
    if (!tab) return null;
    this.commit({ ...this.state, closedTabs }, 'closedTabs');
    return tab;
  }

  setFirstRunComplete(): void {
    if (this.state.firstRunComplete) return;
    this.commit({ ...this.state, firstRunComplete: true }, 'firstRunComplete');
  }

  /** Resolves false if the primary is inaccessible or a write failed. Keep its buffers usable. */
  flush(): Promise<boolean> {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    if (this.dirty) this.queueSave();
    return this.saving;
  }

  /** Stop accepting mutations before flushing the last accepted snapshot. */
  async dispose(): Promise<void> {
    this.disposed = true;
    await this.flush();
    await this.lastBufferSave;
    if (this.pendingBufferDeletes.size > 0) {
      await Promise.all([...this.pendingBufferDeletes]);
    }
    this.changeListeners.clear();
    this.errorListeners.clear();
  }

  // ---- Buffers ----------------------------------------------------------------

  private bufferPath(paneId: string): string | null {
    return typeof paneId === 'string' && SAFE_PANE_ID.test(paneId) ? join(this.buffersDir, `${paneId}${BUFFER_EXTENSION}`) : null;
  }

  /**
   * Writes one `.vt` file per valid entry and prunes other buffer files, preserving
   * any existing files whose pane id is listed in `keepPaneIds`.
   */
  saveBuffers(entries: readonly { paneId: string; data: string }[], keepPaneIds?: Iterable<string>): Promise<void> {
    const keep = new Set<string>();
    if (keepPaneIds) {
      for (const paneId of keepPaneIds) {
        if (this.bufferPath(paneId)) keep.add(`${paneId}${BUFFER_EXTENSION}`.toLowerCase());
      }
    }

    // Validate and deduplicate eagerly (last valid entry wins) so later caller mutations cannot race.
    const deduped = new Map<string, { paneId: string; fileNameLower: string; path: string; data: string }>();
    for (const entry of entries) {
      if (!entry || typeof entry.data !== 'string') continue;
      const filePath = this.bufferPath(entry.paneId);
      if (!filePath) continue;
      const fileNameLower = `${entry.paneId}${BUFFER_EXTENSION}`.toLowerCase();
      keep.add(fileNameLower);
      deduped.set(fileNameLower, { paneId: entry.paneId, fileNameLower, path: filePath, data: entry.data });
    }
    const validEntries = [...deduped.values()];

    const prevSave = this.lastBufferSave;
    const prevDeletes = this.pendingBufferDeletes;
    this.pendingBufferDeletes = new Set();
    const task = (async () => {
      await prevSave;
      if (prevDeletes.size > 0) await Promise.all([...prevDeletes]);
      await this.saveBuffersExclusive(validEntries, keep);
    })();
    this.lastBufferSave = task.then(() => undefined, () => undefined);
    return task;
  }

  private async saveBuffersExclusive(
    validEntries: readonly { paneId: string; fileNameLower: string; path: string; data: string }[],
    keep: ReadonlySet<string>,
  ): Promise<void> {
    let existingFiles: string[];
    try {
      existingFiles = await readdir(this.buffersDir);
    } catch (error) {
      if (errorCode(error) !== 'ENOENT') throw error;
      if (!validEntries.length) return;
      await mkdir(this.buffersDir, { recursive: true });
      existingFiles = [];
    }

    const existingLower = new Set(existingFiles.map((file) => file.toLowerCase()));
    const failures: string[] = [];
    await runBounded(validEntries, BUFFER_IO_CONCURRENCY, async (entry) => {
      try {
        const payload = Buffer.from(entry.data, 'utf8');
        if (existingLower.has(entry.fileNameLower) && await isIdenticalFile(entry.path, payload)) return;
        await writeFileAtomic(entry.path, payload, { backup: false });
      } catch (error) {
        failures.push(`${entry.paneId}: ${errorMessage(error)}`);
      }
    });

    const staleFiles = existingFiles.filter((file) => {
      const lower = file.toLowerCase();
      return !keep.has(lower) && (lower.endsWith(BUFFER_EXTENSION) || lower.includes(`${BUFFER_EXTENSION}.tmp-`));
    });
    if (staleFiles.length > 0) {
      await runBounded(staleFiles, BUFFER_IO_CONCURRENCY, async (file) => {
        await unlink(join(this.buffersDir, file)).catch(() => undefined);
      });
    }

    if (failures.length) throw new Error(`Some terminal buffers could not be saved: ${failures.join('; ')}`);
  }

  async readBuffer(paneId: string): Promise<string | null> {
    const path = this.bufferPath(paneId);
    if (!path) return null;
    try {
      return await readFile(path, 'utf8');
    } catch {
      return null;
    }
  }

  deleteBuffer(paneId: string): Promise<void> {
    const filePath = this.bufferPath(paneId);
    if (!filePath) return Promise.resolve();
    const afterSave = this.lastBufferSave;
    const bucket = this.pendingBufferDeletes;
    const task = afterSave.then(async () => {
      try {
        await unlink(filePath);
      } catch (error) {
        if (errorCode(error) !== 'ENOENT') throw error;
      }
    });
    const settled = task.then(() => undefined, () => undefined);
    bucket.add(settled);
    void settled.finally(() => bucket.delete(settled));
    return task;
  }

  // ---- Internals --------------------------------------------------------------

  private commit(state: PersistedState, kind: StateChangeKind): void {
    if (this.disposed) return;
    this.state = state;
    // A tray-only launch marks first run complete even when the primary
    // was locked. Carry that flag into the next edit without replacing the
    // unread layout (and pruning its buffers) just to save metadata.
    if (!this.primaryUnreadable || kind !== 'firstRunComplete') {
      this.primaryUnreadable = false;
      this.dirty = true;
      this.scheduleSave();
    }
    for (const listener of [...this.changeListeners]) {
      try {
        listener({ kind, state });
      } catch {
        // A failing listener must not break persistence.
      }
    }
  }

  private scheduleSave(): void {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.queueSave();
    }, this.saveDelayMs);
  }

  private queueSave(): void {
    if (this.savePending) return;
    this.savePending = true;
    this.saving = this.saving.then(async () => {
      this.savePending = false;
      if (!this.dirty) return true;
      this.dirty = false;
      const snapshot = this.state;
      try {
        await writeFileAtomic(this.path, `${JSON.stringify(snapshot)}\n`, stateFile);
        return true;
      } catch (error) {
        this.dirty = true;
        const failure = error instanceof Error ? error : new Error(String(error));
        for (const listener of [...this.errorListeners]) {
          try {
            listener(failure);
          } catch {
            // A failing error listener must not break future saves.
          }
        }
        return false;
      }
    });
  }
}
