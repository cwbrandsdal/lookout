// Fuzzy matching for the command palette: case-insensitive subsequence match
// with word-boundary, camelCase and contiguity bonuses. The best alignment is
// found with a small DP, so "tab" in "toggle a tab" highlights the contiguous
// "tab" instead of t…a…b scattered across words.

export interface FuzzyMatch {
  score: number;
  /** Ascending indices into the text of the matched characters. */
  positions: number[];
}

const SCORE_MATCH = 1;
const BONUS_START = 10;
const BONUS_BOUNDARY = 8;
const BONUS_CAMEL = 6;
const BONUS_CONSECUTIVE = 5;
const PENALTY_GAP = 0.35;
const PENALTY_LEADING = 0.1;
const MAX_LEADING_PENALTY = 3;
const PENALTY_LENGTH = 0.03;
const MAX_LENGTH_PENALTY = 1.5;
const BONUS_PREFIX = 4;
const BONUS_EXACT = 6;
/** Longer texts are matched on their first MAX_TEXT characters only. */
const MAX_TEXT = 256;

const WORD_CHAR = /[\p{L}\p{N}]/u;

function isLower(char: string): boolean {
  return char !== char.toUpperCase() && char === char.toLowerCase();
}

function isUpper(char: string): boolean {
  return char !== char.toLowerCase() && char === char.toUpperCase();
}

// Most command labels and paths are ASCII. Classify those characters once
// instead of doing Unicode regex and case conversions for every possible hit.
const ASCII_KIND = Array.from({ length: 128 }, (_, code) => {
  const char = String.fromCharCode(code);
  if (isLower(char)) return 'lower';
  if (isUpper(char)) return 'upper';
  return WORD_CHAR.test(char) ? 'digit' : 'separator';
});

function bonusAt(text: string, index: number): number {
  if (index === 0) {
    return BONUS_START;
  }
  const before = ASCII_KIND[text.charCodeAt(index - 1)];
  const here = ASCII_KIND[text.charCodeAt(index)];
  if (before && here) {
    if (before === 'separator' && here !== 'separator') return BONUS_BOUNDARY;
    return before === 'lower' && here === 'upper' ? BONUS_CAMEL : 0;
  }
  const previous = text[index - 1];
  const current = text[index];
  if (!WORD_CHAR.test(previous) && WORD_CHAR.test(current)) {
    return BONUS_BOUNDARY;
  }
  if (isLower(previous) && isUpper(current)) {
    return BONUS_CAMEL;
  }
  return 0;
}

/** Matches one query (spaces are literal) against a text. Returns null when it is not a subsequence. */
export function fuzzyMatch(query: string, text: string): FuzzyMatch | null {
  return matchToken(query.toLowerCase(), text, {});
}

interface MatchBuffers {
  score?: Float64Array;
  from?: Uint16Array;
}

function firstScore(source: string, index: number): number {
  return SCORE_MATCH + bonusAt(source, index) - Math.min(index * PENALTY_LEADING, MAX_LEADING_PENALTY);
}

// Lowercasing can expand a character (e.g. İ becomes i + combining dot).
// Give each resulting code unit the source character for boundary scoring,
// then map the highlights back to the original UTF-16 indices.
function expandedCase(source: string) {
  const offsets: number[] = [];
  for (let i = 0; i < source.length; i += 1) {
    const length = source[i].toLowerCase().length;
    for (let j = 0; j < length; j += 1) offsets.push(i);
  }
  return { source: offsets.map((i) => source[i]).join(''), offsets };
}

function matchToken(q: string, text: string, buffers: MatchBuffers): FuzzyMatch | null {
  const m = q.length;
  if (!m) {
    return { score: 0, positions: [] };
  }

  const original = text.length > MAX_TEXT ? text.slice(0, MAX_TEXT) : text;
  const t = original.toLowerCase();
  const n = t.length;
  if (m > n) {
    return null;
  }

  // Reject non-subsequences before allocating any search state.
  const first = t.indexOf(q[0]);
  if (first < 0) {
    return null;
  }
  let found = first;
  for (let i = 1; i < m; i += 1) {
    found = t.indexOf(q[i], found + 1);
    if (found < 0) {
      return null;
    }
  }

  const expanded = n === original.length ? null : expandedCase(original);
  const source = expanded?.source ?? original;
  const penalty = Math.min((text.length - m) * PENALTY_LENGTH, MAX_LENGTH_PENALTY);
  if (m === 1) {
    // On the first keystroke most rows match. Only score actual occurrences.
    let end = first;
    let best = firstScore(source, end);
    if (end === 0) {
      best += n === 1 ? BONUS_EXACT : BONUS_PREFIX;
    } else {
      for (let j = t.indexOf(q, end + 1); j >= 0; j = t.indexOf(q, j + 1)) {
        const candidate = firstScore(source, j);
        if (candidate > best) {
          best = candidate;
          end = j;
        }
      }
    }
    return { score: best - penalty, positions: [expanded?.offsets[end] ?? end] };
  }

  // A match can only use the span from the first possible start to the
  // last possible end. In row i, column k matches q[i] at first + i + k.
  // This leaves the required space on both sides for the other characters.
  const span = t.lastIndexOf(q[m - 1]) - first + 1;
  const width = span - m + 1;
  // Keep only two score rows and the predecessor columns for highlighting.
  // Reuse both buffers across fields, overwriting every score we read.
  const NEG = Number.NEGATIVE_INFINITY;
  if (!buffers.score || buffers.score.length < 2 * width) {
    buffers.score = new Float64Array(2 * width);
  }
  if (!buffers.from || buffers.from.length < m * width) {
    buffers.from = new Uint16Array(m * width);
  }
  const { score, from } = buffers;

  let row = 0;
  for (let k = 0; k < width; k += 1) {
    const j = first + k;
    score[k] = t[j] === q[0] ? firstScore(source, j) : NEG;
  }

  for (let i = 1; i < m; i += 1) {
    const previousRow = row;
    row = width - row;
    // Earlier columns leave a gap. The same column is an adjacent match.
    let run = NEG;
    let runIndex = -1;
    for (let k = 0; k < width; k += 1) {
      const j = first + i + k;
      run -= PENALTY_GAP;
      if (k > 0) {
        const candidate = score[previousRow + k - 1] - PENALTY_GAP;
        if (candidate > run) {
          run = candidate;
          runIndex = k - 1;
        }
      }
      score[row + k] = NEG;
      if (t[j] !== q[i]) {
        continue;
      }

      let best = run;
      let bestIndex = runIndex;
      const adjacent = score[previousRow + k];
      if (adjacent !== NEG && adjacent + BONUS_CONSECUTIVE >= best) {
        best = adjacent + BONUS_CONSECUTIVE;
        bestIndex = k;
      }
      if (best === NEG) {
        continue;
      }
      score[row + k] = best + SCORE_MATCH + bonusAt(source, j);
      from[i * width + k] = bestIndex;
    }
  }

  let end = -1;
  let total = NEG;
  for (let k = 0; k < width; k += 1) {
    if (score[row + k] > total) {
      total = score[row + k];
      end = k;
    }
  }
  if (end < 0) {
    return null;
  }

  const positions = new Array<number>(m);
  for (let i = m - 1, k = end; i >= 0; i -= 1) {
    positions[i] = first + i + k;
    k = from[i * width + k];
  }

  if (positions[0] === 0 && positions[m - 1] === m - 1) {
    total += m === n ? BONUS_EXACT : BONUS_PREFIX;
  }
  return { score: total - penalty, positions: expanded ? [...new Set(positions.map((i) => expanded.offsets[i]))] : positions };
}

export interface FieldsMatch {
  score: number;
  /** Matched positions per field (same order as the fields passed in). */
  positions: number[][];
}

/**
 * Splits the query on whitespace; every token must match one of the fields
 * (in any order). Each token picks the field where it scores best after
 * weighting, so "right pwsh" matches "Split right with PowerShell".
 */
export function fuzzyMatchFields(query: string, fields: ReadonlyArray<string | undefined>, weights: readonly number[] = []): FieldsMatch | null {
  return createFieldMatcher(query, weights)(fields);
}

/** Prepare once per query, so ranking a list does not re-tokenize for each row. */
export function createFieldMatcher(query: string, weights: readonly number[]) {
  const tokens = query.trim().split(/\s+/).filter(Boolean).map((token) => token.toLowerCase());
  const buffers: MatchBuffers = {};
  return (fields: readonly (string | undefined)[]) => matchFields(tokens, fields, weights, buffers);
}

function matchFields(tokens: string[], fields: readonly (string | undefined)[], weights: readonly number[], buffers: MatchBuffers): FieldsMatch | null {
  let positions: number[][] | undefined;
  let total = 0;
  for (const token of tokens) {
    let bestScore = Number.NEGATIVE_INFINITY;
    let bestField = -1;
    let bestPositions: number[] | undefined;
    for (let index = 0; index < fields.length; index += 1) {
      const field = fields[index];
      if (!field) {
        continue;
      }
      const match = matchToken(token, field, buffers);
      if (!match) {
        continue;
      }
      const weighted = match.score * (weights[index] ?? 1);
      if (weighted > bestScore) {
        bestScore = weighted;
        bestField = index;
        bestPositions = match.positions;
      }
    }
    if (!bestPositions) {
      return null;
    }
    total += bestScore;
    positions ??= fields.map(() => []);
    if (tokens.length === 1) {
      positions[bestField] = bestPositions;
    } else {
      positions[bestField].push(...bestPositions);
    }
  }

  if (positions && tokens.length > 1) {
    for (let i = 0; i < positions.length; i += 1) {
      if (positions[i].length > 1) {
        positions[i] = [...new Set(positions[i])].sort((a, b) => a - b);
      }
    }
  }
  return { score: total, positions: positions ?? fields.map(() => []) };
}

export interface Segment {
  text: string;
  match: boolean;
}

/** Splits text into runs of matched / unmatched characters for highlighting. */
export function highlightSegments(text: string, positions: readonly number[]): Segment[] {
  if (!positions.length) {
    return text ? [{ text, match: false }] : [];
  }
  // Slice the runs directly. A snippet's command can be much longer than
  // the prefix we searched, and its entire suffix is a single plain run.
  const marked = positions.filter((i) => Number.isInteger(i) && i >= 0 && i < text.length).sort((a, b) => a - b);
  const segments: Segment[] = [];
  let offset = 0;
  for (let i = 0; i < marked.length; i += 1) {
    const start = marked[i];
    if (offset < start) {
      segments.push({ text: text.slice(offset, start), match: false });
    }
    offset = start + 1;
    while (i + 1 < marked.length && marked[i + 1] <= offset) {
      offset = marked[++i] + 1;
    }
    segments.push({ text: text.slice(start, offset), match: true });
  }
  if (offset < text.length) {
    segments.push({ text: text.slice(offset), match: false });
  }
  return segments;
}
