import type { ISerializeOptions } from '@xterm/addon-serialize';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { selectUnicode } from '../../src/shared/xterm-unicode';
import { compactSerializeTerminal } from './compact-serialize';
import { HeadlessTerminal, SerializeAddon } from './session';

const terminals: InstanceType<typeof HeadlessTerminal>[] = [];
afterEach(() => {
  for (const term of terminals.splice(0)) term.dispose();
});

function mirror(cols = 80, rows = 12, windowsBuild = 26200) {
  const term = new HeadlessTerminal({
    cols, rows, scrollback: 1000, allowProposedApi: true, logLevel: 'off',
    ...(windowsBuild ? { windowsPty: { backend: 'conpty', buildNumber: windowsBuild } } : {}),
  });
  terminals.push(term);
  const addon = new SerializeAddon();
  term.loadAddon(addon as unknown as Parameters<typeof term.loadAddon>[0]);
  selectUnicode(term, '11');
  const write = (data: string) => new Promise<void>((done) => term.write(data, done));
  // Always compare against the installed addon. Checking the suffix as
  // well prevents a silent fallback for every test case.
  const check = (options: ISerializeOptions = {}) => {
    const expected = addon.serialize(options);
    const spy = vi.spyOn(addon, 'serialize');
    try {
      expect(compactSerializeTerminal(term, addon, options)).toBe(expected);
      expect(spy).toHaveBeenCalledOnce();
      return spy.mock.calls[0][0];
    } finally {
      spy.mockRestore();
    }
  };
  return { term, write, check };
}

describe('headless scrollback serialization', () => {
  it('preserves SGR transitions, gaps, erases, empty lines and viewport state', async () => {
    const { write, check } = mirror();
    const rows = Array.from({ length: 256 }, (_, i) =>
      ' \x1b[1;2;38;5;' + i + ';48;5;' + (255 - i) + 'mA\x1b[22;31mB\x1b[0m\x1b[2Ctext\r\n' +
      '\x1b[44mstatus\x1b[0m\r\n\r\n');
    await write(rows.join('') + '\x1b[?1h\x1b[36mPS C:\\> \x1b[0m\x1b[4C');
    expect(check()?.scrollback).toBe(1);
    expect(check({ scrollback: 150, excludeModes: true, excludeAltBuffer: true }))
      .toEqual({ scrollback: 1, excludeModes: true, excludeAltBuffer: true });
    await write('\x1b[?1049h\x1b[4;7Hscreen\x1b[?25l');
    expect(check()?.scrollback).toBe(1);
    class Exclusions {
      get excludeModes() { return true; }
      get excludeAltBuffer() { return true; }
    }
    expect(check(new Exclusions())).toMatchObject({ scrollback: 1, excludeModes: true, excludeAltBuffer: true });
  });

  it('keeps the last safe cut even after its 16,384-unit chunk was flushed', async () => {
    const { write, check } = mirror(100, 2);
    // The cut at 16,300 precedes two validated rows and a background erase.
    await write(('x'.repeat(98) + '\r\n').repeat(165) + '\x1b[44mB\x1b[K\x1b[0m\r\n');
    expect(check()?.scrollback).toBe(2);
  });

  it('uses the original combined cells after provider changes, including a cell larger than a chunk', async () => {
    const { term, write, check } = mirror(40, 4);
    selectUnicode(term, 'graphemes');
    await write('\u0600a 👩‍🚀 漢字 e\u0301\r\n' + 'line\r\n'.repeat(90));
    expect(check()?.scrollback).toBe(1);
    selectUnicode(term, '11');
    await write('e' + '\u0301'.repeat(17_000) + '!\r\n' + 'end\r\n'.repeat(8));
    expect(check()?.scrollback).toBe(1);
    term.unicode.activeVersion = '6';
    check();
  });

  it.each([
    ['12345678Z\r\n', 1],
    ['1234567漢字b\r\n', 13],
    ['12345678Z\x1b[1A\x1b[6G\x1b[3X\x1b[1B\r\n', 13],
  ] as const)('handles ordinary wraps and delegates difficult wraps in %j', async (line, remaining) => {
    const { write, check } = mirror(8, 3);
    await write('d\r\n'.repeat(70) + line + 't\r\n'.repeat(10) + '\x1b[1;36m');
    expect(check()?.scrollback).toBe(remaining);
  });

  it.each(['\x1b[44mX', '\x1b[38;2;1;2;3mX', '\x1b[3mX', '\x1b[4mX', '\x1b[31mX\r\n'.repeat(80)])(
    'delegates unsupported prefixes to the addon (case %#)', async (prefix) => {
      const { write, check } = mirror();
      await write(prefix + '\x1b[0m\r\n' + 'log\r\n'.repeat(90));
      const options = {};
      expect(check(options)).toBe(options);
    },
  );

  it('delegates explicit ranges and small buffers without splitting', async () => {
    const { write, check } = mirror();
    await write('log\r\n'.repeat(350));
    for (const options of [{ range: { start: 4, end: 18 } }, { scrollback: 64 }, { scrollback: 0 }]) {
      expect(check(options)).toBe(options);
    }
  });

  it('matches upstream after mixed formatting, reflow and ConPTY resizes', async () => {
    let seed = 3808;
    const random = (n: number) => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) % n);
    const parts = ['x', 'β', '✨', '漢字', 'e\u0301', '\x1b[2C', '\x1b[1;2mA', '\x1b[22;31mB', '\x1b[44mC\x1b[0m', '\r\n'];
    for (const build of [0, 19045, 26200]) {
      const { term, write, check } = mirror(40, 8, build);
      await write('stable\r\n'.repeat(260));
      for (let round = 0; round < 15; round++) {
        selectUnicode(term, round % 2 ? 'graphemes' : '11');
        await write(Array.from({ length: 140 }, () => parts[random(parts.length)]).join('') + '\x1b[0m\r\n');
        check();
        term.resize(8 + random(60), 2 + random(12));
        check({ scrollback: 100 + random(200), excludeAltBuffer: true, excludeModes: true });
      }
    }
  });
});
