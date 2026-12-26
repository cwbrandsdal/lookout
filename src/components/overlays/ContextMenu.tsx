import { Check, ChevronRight } from 'lucide-react';
import { createElement, memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { flushSync } from 'react-dom';

import { patchUi, useApp, type ContextMenuState } from '../../state/store';
import { buildSegments, indexAtOffset, planWindow, WINDOW_THRESHOLD, type IndexRange } from '../virtual-window';
import { cx } from './cx';
import { restoreTerminalFocus } from './focus';
import { resolveIcon } from './icons';
import type { OverlayMenuItem } from './menus';
import { placeMenu, placeSubmenu } from './position';

/** Delay before hovering a sibling closes an open submenu (lets the pointer travel diagonally). */
const SUBMENU_GRACE_MS = 160;
// Matches `.ov-menu__item` (26px), `.ov-menu__sep` (1px + 4px top/bottom margin) and `.ov-menu` (4px padding).
const MENU_ITEM_HEIGHT = 26;
const MENU_SEP_HEIGHT = 9;
const MENU_PADDING = 4;
const MENU_OVERSCAN = 76;

function closeMenu(): void {
  patchUi({ contextMenu: null });
}

function isSelectable(item: OverlayMenuItem | undefined): item is OverlayMenuItem {
  return Boolean(item && !item.separator && !item.disabled);
}

/** Next selectable index from `from` in `delta` direction, wrapping; -1 when nothing is selectable. */
function step(items: OverlayMenuItem[], from: number, delta: 1 | -1): number {
  const count = items.length;
  let index = from;
  for (let tries = 0; tries < count; tries += 1) {
    index = index < 0 ? (delta > 0 ? 0 : count - 1) : (index + delta + count) % count;
    if (isSelectable(items[index])) {
      return index;
    }
  }
  return -1;
}

function samePath(a: number[], b: number[]): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

function rowId(level: number, index: number): string {
  return `ov-menu-${level}-${index}`;
}

/**
 * `path[level]` is the active index in each open panel (-1 = none); a panel
 * at level L + 1 is open when `path[L]` points at an item with a submenu.
 */
export function ContextMenu({ menu }: { menu: ContextMenuState }) {
  const [nav, setNav] = useState<{ path: number[]; scroll: number }>({ path: [-1], scroll: 0 });
  const { path } = nav;
  const accessibility = useApp((state) => state.flags.accessibilitySupport);
  const layerRef = useRef<HTMLDivElement>(null);
  const hoverTimer = useRef<number | null>(null);
  const keyboard = useRef(false);
  const pointer = useRef<{ x: number; y: number; level: number; index: number } | null>(null);

  const levels = useMemo(() => {
    const result: OverlayMenuItem[][] = [menu.items as OverlayMenuItem[]];
    for (let level = 1; level < path.length; level += 1) {
      const submenu = result[level - 1][path[level - 1]]?.submenu;
      if (!submenu?.length) {
        break;
      }
      result.push(submenu);
    }
    return result;
  }, [menu.items, path]);

  const stateRef = useRef({ levels, path });
  useLayoutEffect(() => {
    stateRef.current = { levels, path };
  }, [levels, path]);

  const cancelHover = useCallback(() => {
    if (hoverTimer.current !== null) {
      window.clearTimeout(hoverTimer.current);
      hoverTimer.current = null;
    }
  }, []);

  const updatePath = useCallback((next: number[], scroll = false) => {
    setNav((cur) => (!scroll && samePath(cur.path, next) ? cur : { path: next, scroll: scroll ? cur.scroll + 1 : 0 }));
  }, []);

  const activate = useCallback((level: number, index: number, fromKeyboard = false) => {
    const { levels: currentLevels, path: currentPath } = stateRef.current;
    const item = currentLevels[level]?.[index];
    if (!isSelectable(item)) return;
    if (item.submenu?.length) {
      updatePath([...currentPath.slice(0, level), index, step(item.submenu, -1, 1)], fromKeyboard);
      return;
    }
    closeMenu();
    item.run?.();
  }, [updatePath]);

  const hover = useCallback((level: number, index: number, x: number, y: number, entered = false) => {
    // Chromium can dispatch hover events when a keyboard scroll replaces
    // the row under a stationary pointer. Keep the keyboard's selection.
    const last = pointer.current;
    if (keyboard.current && (entered || (last?.x === x && last.y === y))) return;
    keyboard.current = false;
    if (last?.x === x && last.y === y && last.level === level && last.index === index) return;
    pointer.current = { x, y, level, index };
    // Moving within one sibling must not restart the submenu grace period.
    if (last?.level === level && last.index === index && hoverTimer.current !== null) return;
    cancelHover();
    const { levels: currentLevels, path: currentPath } = stateRef.current;
    const item = currentLevels[level]?.[index];
    const base = currentPath.slice(0, level);
    const next = !isSelectable(item) ? [...base, -1] : item.submenu?.length ? [...base, index, -1] : [...base, index];
    if (samePath(next, currentPath) || (currentPath[level] === index && currentPath.length > level + 1)) return;
    if (currentPath.length > level + 1) {
      hoverTimer.current = window.setTimeout(() => updatePath(next), SUBMENU_GRACE_MS);
      return;
    }
    updatePath(next);
  }, [cancelHover, updatePath]);

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const level = levels.length - 1;
    const items = levels[level];
    const current = path[level] ?? -1;
    const setActive = (index: number) => updatePath([...path.slice(0, level), index], true);
    cancelHover();
    keyboard.current = true;

    switch (event.key) {
      case 'ArrowDown':
        setActive(step(items, current, 1));
        break;
      case 'ArrowUp':
        setActive(step(items, current, -1));
        break;
      case 'Home':
        setActive(step(items, -1, 1));
        break;
      case 'End':
        setActive(step(items, -1, -1));
        break;
      case 'ArrowRight':
        if (items[current]?.submenu?.length) activate(level, current, true);
        break;
      case 'ArrowLeft':
        if (level > 0) updatePath(path.slice(0, level), true);
        break;
      case 'Escape':
        if (level > 0) updatePath(path.slice(0, level), true);
        else closeMenu();
        break;
      case 'Enter':
      case ' ':
        if (current >= 0) activate(level, current, true);
        break;
      case 'Tab':
        break;
      default: {
        if (event.key.length !== 1 || event.ctrlKey || event.altKey || event.metaKey) return;
        // Type-ahead: next item whose label starts with the key.
        const key = event.key.toLowerCase();
        for (let offset = 1; offset <= items.length; offset += 1) {
          const index = (Math.max(current, -1) + offset + items.length) % items.length;
          if (isSelectable(items[index]) && items[index].label?.toLowerCase().startsWith(key)) {
            setActive(index);
            break;
          }
        }
      }
    }
    event.preventDefault();
    event.stopPropagation();
  };

  // Only opening or replacing a panel changes its position. Moving the
  // highlight within a panel shouldn't force a layout read on each key.
  const openSubmenus = path.slice(0, -1).join('/');
  useLayoutEffect(() => {
    const layer = layerRef.current;
    if (!layer) {
      return;
    }
    const viewport = { width: window.innerWidth, height: window.innerHeight };
    const panels = [...layer.querySelectorAll<HTMLElement>(':scope > .ov-menu')];
    panels.forEach((panel, level) => {
      const size = { width: panel.offsetWidth, height: panel.offsetHeight };
      let point = placeMenu({ x: menu.x, y: menu.y }, size, viewport);
      if (level > 0) {
        const parent = panels[level - 1];
        const row = parent.querySelector<HTMLElement>('[aria-expanded="true"]');
        if (!row) {
          return;
        }
        point = placeSubmenu(parent.getBoundingClientRect(), row.getBoundingClientRect(), size, viewport);
      }
      panel.style.left = `${Math.round(point.x)}px`;
      panel.style.top = `${Math.round(point.y)}px`;
      panel.style.visibility = 'visible';
    });
  }, [menu, openSubmenus, accessibility]);

  useEffect(() => {
    const layer = layerRef.current;
    const claimFocus = () => {
      if (layer && !layer.contains(document.activeElement)) {
        layer.focus({ preventScroll: true });
      }
    };
    claimFocus();
    // The terminal may grab focus back right after the right-click.
    const frame = requestAnimationFrame(claimFocus);

    const onPointerDown = (event: PointerEvent) => {
      if (!(event.target instanceof Node) || !layer?.contains(event.target)) {
        closeMenu();
      }
    };
    // The layer lets pointer events through between panels and outside rows.
    // Record those moves after the row handlers, so returning to the exact
    // same point after using the keyboard counts as a genuine pointer move.
    const trackPointer = ({ clientX: x, clientY: y }: MouseEvent) => {
      const last = pointer.current;
      if (last?.x !== x || last.y !== y) pointer.current = { x, y, level: -1, index: -1 };
    };
    window.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('mousemove', trackPointer);
    window.addEventListener('blur', closeMenu);
    window.addEventListener('resize', closeMenu);
    return () => {
      cancelAnimationFrame(frame);
      cancelHover();
      window.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('mousemove', trackPointer);
      window.removeEventListener('blur', closeMenu);
      window.removeEventListener('resize', closeMenu);
      restoreTerminalFocus();
    };
  }, [cancelHover]);

  const activeLevel = levels.length - 1;
  const activeIndex = path[activeLevel] ?? -1;

  return (
    <div
      ref={layerRef}
      className="ov-menu-layer"
      role="group"
      aria-label="Context menu"
      tabIndex={-1}
      aria-activedescendant={activeIndex >= 0 ? rowId(activeLevel, activeIndex) : undefined}
      onKeyDown={onKeyDown}
      onWheelCapture={() => {
        keyboard.current = false;
        pointer.current = null;
      }}
      onContextMenu={(event) => event.preventDefault()}
    >
      {levels.map((items, level) => (
        <MenuPanel
          key={level}
          items={items}
          accessibility={accessibility}
          level={level}
          active={path[level] ?? -1}
          expanded={path.length > level + 1 ? (path[level] ?? -1) : -1}
          scrollTick={level === activeLevel ? nav.scroll : 0}
          onEnterPanel={cancelHover}
          onHover={hover}
          onActivate={activate}
        />
      ))}
    </div>
  );
}

interface MenuPanelProps {
  accessibility?: boolean;
  items: OverlayMenuItem[];
  level: number;
  active: number;
  expanded: number;
  scrollTick: number;
  onEnterPanel: () => void;
  onHover: (level: number, index: number, x: number, y: number, entered?: boolean) => void;
  onActivate: (level: number, index: number) => void;
}

function MenuPanel({ items, accessibility, level, active, expanded, scrollTick, onEnterPanel, onHover, onActivate }: MenuPanelProps) {
  const panelRef = useRef<HTMLDivElement>(null);
  const layout = useMemo(() => {
    if (items.length <= WINDOW_THRESHOLD || accessibility) return null;
    const offsets = new Int32Array(items.length + 1);
    const positions = new Int32Array(items.length);
    let pos = 0;
    for (let i = 0; i < items.length; i += 1) {
      offsets[i + 1] = offsets[i] + (items[i].separator ? MENU_SEP_HEIGHT : MENU_ITEM_HEIGHT);
      if (!items[i].separator) {
        pos += 1;
        positions[i] = pos;
      }
    }
    return { offsets, positions, setSize: pos };
  }, [accessibility, items]);

  const [range, setRange] = useState<IndexRange>(() => ({
    start: 0,
    end: Math.min(items.length, Math.ceil((typeof window === 'undefined' ? 800 : window.innerHeight - 8) / MENU_ITEM_HEIGHT) + MENU_OVERSCAN + 1),
  }));

  const updateRange = useCallback((panel: HTMLDivElement, visible?: IndexRange) => {
    if (!layout) return;
    const top = Math.max(0, panel.scrollTop - MENU_PADDING);
    const height = panel.clientHeight || Math.max(320, window.innerHeight - 8);
    const first = indexAtOffset(layout.offsets, items.length, top);
    const last = indexAtOffset(layout.offsets, items.length, top + height) + 1;
    const next = planWindow(first, last, MENU_OVERSCAN, visible);
    if (!next) return;
    if (next.jumped) flushSync(() => setRange(next.range));
    else setRange(next.range);
  }, [items.length, layout]);

  useLayoutEffect(() => {
    const panel = panelRef.current;
    if (!panel || !layout) return;
    updateRange(panel);
  }, [layout, updateRange]);

  // A layout change (for example, enabling a screen reader) must not
  // replay the last keyboard scroll after a subsequent manual drag.
  const handledScroll = useRef(0);
  useLayoutEffect(() => {
    if (handledScroll.current === scrollTick) return;
    handledScroll.current = scrollTick;
    if (!scrollTick || active < 0) return;
    const panel = panelRef.current;
    if (!panel) return;
    if (layout) {
      const top = layout.offsets[active];
      const bottom = layout.offsets[active + 1] + MENU_PADDING * 2;
      if (top < panel.scrollTop) {
        panel.scrollTop = top;
        updateRange(panel);
      } else if (bottom > panel.scrollTop + panel.clientHeight) {
        panel.scrollTop = bottom - panel.clientHeight;
        updateRange(panel);
      }
    } else {
      panel.querySelector<HTMLElement>(`[data-index="${active}"]`)?.scrollIntoView({ block: 'nearest' });
    }
  }, [active, scrollTick, layout, updateRange]);

  const segments = layout
    ? buildSegments(
        items.length,
        [range, ...(active >= 0 ? [{ start: active, end: active + 1 }] : [])],
        (index) => layout.offsets[index],
      )
    : null;

  const renderEntry = (item: OverlayMenuItem, index: number) =>
    item.separator ? (
      <div key={index} className="ov-menu__sep" role="separator" />
    ) : (
      <MenuRow
        key={index}
        item={item}
        level={level}
        index={index}
        active={active === index}
        expanded={expanded === index}
        posInSet={layout ? layout.positions[index] : undefined}
        setSize={layout ? layout.setSize : undefined}
        onHover={onHover}
        onActivate={onActivate}
      />
    );

  return (
    <div
      ref={panelRef}
      className="ov-menu"
      role="menu"
      data-level={level}
      data-virtual={layout ? 'true' : undefined}
      onMouseEnter={onEnterPanel}
      onScroll={layout ? (event) => updateRange(event.currentTarget, range) : undefined}
    >
      {segments
        ? segments.map((seg) =>
            seg.kind === 'spacer'
              ? <div key={`spacer-${seg.start}`} role="presentation" aria-hidden="true" style={{ height: seg.height }} />
              : renderEntry(items[seg.index], seg.index),
          )
        : items.map(renderEntry)}
    </div>
  );
}

interface MenuRowProps {
  item: OverlayMenuItem;
  level: number;
  index: number;
  active: boolean;
  expanded: boolean;
  posInSet?: number;
  setSize?: number;
  onHover: (level: number, index: number, x: number, y: number, entered?: boolean) => void;
  onActivate: (level: number, index: number) => void;
}

const MenuRow = memo(function MenuRow({ item, level, index, active, expanded, posInSet, setSize, onHover, onActivate }: MenuRowProps) {
  const hasSubmenu = Boolean(item.submenu?.length);
  return (
    <div
      id={rowId(level, index)}
      role={item.checked !== undefined ? 'menuitemcheckbox' : 'menuitem'}
      aria-checked={item.checked}
      aria-disabled={item.disabled || undefined}
      aria-haspopup={hasSubmenu ? 'menu' : undefined}
      aria-expanded={hasSubmenu ? expanded : undefined}
      aria-posinset={posInSet}
      aria-setsize={setSize}
      data-index={index}
      className={cx('ov-menu__item', active && 'is-active', item.disabled && 'is-disabled', item.danger && 'is-danger')}
      onMouseEnter={(event) => onHover(level, index, event.clientX, event.clientY, true)}
      onMouseMove={(event) => onHover(level, index, event.clientX, event.clientY)}
      onWheel={(event) => onHover(level, index, event.clientX, event.clientY)}
      onClick={() => onActivate(level, index)}
    >
      <MenuRowContent item={item} />
    </div>
  );
});

const MenuRowContent = memo(function MenuRowContent({ item }: { item: OverlayMenuItem }) {
  const Icon = resolveIcon(item.icon);
  return (
    <>
      <span className="ov-menu__icon" aria-hidden>
        {item.swatch ? (
          <span className="ov-swatch" style={{ background: item.swatch }} />
        ) : item.glyph ? (
          <span className="ov-menu__glyph">{item.glyph}</span>
        ) : Icon ? (
          // createElement: the icon is looked up from a static table, not created here.
          createElement(Icon, { size: 14, strokeWidth: 1.75 })
        ) : null}
      </span>
      <span className="ov-menu__label truncate">{item.label}</span>
      {item.checked && <Check className="ov-menu__check" size={13} strokeWidth={2} aria-hidden />}
      {item.hint && <span className="ov-menu__hint">{item.hint}</span>}
      {Boolean(item.submenu?.length) && <ChevronRight className="ov-menu__chevron" size={13} strokeWidth={1.75} aria-hidden />}
    </>
  );
});
