import { Fragment, memo, useMemo, type PointerEvent as ReactPointerEvent } from 'react';

import type { LayoutNode, SplitNode } from '../shared/session';
import { setSplitSizes } from '../state/actions';
import { patchUi, useApp, type TabRuntime } from '../state/store';
import { snapFraction } from './drop-zones';
import { PaneView } from './PaneView';
import { trackResize } from './ui-helpers';

export const PaneGrid = memo(function PaneGrid({ tab }: { tab: TabRuntime }) {
  const paneHeaders = useApp((state) => state.settings.window.paneHeaders);
  const multi = useMemo(() => Object.keys(tab.panes).length > 1, [tab.panes]);
  const showHeaders = paneHeaders === 'always' || (paneHeaders === 'auto' && multi && !tab.zoomedPaneId);

  if (tab.zoomedPaneId && tab.panes[tab.zoomedPaneId]) {
    return (
      <div className="grid">
        <PaneView
          broadcast={tab.broadcast}
          key={tab.zoomedPaneId}
          multi={false}
          paneId={tab.zoomedPaneId}
          showHeader={paneHeaders === 'always'}
          spec={tab.panes[tab.zoomedPaneId]}
          tabId={tab.id}
          zoomed
        />
      </div>
    );
  }

  return (
    <div className={`grid ${multi ? 'grid--multi' : ''} ${tab.broadcast ? 'grid--broadcast' : ''}`}>
      <LayoutView
        broadcast={tab.broadcast}
        multi={multi}
        node={tab.layout}
        panes={tab.panes}
        showHeaders={showHeaders}
        tabId={tab.id}
      />
    </div>
  );
});

function nodeKey(node: LayoutNode): string {
  if (node.type === 'pane') {
    return node.paneId;
  }
  let first = node.children[0];
  while (first?.type === 'split') {
    first = first.children[0];
  }
  return `split:${first?.paneId}`;
}

interface LayoutViewProps {
  node: LayoutNode;
  parentPath?: number[];
  position?: number;
  tabId: string;
  panes: TabRuntime['panes'];
  broadcast: boolean;
  multi: boolean;
  showHeaders: boolean;
}

// Resizing replaces only the path to the affected split. Pass stable paths
// and individual tab fields so the other branches can skip the entire render.
const LayoutView = memo(function LayoutBranch({ node, parentPath, position, ...grid }: LayoutViewProps) {
  const path = useMemo(() => parentPath && position !== undefined ? [...parentPath, position] : [], [parentPath, position]);
  if (node.type === 'pane') {
    return (
      <PaneView
        broadcast={grid.broadcast}
        multi={grid.multi}
        paneId={node.paneId}
        showHeader={grid.showHeaders}
        spec={grid.panes[node.paneId]}
        tabId={grid.tabId}
      />
    );
  }

  return (
    <div className={`split split--${node.direction}`}>
      {node.children.map((child, index) => (
        <Fragment key={nodeKey(child)}>
          <div className="split__cell" style={{ flexGrow: node.sizes[index] ?? 1, flexBasis: 0 }}>
            <LayoutView {...grid} node={child} parentPath={path} position={index} />
          </div>
          {index < node.children.length - 1 ? <Divider index={index} node={node} path={path} tabId={grid.tabId} /> : null}
        </Fragment>
      ))}
    </div>
  );
});

function Divider({ node, path, index, tabId }: { node: SplitNode; path: number[]; index: number; tabId: string }) {
  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    const target = event.currentTarget;
    const container = target.parentElement;
    if (!container || event.button !== 0) {
      return;
    }
    event.preventDefault();
    const horizontal = node.direction === 'row';
    const rect = container.getBoundingClientRect();
    const total = Math.max(1, horizontal ? rect.width : rect.height);
    const start = horizontal ? event.clientX : event.clientY;
    const initial = [...node.sizes];
    const pair = initial[index] + initial[index + 1];
    const minFraction = Math.min(pair / 2, 48 / total);
    let previous = initial[index];

    const move = (moveEvent: PointerEvent) => {
      const delta = ((horizontal ? moveEvent.clientX : moveEvent.clientY) - start) / total;
      let first = Math.min(pair - minFraction, Math.max(minFraction, initial[index] + delta));
      // Magnetic ½ ⅓ ⅔ (of the two panes being resized); hold Alt for free resizing.
      if (!moveEvent.altKey) {
        first = snapFraction(first / pair) * pair;
      }
      if (first === previous) {
        return;
      }
      previous = first;
      const sizes = [...initial];
      sizes[index] = first;
      sizes[index + 1] = pair - first;
      setSplitSizes(tabId, path, sizes);
    };
    trackResize(target, event.pointerId, move, () => {
      patchUi({ resizingTabId: null });
      target.classList.remove('is-dragging');
    });
    target.classList.add('is-dragging');
    patchUi({ resizingTabId: tabId });
  };

  return (
    <div
      className={`divider divider--${node.direction}`}
      onDoubleClick={() => {
        const sizes = [...node.sizes];
        const pair = sizes[index] + sizes[index + 1];
        sizes[index] = pair / 2;
        sizes[index + 1] = pair / 2;
        setSplitSizes(tabId, path, sizes);
      }}
      onPointerDown={onPointerDown}
      title="Drag to resize (snaps to ½ ⅓ ⅔, hold Alt to resize freely) · double-click to even out"
    />
  );
}
