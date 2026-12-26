/** Ignore only terminal line breaks, preserving all other whitespace. */
export function trimTrailingLineBreaks(text: string): string {
  let end = text.length;
  while (end > 0 && (text[end - 1] === '\n' || text[end - 1] === '\r')) {
    end -= 1;
  }
  return text.slice(0, end);
}

/** Keep single-line clipboard text editable until Enter, without changing multi-line pastes. */
export function preparePaste(text: string, autoSubmitSingleLinePaste: boolean): string {
  if (autoSubmitSingleLinePaste) {
    return text;
  }

  const trimmed = trimTrailingLineBreaks(text);
  return trimmed.includes('\n') || trimmed.includes('\r') ? text : trimmed;
}

/** Ignore complete trailing LF / CRLF pairs only. A lone CR still warrants a warning. */
export function isMultilinePaste(text: string): boolean {
  let end = text.length;
  while (end > 0 && text[end - 1] === '\n') {
    end--;
    if (text[end - 1] === '\r') end--;
  }
  return /[\r\n]/.test(text.slice(0, end));
}

/** A UTF-16 code unit accounts for one to three UTF-8 bytes, even for lone surrogates. */
export function exceedsPasteLimit(text: string, limit: number): boolean {
  return limit > 0 && (text.length > limit || (3 * text.length > limit && byteLength(text) > limit));
}

/** Count UTF-8 bytes without allocating a second full copy of a large paste. */
export function byteLength(text: string): number {
  const encoder = new TextEncoder();
  const chunkSize = 64 * 1024;
  if (text.length < chunkSize) {
    return encoder.encode(text).length;
  }
  const chunk = new Uint8Array(chunkSize);
  let length = 0;
  for (let offset = 0; offset < text.length;) {
    // One extra code unit lets encodeInto see a surrogate pair crossing the
    // chunk boundary. It only consumes complete characters that fit.
    const { read, written } = encoder.encodeInto(text.slice(offset, offset + chunkSize + 1), chunk);
    length += written;
    offset += read;
  }
  return length;
}
