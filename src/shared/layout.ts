// N-ary split layout tree. Operations are pure and share unchanged branches.

import type { LayoutNode, PaneNode, SplitDirection, SplitNode } from './session';

export type Edge = 'left' | 'right' | 'up' | 'down';

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export const MIN_PANE_FRACTION = 0.05;

export function paneLeaf(paneId: string): PaneNode {
  return { type: 'pane', paneId };
}

export function listPaneIds(node: LayoutNode): string[] {
  if (node.type === 'pane') {
    return [node.paneId];
  }
  const ids: string[] = [];
  appendPaneIds(node, ids);
  return ids;
}

function appendPaneIds(node: SplitNode, ids: string[]) {
  for (const child of node.children) {
    if (child.type === 'pane') {
      ids.push(child.paneId);
    } else {
      appendPaneIds(child, ids);
    }
  }
}

export function containsPane(node: LayoutNode, paneId: string): boolean {
  if (node.type === 'pane') {
    return node.paneId === paneId;
  }

  return node.children.some((child) => containsPane(child, paneId));
}

/** A balanced grid with `columns` x `rows` cells (n-ary, so every column has equal width). */
export function buildGrid(paneIds: string[], columns: number): LayoutNode {
  if (paneIds.length === 1) {
    return paneLeaf(paneIds[0]);
  }

  const safeColumns = Math.max(1, Math.min(columns, paneIds.length));
  const rowCount = Math.ceil(paneIds.length / safeColumns);
  const rows: LayoutNode[] = [];

  for (let rowIndex = 0; rowIndex < rowCount; rowIndex += 1) {
    const ids = paneIds.slice(rowIndex * safeColumns, rowIndex * safeColumns + safeColumns);
    rows.push(ids.length === 1 ? paneLeaf(ids[0]) : split('row', ids.map(paneLeaf)));
  }

  return rows.length === 1 ? rows[0] : split('column', rows);
}

function split(direction: SplitDirection, children: LayoutNode[], sizes?: number[]): SplitNode {
  return {
    type: 'split',
    direction,
    children,
    sizes: sizes && sizes.length === children.length ? normalizeSizes(sizes) : children.map(() => 1 / children.length),
  };
}

export function normalizeSizes(sizes: number[]): number[] {
  const clean: number[] = [];
  let total = 0;
  for (const size of sizes) {
    const value = Number.isFinite(size) && size > 0 ? size : 0;
    clean.push(value);
    total += value;
  }
  if (total <= 0) {
    return clean.fill(1 / sizes.length);
  }
  if (total !== 1) {
    for (let index = 0; index < clean.length; index += 1) {
      clean[index] /= total;
    }
  }
  return clean;
}

function edgeDirection(edge: Edge): SplitDirection {
  return edge === 'left' || edge === 'right' ? 'row' : 'column';
}

function edgeIsAfter(edge: Edge): boolean {
  return edge === 'right' || edge === 'down';
}

function mapChildren(node: SplitNode, visit: (child: LayoutNode) => LayoutNode): SplitNode {
  let children = node.children;
  for (let index = 0; index < children.length; index += 1) {
    const child = children[index];
    const next = visit(child);
    if (next !== child) {
      if (children === node.children) {
        children = children.slice();
      }
      children[index] = next;
    }
  }
  return children === node.children ? node : { ...node, children };
}

/**
 * Inserts `newPaneId` next to `targetPaneId`. When the target's parent split
 * already runs in the requested direction the new pane becomes a sibling (so
 * repeated "split right" yields equal columns instead of nested halves).
 */
export function splitPane(tree: LayoutNode, targetPaneId: string, newPaneId: string, edge: Edge, fraction = 0.5): LayoutNode {
  const direction = edgeDirection(edge);
  const after = edgeIsAfter(edge);
  const newFraction = Math.min(0.9, Math.max(0.1, fraction));
  const isTarget = (child: LayoutNode) => child.type === 'pane' && child.paneId === targetPaneId;

  const visit = (node: LayoutNode): LayoutNode => {
    if (node.type === 'pane') {
      if (node.paneId !== targetPaneId) {
        return node;
      }

      const children = after ? [node, paneLeaf(newPaneId)] : [paneLeaf(newPaneId), node];
      const sizes = after ? [1 - newFraction, newFraction] : [newFraction, 1 - newFraction];
      return split(direction, children, sizes);
    }

    const directIndex = node.direction === direction ? node.children.findIndex(isTarget) : -1;
    if (directIndex >= 0) {
      const children = [...node.children];
      const sizes = [...node.sizes];
      const targetSize = sizes[directIndex];
      const insertedSize = targetSize * newFraction;
      sizes[directIndex] = targetSize - insertedSize;
      const insertAt = after ? directIndex + 1 : directIndex;
      children.splice(insertAt, 0, paneLeaf(newPaneId));
      sizes.splice(insertAt, 0, insertedSize);
      return { ...node, children, sizes: normalizeSizes(sizes) };
    }

    return mapChildren(node, visit);
  };

  return visit(tree);
}

/** Removes a pane; returns null when the tree becomes empty. */
export function removePane(tree: LayoutNode, paneId: string): LayoutNode | null {
  if (tree.type === 'pane') {
    return tree.paneId === paneId ? null : tree;
  }

  let children = tree.children;
  let sizes = tree.sizes;
  let needsMerge = false;
  // Walk backward so removing a child leaves the remaining indexes intact.
  for (let index = tree.children.length - 1; index >= 0; index -= 1) {
    const child = tree.children[index];
    const next = removePane(child, paneId);
    needsMerge ||= next?.type === 'split' && next.direction === tree.direction;
    if (next === child) {
      continue;
    }
    if (children === tree.children) {
      children = children.slice();
    }
    if (next) {
      children[index] = next;
    } else {
      children.splice(index, 1);
      if (sizes === tree.sizes) {
        sizes = sizes.slice();
      }
      sizes.splice(index, 1);
    }
  }

  if (!children.length) {
    return null;
  }

  if (children.length === 1) {
    return children[0];
  }

  if (sizes !== tree.sizes) {
    sizes = normalizeSizes(sizes);
  }
  const result = children === tree.children ? tree : { ...tree, children, sizes };
  return needsMerge ? flattenLevel(result) : result;
}

/** Merges nested splits that run in the same direction as their parent. */
export function flatten(node: LayoutNode): LayoutNode {
  return node.type === 'pane' ? node : flattenLevel(mapChildren(node, flatten));
}

/** The children have already been flattened by the caller's bottom-up walk. */
function flattenLevel(node: SplitNode): LayoutNode {
  const children: LayoutNode[] = [];
  const sizes: number[] = [];
  node.children.forEach((child, index) => {
    const size = node.sizes[index] ?? 1 / node.children.length;
    if (child.type === 'split' && child.direction === node.direction) {
      child.children.forEach((grandChild, grandIndex) => {
        children.push(grandChild);
        sizes.push(size * (child.sizes[grandIndex] ?? 1 / child.children.length));
      });
    } else {
      children.push(child);
      sizes.push(size);
    }
  });

  if (children.length === 1) {
    return children[0];
  }

  return { ...node, children, sizes: normalizeSizes(sizes) };
}

export function equalize(node: LayoutNode): LayoutNode {
  if (node.type === 'pane') {
    return node;
  }

  return { ...node, children: node.children.map(equalize), sizes: node.children.map(() => 1 / node.children.length) };
}

/** Replaces the sizes of the split found at `path` (child indexes from the root). */
export function setSizesAtPath(tree: LayoutNode, path: number[], sizes: number[]): LayoutNode {
  const visit = (node: LayoutNode, depth: number): LayoutNode => {
    if (node.type === 'pane') {
      return node;
    }
    if (depth === path.length) {
      if (sizes.length !== node.children.length) {
        return node;
      }
      const clamped = clampSizes(sizes);
      return clamped.every((size, index) => size === node.sizes[index]) ? node : { ...node, sizes: clamped };
    }
    const index = path[depth];
    const child = node.children[index];
    if (!child) {
      return node;
    }
    const next = visit(child, depth + 1);
    return next === child ? node : { ...node, children: node.children.with(index, next) };
  };
  return visit(tree, 0);
}

function clampSizes(sizes: number[]): number[] {
  const normalized = normalizeSizes(sizes);
  if (normalized.every((size) => size >= MIN_PANE_FRACTION)) {
    return normalized;
  }

  return normalizeSizes(normalized.map((size) => Math.max(size, MIN_PANE_FRACTION)));
}

/**
 * Grows/shrinks the pane towards `edge` by `delta` (fraction of the parent).
 * Walks up to the nearest split in the matching orientation where the pane
 * has a neighbour on that side.
 */
export function resizePane(tree: LayoutNode, paneId: string, edge: Edge, delta = 0.05): LayoutNode {
  const direction = edgeDirection(edge);
  const towardsEnd = edgeIsAfter(edge);

  // A miss returns null. When we find the pane, walk back up once until the
  // first eligible divider, without searching each subtree again.
  const visit = (node: LayoutNode): { node: LayoutNode; handled: boolean } | null => {
    if (node.type === 'pane') {
      return node.paneId === paneId ? { node, handled: false } : null;
    }

    for (let index = 0; index < node.children.length; index += 1) {
      const child = node.children[index];
      const inner = visit(child);
      if (!inner) {
        continue;
      }
      if (inner.handled) {
        return { node: inner.node === child ? node : { ...node, children: node.children.with(index, inner.node) }, handled: true };
      }

      const neighbour = towardsEnd ? index + 1 : index - 1;
      if (node.direction !== direction || neighbour < 0 || neighbour >= node.children.length) {
        return { node, handled: false };
      }
      const available = node.sizes[neighbour] - MIN_PANE_FRACTION;
      const applied = Math.max(-(node.sizes[index] - MIN_PANE_FRACTION), Math.min(delta, available));
      if (applied === 0) {
        return { node, handled: true };
      }
      const sizes = [...node.sizes];
      sizes[index] += applied;
      sizes[neighbour] -= applied;
      return { node: { ...node, sizes: normalizeSizes(sizes) }, handled: true };
    }
    return null;
  };

  return visit(tree)?.node ?? tree;
}

export function swapPanes(tree: LayoutNode, firstPaneId: string, secondPaneId: string): LayoutNode {
  const visit = (node: LayoutNode): LayoutNode => {
    if (node.type === 'split') {
      return mapChildren(node, visit);
    }
    if (node.paneId === firstPaneId) {
      return paneLeaf(secondPaneId);
    }
    if (node.paneId === secondPaneId) {
      return paneLeaf(firstPaneId);
    }
    return node;
  };
  return firstPaneId === secondPaneId ? tree : visit(tree);
}

/** Moves a pane next to another pane (drag & drop). */
export function movePane(tree: LayoutNode, paneId: string, targetPaneId: string, edge: Edge): LayoutNode {
  if (paneId === targetPaneId) {
    return tree;
  }

  const without = removePane(tree, paneId);
  if (!without || !containsPane(without, targetPaneId)) {
    return tree;
  }

  return splitPane(without, targetPaneId, paneId, edge);
}

/** Normalized rectangles (0..1) for every pane. */
export function computeRects(tree: LayoutNode, rect: Rect = { x: 0, y: 0, width: 1, height: 1 }): Map<string, Rect> {
  const rects = new Map<string, Rect>();

  const visit = (node: LayoutNode, area: Rect) => {
    if (node.type === 'pane') {
      rects.set(node.paneId, area);
      return;
    }

    let offset = 0;
    node.children.forEach((child, index) => {
      const size = node.sizes[index] ?? 1 / node.children.length;
      const childRect =
        node.direction === 'row'
          ? { x: area.x + area.width * offset, y: area.y, width: area.width * size, height: area.height }
          : { x: area.x, y: area.y + area.height * offset, width: area.width, height: area.height * size };
      offset += size;
      visit(child, childRect);
    });
  };

  visit(tree, rect);
  return rects;
}

/** The pane spatially adjacent to `paneId` in `edge` direction, if any. */
export function findNeighbour(tree: LayoutNode, paneId: string, edge: Edge): string | null {
  const rects = computeRects(tree);
  const origin = rects.get(paneId);
  if (!origin) {
    return null;
  }

  const epsilon = 1e-6;
  let best: { id: string; distance: number; overlap: number } | null = null;

  for (const [candidateId, candidate] of rects) {
    if (candidateId === paneId) {
      continue;
    }

    let distance: number;
    let overlap: number;
    if (edge === 'left' || edge === 'right') {
      distance = edge === 'right' ? candidate.x - (origin.x + origin.width) : origin.x - (candidate.x + candidate.width);
      overlap = Math.min(origin.y + origin.height, candidate.y + candidate.height) - Math.max(origin.y, candidate.y);
    } else {
      distance = edge === 'down' ? candidate.y - (origin.y + origin.height) : origin.y - (candidate.y + candidate.height);
      overlap = Math.min(origin.x + origin.width, candidate.x + candidate.width) - Math.max(origin.x, candidate.x);
    }

    if (distance < -epsilon || overlap <= epsilon) {
      continue;
    }

    if (!best || distance < best.distance - epsilon || (Math.abs(distance - best.distance) <= epsilon && overlap > best.overlap)) {
      best = { id: candidateId, distance, overlap };
    }
  }

  return best?.id ?? null;
}

/** Chooses the split edge for "auto" splits based on the pane's pixel aspect ratio. */
export function autoSplitEdge(widthPx: number, heightPx: number): Edge {
  return widthPx >= heightPx * 1.6 ? 'right' : 'down';
}

/** Validates an untrusted tree against known pane ids; returns null if unusable. */
export function sanitizeLayout(input: unknown, validPaneIds: Set<string>): LayoutNode | null {
  if (!input || typeof input !== 'object') {
    return null;
  }

  const candidate = input as Partial<LayoutNode> & { children?: unknown[]; sizes?: unknown[] };
  if (candidate.type === 'pane') {
    return typeof candidate.paneId === 'string' && validPaneIds.has(candidate.paneId) ? paneLeaf(candidate.paneId) : null;
  }

  if (candidate.type === 'split' && Array.isArray(candidate.children)) {
    const direction: SplitDirection = candidate.direction === 'column' ? 'column' : 'row';
    const rawSizes = Array.isArray(candidate.sizes) ? candidate.sizes : [];
    const children: LayoutNode[] = [];
    const sizes: number[] = [];
    candidate.children.forEach((child, index) => {
      const sanitized = sanitizeLayout(child, validPaneIds);
      if (sanitized) {
        children.push(sanitized);
        const size = rawSizes[index];
        sizes.push(typeof size === 'number' ? size : 0);
      }
    });

    if (!children.length) {
      return null;
    }

    if (children.length === 1) {
      return children[0];
    }

    return flattenLevel({ type: 'split', direction, children, sizes: normalizeSizes(sizes) });
  }

  return null;
}
