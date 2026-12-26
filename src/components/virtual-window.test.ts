import { describe, expect, it } from 'vitest';

import { buildSegments, indexAtOffset, mergeRanges, planWindow } from './virtual-window';

describe('planWindow', () => {
  it('keeps small wheel steps within the mounted rows and updates before large jumps paint', () => {
    const initial = planWindow(0, 20, 56)!;
    expect(initial).toEqual({ range: { start: 0, end: 76 }, jumped: false });
    expect(planWindow(6, 26, 56, initial.range)).toBeNull();
    expect(planWindow(9, 29, 56, initial.range)).toEqual({ range: { start: 0, end: 85 }, jumped: false });
    const jump = planWindow(200, 220, 56, initial.range)!;
    expect(jump).toEqual({ range: { start: 144, end: 276 }, jumped: true });
    expect(planWindow(0, 20, 56, jump.range)).toEqual({ range: initial.range, jumped: true });
  });

  it('updates after a warning banner above a list collapses without scrolling', () => {
    const covered = planWindow(0, 1, 56)!;
    expect(planWindow(0, 20, 56, covered.range)?.range).toEqual({ start: 0, end: 76 });
  });
});

describe('mergeRanges', () => {
  it('clamps, sorts, and merges overlapping or touching ranges', () => {
    expect(mergeRanges(100, [
      { start: 50, end: 60 },
      { start: -5, end: 2 },
      { start: 2, end: 5 },
      { start: 55, end: 120 },
      { start: 10, end: 10 },
    ])).toEqual([
      { start: 0, end: 5 },
      { start: 50, end: 100 },
    ]);
  });
});

describe('buildSegments', () => {
  const rowOffset = (index: number) => (index <= 0 ? 0 : index * 35 - 1);
  const rowHeight = (index: number) => (index === 0 ? 34 : 35);

  it('preserves exact total height across any pinned + viewport ranges', () => {
    const count = 5000;
    const expectedTotal = rowOffset(count);
    for (const ranges of [
      [{ start: 0, end: 1 }, { start: 4999, end: 5000 }, { start: 0, end: 30 }],
      [{ start: 0, end: 1 }, { start: 4999, end: 5000 }, { start: 2000, end: 2030 }],
      [{ start: 0, end: 1 }, { start: 4999, end: 5000 }, { start: 5, end: 8 }, { start: 2000, end: 2030 }],
      [{ start: 0, end: 1 }, { start: 4999, end: 5000 }, { start: 4970, end: 5000 }],
      [{ start: 10, end: 20 }],
    ]) {
      const segments = buildSegments(count, ranges, rowOffset);
      const total = segments.reduce((sum, seg) => sum + (seg.kind === 'spacer' ? seg.height : rowHeight(seg.index)), 0);
      expect(total).toBe(expectedTotal);
    }
  });

  it('places pinned focused row + neighbors at exact geometric offsets', () => {
    const segments = buildSegments(100, [
      { start: 0, end: 1 },
      { start: 99, end: 100 },
      { start: 49, end: 52 },
      { start: 10, end: 12 },
    ], rowOffset);

    let y = 0;
    for (const seg of segments) {
      if (seg.kind === 'spacer') {
        y += seg.height;
      } else {
        expect(y).toBe(rowOffset(seg.index));
        y += rowHeight(seg.index);
      }
    }
    expect(y).toBe(rowOffset(100));
  });

  it('handles empty lists and full ranges without spacers', () => {
    expect(buildSegments(0, [{ start: 0, end: 10 }], rowOffset)).toEqual([]);
    const full = buildSegments(3, [{ start: 0, end: 3 }], rowOffset);
    expect(full).toEqual([
      { kind: 'item', index: 0 },
      { kind: 'item', index: 1 },
      { kind: 'item', index: 2 },
    ]);
  });
});

describe('indexAtOffset', () => {
  it('finds the item containing y with mixed item and separator heights', () => {
    // 3 items (26px), 1 separator (9px), 2 items (26px)
    const offsets = [0, 26, 52, 78, 87, 113, 139];
    expect(indexAtOffset(offsets, 6, -10)).toBe(0);
    expect(indexAtOffset(offsets, 6, 0)).toBe(0);
    expect(indexAtOffset(offsets, 6, 25)).toBe(0);
    expect(indexAtOffset(offsets, 6, 26)).toBe(1);
    expect(indexAtOffset(offsets, 6, 78)).toBe(3);
    expect(indexAtOffset(offsets, 6, 86)).toBe(3);
    expect(indexAtOffset(offsets, 6, 87)).toBe(4);
    expect(indexAtOffset(offsets, 6, 500)).toBe(5);
  });
});
