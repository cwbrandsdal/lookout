// Fast path for the common scrollback prefix of an xterm snapshot. The
// upstream serializer still owns the viewport, modes, cursor, alternate
// screen and anything we can't reproduce byte-for-byte. Keep the differential
// tests in sync with the pinned @xterm/headless and @xterm/addon-serialize.
import type { ISerializeOptions, SerializeAddon } from '@xterm/addon-serialize';
import type { Terminal } from '@xterm/headless';

type NormalBuffer = Terminal['buffer']['normal'];
type Line = NonNullable<ReturnType<NormalBuffer['getLine']>>;
type Cell = ReturnType<NormalBuffer['getNullCell']>;

const CHUNK = 16_384;
const MIN_SCROLLBACK = 65;
const MAX_ROWS_WITHOUT_CUT = 64;
const SGR_SEPARATOR = 59;
// Enough space for a cursor movement, both palette colors, bold + dim and
// one character. Combined characters have a separate length check.
const FLUSH_AT = CHUNK - 64;
const LITTLE_ENDIAN = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;

function append(out: Uint16Array, pos: number, text: string): number {
  for (let i = 0; i < text.length; i++) out[pos++] = text.charCodeAt(i);
  return pos;
}

function color(out: Uint16Array, pos: number, base: number, index: number): number {
  if (index < 0) return append(out, pos, base === 30 ? '39' : '49');
  if (index < 16) return append(out, pos, String(index < 8 ? base + index : base + 60 + (index - 8)));
  pos = append(out, pos, base === 30 ? '38;5;' : '48;5;');
  return append(out, pos, String(index));
}

class Style {
  fgMode = 0;
  bgMode = 0;
  fg = -1;
  bg = -1;
  flags = 0;

  reset(out: Uint16Array, pos: number): number {
    this.fgMode = this.bgMode = this.flags = 0;
    this.fg = this.bg = -1;
    return append(out, pos, '\x1b[0m');
  }

  change(cell: Cell, out: Uint16Array, pos: number, gap: number): number {
    if (gap) pos = append(out, pos, '\x1b[' + gap + 'C');
    if (cell.isAttributeDefault()) return this.reset(out, pos);
    if (cell.isFgRGB() || cell.isBgRGB() || cell.isInverse() || cell.isUnderline() || cell.isOverline() ||
        cell.isBlink() || cell.isInvisible() || cell.isItalic() || cell.isStrikethrough()) return -1;
    const fgMode = cell.getFgColorMode(), fg = cell.getFgColor();
    const bgMode = cell.getBgColorMode(), bg = cell.getBgColor();
    const flags = (cell.isBold() ? 1 : 0) | (cell.isDim() ? 2 : 0);
    if (!fgMode && !bgMode && !flags) return -1;
    const foreground = fgMode !== this.fgMode || fg !== this.fg;
    const background = bgMode !== this.bgMode || bg !== this.bg;
    const diff = flags ^ this.flags;
    if (!foreground && !background && !diff) return pos;

    // Mirror the addon's SGR ordering, including separate 22s for bold and dim.
    pos = append(out, pos, '\x1b[');
    if (foreground) pos = color(out, pos, 30, fg);
    if (background) {
      if (foreground) out[pos++] = SGR_SEPARATOR;
      pos = color(out, pos, 40, bg);
    }
    if (diff & 1) {
      if (foreground || background) out[pos++] = SGR_SEPARATOR;
      pos = append(out, pos, flags & 1 ? '1' : '22');
    }
    if (diff & 2) {
      if (foreground || background || (diff & 1)) out[pos++] = SGR_SEPARATOR;
      pos = append(out, pos, flags & 2 ? '2' : '22');
    }
    out[pos++] = 109; // m
    this.fgMode = fgMode;
    this.bgMode = bgMode;
    this.fg = fg;
    this.bg = bg;
    this.flags = flags;
    return pos;
  }
}

// Avoid building strings one character at a time. Use getChars verbatim
// for combined and wide characters, even after switching Unicode providers.
function scanRow(
  line: Line,
  cell: Cell,
  state: Style,
  u16: Uint16Array,
  buf: Buffer,
  chunks: string[],
  pos: number,
): number {
  let gap = 0;
  const len = line.length;
  for (let x = 0; x < len; x += 1) {
    if (!line.getCell(x, cell)) return -1;
    const width = cell.getWidth();
    if (width === 0) continue; // Placeholder cell after a wide glyph.

    const chars = cell.getChars();
    if (chars === '') {
      if (state.bgMode !== 0) {
        // Upstream resets active background on an empty default cell (SGR 0) before counting it.
        if (!cell.isAttributeDefault()) return -1;
        if (pos >= FLUSH_AT) {
          chunks.push(buf.toString('utf16le', 0, pos * 2));
          pos = 0;
        }
        pos = state.reset(u16, pos);
      } else if (!cell.isBgDefault()) {
        return -1;
      }
      gap += width;
      continue;
    }

    if (pos >= FLUSH_AT) {
      chunks.push(buf.toString('utf16le', 0, pos * 2));
      pos = 0;
    }

    if (!cell.isAttributeDefault() || (state.fgMode | state.bgMode | state.flags) !== 0) {
      pos = state.change(cell, u16, pos, gap);
      if (pos < 0) return -1;
      gap = 0;
    } else if (gap > 0) {
      pos = append(u16, pos, '\x1b[' + gap + 'C');
      gap = 0;
    }

    if (chars.length === 1) {
      u16[pos++] = chars.charCodeAt(0);
    } else if (pos + chars.length <= CHUNK) {
      pos = append(u16, pos, chars);
    } else {
      chunks.push(buf.toString('utf16le', 0, pos * 2), chars);
      pos = 0;
    }
  }

  return state.bgMode === 0 ? pos : -1;
}

export function compactSerializeTerminal(term: Terminal, addon: SerializeAddon, options?: ISerializeOptions): string {
  const cap = options?.scrollback;
  if (!LITTLE_ENDIAN || options?.range !== undefined || (cap !== undefined && (!Number.isInteger(cap) || cap < 0))) {
    return addon.serialize(options);
  }
  const normal = term.buffer.normal;
  const { cols, rows } = term;
  const first = cap === undefined ? 0 : Math.max(0, normal.length - cap - rows);
  if (normal.length - first < rows + MIN_SCROLLBACK) return addon.serialize(options);
  const cell = normal.getNullCell();
  // The addon's initial background reference points to the top-left cell.
  if (!normal.getLine(0)?.getCell(0, cell)?.isBgDefault()) return addon.serialize(options);

  const parts: string[] = [];
  const state = new Style();
  const units = new Uint16Array(CHUNK);
  const buf = Buffer.from(units.buffer);
  let pos = 0;
  // Only split after an unstyled hard break. Leave a full screen of
  // validated default backgrounds before any unusual row so the addon's
  // background-color erase behavior and final-row trimming still match.
  const chunkIndices = new Uint32Array(rows);
  const offsets = new Uint16Array(rows); // 0 is never a cut (always after CRLF).
  let cut = first, chunk = 0, offset = 0, sinceCut = 0;
  let line = normal.getLine(first);
  for (let y = first; y < normal.length - 1; y++) {
    const next = normal.getLine(y + 1);
    if (!line || !next || line.length !== cols) break;
    pos = scanRow(line, cell, state, units, buf, parts, pos);
    if (pos < 0) break;
    // Delegate forced and double-width wraps, which can require explicit
    // erases and cursor adjustments. The last cell is still in 'cell'.
    if (next.isWrapped && (cell.getWidth() !== 1 || !cell.getChars() ||
        next.getCell(0, cell)?.getWidth() !== 1 || !cell.getChars() || !cell.isBgDefault())) break;
    if (!next.isWrapped) {
      if (pos >= FLUSH_AT) {
        parts.push(buf.toString('utf16le', 0, pos * 2));
        pos = 0;
      }
      units[pos++] = 13;
      units[pos++] = 10;
    }
    // A ring keeps just one screen of candidate cuts, even with a
    // million lines of scrollback. The overwritten cut is now safe.
    const slot = (y - first) % rows;
    if (offsets[slot]) {
      cut = y + 1 - rows;
      chunk = chunkIndices[slot];
      offset = offsets[slot];
    }
    const clean = !next.isWrapped && !state.fgMode && !state.flags;
    chunkIndices[slot] = parts.length;
    offsets[slot] = clean ? pos : 0;
    sinceCut = clean ? 0 : sinceCut + 1;
    if (sinceCut > MAX_ROWS_WITHOUT_CUT) break;
    line = next;
  }
  if (cut === first) return addon.serialize(options);
  const suffix = addon.serialize({
    scrollback: normal.length - cut - rows,
    excludeModes: options?.excludeModes,
    excludeAltBuffer: options?.excludeAltBuffer,
  });
  // An unsupported row can appear after the chunk containing the last
  // safe boundary has been flushed. Trim that chunk or the current buffer.
  const last = parts[chunk]?.slice(0, offset) ?? buf.toString('utf16le', 0, offset * 2);
  parts.length = chunk;
  parts.push(last, suffix);
  return parts.join('');
}
