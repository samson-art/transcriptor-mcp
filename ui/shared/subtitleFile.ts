import type { ReadResourceResult } from '@modelcontextprotocol/client';
import { parseTimedSubtitles } from './subtitles.js';
import type { Cue } from './types.js';

export const FILE_NOT_UTF8_MESSAGE =
  'This file is not in UTF-8, so the viewer cannot read its text. Save it as UTF-8 and open it again.';

export const FILE_NOT_READABLE_MESSAGE =
  'This file has no subtitle cues that the viewer can read. Check that it is an SRT or WebVTT file.';

/**
 * The cues of a local subtitle file that the host read for the widget (#76). The host may send
 * the file as text or as a base64 blob, so both are read, the blob as UTF-8.
 */
export function cuesFromFileResource(
  result: ReadResourceResult
): { cues: Cue[] } | { error: string } {
  const content = result.contents[0];
  let raw = '';
  if (content && 'text' in content) raw = content.text;
  else if (content && 'blob' in content) {
    const bytes = Uint8Array.from(atob(content.blob), (c) => c.charCodeAt(0));
    // Older SRT files are often Windows-1251 or -1252. Without `fatal`, their text would show as
    // U+FFFD with no error, and the bytes do not tell which code page it is.
    try {
      raw = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
      return { error: FILE_NOT_UTF8_MESSAGE };
    }
  }
  const cues = parseTimedSubtitles(raw);
  return cues.length > 0 ? { cues } : { error: FILE_NOT_READABLE_MESSAGE };
}
