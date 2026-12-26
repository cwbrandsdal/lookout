// ConPTY inherits a cursor, but its rows above that cursor are blank. When
// xterm reflows a short history it moves the cursor unless there's already
// scrollback. Reserve one row plus room for soft wraps to unwrap on widening.
// Use LF at the bottom (not CSI S, which discards lines), then home. This
// leaves the previous output visible and the initial prompt in its usual place.
const BOTTOM = '\x1b[32767;1H';
const HOME = '\x1b[H';

export function anchorHistory(data: string, rows: number): string {
  return rows ? BOTTOM + '\n'.repeat(rows) + HOME + data : data;
}

/** Only recognize the preamble we emit, never blank lines from user output. */
export function historyPadding(data: string): number {
  if (!data.startsWith(BOTTOM)) return 0;
  let end = BOTTOM.length;
  while (data[end] === '\n') end++;
  return data.startsWith(HOME, end) ? end - BOTTOM.length : 0;
}
