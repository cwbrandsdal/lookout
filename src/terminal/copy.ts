/** Normalize LF to Windows line endings without splitting clean selections into rows. */
export function formatCopiedText(text: string, trim: boolean): string {
  const chunks: string[] = [];
  let start = 0;
  let from = 0;
  for (;;) {
    const lf = text.indexOf('\n', from);
    const crlf = lf > 0 && text[lf - 1] === '\r';
    const end = lf < 0 ? text.length : crlf ? lf - 1 : lf;
    let keep = end;
    if (trim) {
      while (keep > from && (text[keep - 1] === ' ' || text[keep - 1] === '\t')) keep--;
    }
    if (lf < 0) {
      if (!chunks.length) return text.slice(0, keep);
      chunks.push(text.slice(start, keep));
      return chunks.join('');
    }
    // Leave runs of unchanged rows together until a line needs editing.
    if (!crlf || keep < end) {
      chunks.push(text.slice(start, keep), '\r\n');
      start = lf + 1;
    }
    from = lf + 1;
  }
}
