/** Parse Windows Terminal JSONC without treating comment markers inside strings as comments. */
export function parseJsonc(text: string): unknown {
  const input = text.replace(/^\uFEFF/, '');
  try {
    // Machine-written settings and saved layouts are usually plain JSON.
    return JSON.parse(input) as unknown;
  } catch {
    // Comments and trailing commas need a cleanup pass.
  }

  let output = '';
  let start = 0;
  let comma = false;
  for (let i = 0; i < input.length; i += 1) {
    const char = input[i];
    if (char === '/' && input[i + 1] === '/') {
      output += input.slice(start, i) + ' ';
      while (i < input.length && input[i] !== '\n' && input[i] !== '\r') i += 1;
      start = i;
      continue;
    }
    if (char === '/' && input[i + 1] === '*') {
      output += input.slice(start, i) + ' ';
      const end = input.indexOf('*/', i + 2);
      if (end < 0) throw new SyntaxError('Unterminated JSONC comment');
      i = end + 1;
      start = i + 1;
      continue;
    }
    // Delay a comma until the next token, skipping intervening comments.
    if (comma) {
      if (/\s/.test(char)) continue;
      if (char !== '}' && char !== ']') output += ',';
      comma = false;
    }
    if (char === '"') {
      while (++i < input.length) {
        if (input[i] === '\\') i += 1;
        else if (input[i] === '"') break;
      }
    } else if (char === ',') {
      output += input.slice(start, i);
      start = i + 1;
      comma = true;
    }
  }
  return JSON.parse(output + (comma ? ',' : '') + input.slice(start)) as unknown;
}
