import { describe, expect, it } from 'vitest';

import { byteLength, exceedsPasteLimit, isMultilinePaste, preparePaste } from './paste';

describe('preparePaste', () => {
  it.each(['\n', '\r', '\r\n', '\r\n\r\n', '\n\r\n'])('removes trailing %j from a single-line paste when auto-submit is off', (ending) => {
    expect(preparePaste(`echo hello${ending}`, false)).toBe('echo hello');
  });

  it.each(['', 'echo hello', '  echo hello  ', '\ttext\t'])('preserves single-line text and whitespace in %j', (text) => {
    expect(preparePaste(text, false)).toBe(text);
  });

  it('preserves spaces before a trailing line break', () => {
    expect(preparePaste('  echo hello  \r\n', false)).toBe('  echo hello  ');
  });

  it('preserves internal blank lines and the final line ending on a large multi-line paste', () => {
    const text = 'first' + '\r\n'.repeat(10_000) + 'last\n';
    expect(preparePaste(text, false)).toBe(text);
  });

  it.each(['\n', '\r', '\r\n\r\n'])('does not submit a clipboard containing only %j', (text) => {
    expect(preparePaste(text, false)).toBe('');
  });

  it.each(['echo one\necho two\n', 'echo one\recho two\r', 'echo one\r\necho two\r\n', '\necho hello\n'])('preserves multi-line paste %j', (text) => {
    expect(preparePaste(text, false)).toBe(text);
  });

  it.each(['echo hello', 'echo hello\n', 'echo hello\r', 'echo hello\r\n', '\r\n', 'echo one\necho two\n'])('keeps %j unchanged when auto-submit is on', (text) => {
    expect(preparePaste(text, true)).toBe(text);
  });
});

describe('paste byte length', () => {
  it('agrees with UTF-8 encoding across chunk boundaries and unpaired surrogates', () => {
    const encoder = new TextEncoder();
    for (const prefix of ['', 'a'.repeat(65_535), 'ø'.repeat(32_767), '🚀'.repeat(40_000)]) {
      const text = prefix + '🧪\r\n\ud800x\udfff';
      expect(byteLength(text)).toBe(encoder.encode(text).length);
    }
  });

  it('warns strictly above the UTF-8 threshold and skips a disabled limit', () => {
    for (const text of ['ascii', 'äø', '📦', '\ud800', '文'.repeat(100_000) + 'x']) {
      const size = new TextEncoder().encode(text).length;
      expect(exceedsPasteLimit(text, 0)).toBe(false);
      expect(exceedsPasteLimit(text, size)).toBe(false);
      expect(exceedsPasteLimit(text, size - 1)).toBe(true);
    }
  });
});

describe('multi-line warnings', () => {
  it('ignores only complete trailing LF and CRLF sequences, including long blank runs', () => {
    const breaks = '\r\n\n'.repeat(100_000);
    expect(isMultilinePaste('echo' + breaks)).toBe(false);
    expect(isMultilinePaste(breaks + 'echo')).toBe(true);
    expect(isMultilinePaste('echo\r')).toBe(true);
    expect(isMultilinePaste('echo\r\r\n')).toBe(true);
    expect(isMultilinePaste('echo\n ')).toBe(true);
  });
});
