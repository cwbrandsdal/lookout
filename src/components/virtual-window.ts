// Pure range and spacer planning for large virtualized lists and menus.

export interface IndexRange {
  start: number;
  end: number;
}

// Avoid windowing small collections that can fit in the overscan alone.
export const WINDOW_THRESHOLD = 128;

/** Keep the mounted rows stable across small wheel steps. A thumb jump
 * must mount fresh rows synchronously before Chromium's next paint. */
export function planWindow(first: number, end: number, overscan: number, current?: IndexRange) {
  const start = Math.max(0, first - overscan);
  const stop = end + overscan;
  if (current && Math.abs(start - current.start) < 8 && Math.abs(stop - current.end) < 8) return null;
  const jumped = current !== undefined && (first < current.start || end > current.end
    || Math.abs(start - current.start) > overscan / 2 || Math.abs(stop - current.end) > overscan / 2);
  return { range: { start, end: stop }, jumped };
}

export type VirtualSegment =
  | { kind: 'spacer'; start: number; height: number }
  | { kind: 'item'; index: number };

/** Clamps ranges to `[0, count]` and merges overlapping or adjacent intervals. */
export function mergeRanges(count: number, ranges: readonly IndexRange[]): IndexRange[] {
  const valid = ranges
    .map((r) => ({ start: Math.max(0, Math.min(count, r.start)), end: Math.max(0, Math.min(count, r.end)) }))
    .filter((r) => r.start < r.end)
    .sort((a, b) => a.start - b.start);
  const merged: IndexRange[] = [];
  for (const range of valid) {
    const prev = merged.at(-1);
    if (prev && range.start <= prev.end) prev.end = Math.max(prev.end, range.end);
    else merged.push(range);
  }
  return merged;
}

/** Alternating spacer and item segments; `offsetAt(count)` is total height. */
export function buildSegments(count: number, ranges: readonly IndexRange[], offsetAt: (index: number) => number): VirtualSegment[] {
  if (count <= 0) return [];
  const segments: VirtualSegment[] = [];
  let cursor = 0;
  for (const range of mergeRanges(count, ranges)) {
    const gap = offsetAt(range.start) - offsetAt(cursor);
    if (range.start > cursor && gap > 0) segments.push({ kind: 'spacer', start: cursor, height: gap });
    for (let index = range.start; index < range.end; index += 1) segments.push({ kind: 'item', index });
    cursor = range.end;
  }
  const tail = offsetAt(count) - offsetAt(cursor);
  if (cursor < count && tail > 0) segments.push({ kind: 'spacer', start: cursor, height: tail });
  return segments;
}

/** Largest item index in `[0, count - 1]` with `offsets[index] <= y`. */
export function indexAtOffset(offsets: ArrayLike<number>, count: number, y: number): number {
  if (count <= 0 || y <= 0) return 0;
  let lo = 0;
  let hi = count - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (offsets[mid] <= y) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}
