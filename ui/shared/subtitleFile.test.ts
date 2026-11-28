import {
  cuesFromFileResource,
  FILE_NOT_READABLE_MESSAGE,
  FILE_NOT_UTF8_MESSAGE,
} from './subtitleFile';

const uri = 'host-resource://file';
const text = (body: string) => ({ contents: [{ uri, text: body }] });
const blob = (body: string) => ({
  contents: [{ uri, blob: Buffer.from(body, 'utf8').toString('base64') }],
});

// A WebVTT file as editors write it: a title on the header line, header fields, a note,
// a named cue, times without hours, and inline tags.
const VTT = `WEBVTT - Interview

Kind: captions
Language: en

NOTE written by hand

intro
00:01.500 --> 00:04.000 align:start
<v Anna>Hello <b>there</b>.

01:02:03.000 --> 01:02:05.000
Second line
goes on.
`;

// An SRT file with cue numbers, Windows line ends and a byte order mark.
const SRT =
  '﻿1\r\n00:00:01,000 --> 00:00:02,000\r\nFirst\r\n\r\n2\r\n00:00:03,250 --> 00:00:04,000\r\nÜber zwei\r\n';

describe('cuesFromFileResource', () => {
  it('reads a WebVTT file with a header, a note and times without hours', () => {
    expect(cuesFromFileResource(text(VTT))).toEqual({
      cues: [
        { start: 1, text: 'Hello there.' },
        { start: 3723, text: 'Second line goes on.' },
      ],
    });
  });

  it('reads an SRT file with cue numbers', () => {
    expect(cuesFromFileResource(text(SRT))).toEqual({
      cues: [
        { start: 1, text: 'First' },
        { start: 3, text: 'Über zwei' },
      ],
    });
  });

  it('reads a file that the host sends as a base64 blob, as UTF-8', () => {
    expect(cuesFromFileResource(blob(SRT))).toEqual(cuesFromFileResource(text(SRT)));
  });

  it('answers a blob that is not UTF-8 with a text that says to save it as UTF-8', () => {
    // "Привет" in Windows-1251.
    const cp1251 = Buffer.concat([
      Buffer.from('1\n00:00:01,000 --> 00:00:02,000\n'),
      Buffer.from([0xcf, 0xf0, 0xe8, 0xe2, 0xe5, 0xf2]),
      Buffer.from('\n'),
    ]);
    expect(cuesFromFileResource({ contents: [{ uri, blob: cp1251.toString('base64') }] })).toEqual({
      error: FILE_NOT_UTF8_MESSAGE,
    });
  });

  it('answers a file without cues, or no file, with a text that says what to check', () => {
    for (const result of [text('just some notes\nno times here'), text(''), { contents: [] }]) {
      expect(cuesFromFileResource(result)).toEqual({ error: FILE_NOT_READABLE_MESSAGE });
    }
  });
});
