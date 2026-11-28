import type { ReadResourceResult } from '@modelcontextprotocol/client';
import { parseTimedSubtitles } from './subtitles.js';
import type { Cue } from './types.js';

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
    raw = new TextDecoder().decode(bytes);
  }
  const cues = parseTimedSubtitles(raw);
  return cues.length > 0 ? { cues } : { error: FILE_NOT_READABLE_MESSAGE };
}
