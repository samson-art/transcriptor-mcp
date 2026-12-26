import { execFile } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'os';
import { join, basename, dirname } from 'path';
import { access, constants, readFile, rm, stat, writeFile, unlink } from 'node:fs/promises';
import * as youtube from './youtube.js';
import {
  assertSubtitlesNotRateLimited,
  noteSubtitlesRateLimited,
  resetSubtitleRateLimitsForTests,
  subtitlesRefusedSinceTrack,
} from './subtitle-rate-limit.js';
import { renderPrometheus } from './metrics.js';
import { extractPlatformFromUrl } from './platform.js';
import { ALLOWED_VIDEO_DOMAINS } from './validation.js';

// The file that yt-dlp writes for an `--output` template. Names are unique per call, so a
// test can learn the name only from the args of the run.
const outputFile = (args: string[], ext: string): string =>
  args[args.indexOf('--output') + 1].replace('%(ext)s', ext);

jest.mock('node:child_process', () => ({
  execFile: jest.fn(),
}));

const execFileMock = execFile as unknown as jest.Mock;

const {
  extractYouTubeVideoId,
  detectSubtitleFormat,
  parseSubtitles,
  downloadSubtitles,
  downloadPlaylistSubtitles,
  downloadAudio,
  fetchVideoInfo,
  fetchVideoChapters,
  fetchYtDlpJson,
  searchVideos,
  findSubtitleFile,
  getYtDlpEnv,
  appendYtDlpEnvArgs,
  appendYtDlpAudioArgs,
  appendYtDlpSubtitleArgs,
  resolveSubtitleFormat,
  copyCookiesFile,
  collectExecFileErrorDetails,
  classifyYtDlpFailure,
  captureVideoFrame,
  getImageWidth,
  resetStreamLookupsForTests,
  streamLookupCountForTests,
} = youtube;

describe('youtube', () => {
  // The caption hold and the frame stream lookups live in module-level maps. A hold that
  // one case leaves refuses every later download in this file, and a lookup that one case
  // leaves answers a later frame.
  beforeEach(() => {
    resetSubtitleRateLimitsForTests();
    resetStreamLookupsForTests();
  });

  function mockExecFileSuccess(stdout: string) {
    execFileMock.mockImplementation(
      (
        _file: string,
        _args: string[],
        _options: unknown,
        callback: (error: Error | null, result: { stdout: string; stderr: string }) => void
      ) => callback(null, { stdout, stderr: '' })
    );
  }

  /** yt-dlp exits non-zero with this on stderr. `promisify` drops everything after the error. */
  function mockExecFileFailure(stderr: string, code: number | null = 1, signal?: string) {
    execFileMock.mockImplementation(
      (
        _file: string,
        _args: string[],
        _options: unknown,
        callback: (error: Error | null, result?: { stdout: string; stderr: string }) => void
      ) => {
        const error = new Error('Command failed: yt-dlp --cookies /cookies.txt') as Error & {
          code?: number | null;
          signal?: string;
          stderr?: string;
        };
        error.code = code;
        error.signal = signal;
        error.stderr = stderr;
        setImmediate(() => callback(error, { stdout: '', stderr }));
      }
    );
  }

  const srtTrack = '1\n00:00:00,000 --> 00:00:01,000\nhi\n';

  /** yt-dlp reached `--max-downloads`. */
  const cancelledAtMaxItems = () =>
    Object.assign(new Error('Command failed: yt-dlp'), { code: 101 });

  describe('extractYouTubeVideoId', () => {
    it('should extract video ID from standard YouTube URLs', () => {
      expect(extractYouTubeVideoId('https://www.youtube.com/watch?v=dQw4w9WgXcQ')).toBe(
        'dQw4w9WgXcQ'
      );
      expect(extractYouTubeVideoId('https://youtube.com/watch?v=dQw4w9WgXcQ')).toBe('dQw4w9WgXcQ');
      expect(extractYouTubeVideoId('https://youtu.be/dQw4w9WgXcQ')).toBe('dQw4w9WgXcQ');
      expect(extractYouTubeVideoId('https://www.youtube.com/embed/dQw4w9WgXcQ')).toBe(
        'dQw4w9WgXcQ'
      );
    });

    it('should extract video ID from URLs with additional parameters', () => {
      expect(extractYouTubeVideoId('https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=30s')).toBe(
        'dQw4w9WgXcQ'
      );
      expect(
        extractYouTubeVideoId('https://www.youtube.com/watch?feature=share&v=dQw4w9WgXcQ')
      ).toBe('dQw4w9WgXcQ');
    });

    it('should return null for non-YouTube URLs (multi-platform fallback semantics)', () => {
      expect(extractYouTubeVideoId('https://www.tiktok.com/@user/video/123')).toBeNull();
      expect(extractYouTubeVideoId('https://vimeo.com/123456')).toBeNull();
      expect(extractYouTubeVideoId('https://twitter.com/user/status/123')).toBeNull();
      expect(extractYouTubeVideoId('not-a-url')).toBeNull();
      expect(extractYouTubeVideoId('https://example.com')).toBeNull();
      expect(extractYouTubeVideoId('')).toBeNull();
    });
  });

  describe('detectSubtitleFormat', () => {
    it('should detect VTT format', () => {
      const vttContent = 'WEBVTT\n\n00:00:00.000 --> 00:00:05.000\nHello world';
      expect(detectSubtitleFormat(vttContent)).toBe('vtt');
    });

    it('should detect SRT format', () => {
      const srtContent = '1\n00:00:00,000 --> 00:00:05,000\nHello world';
      expect(detectSubtitleFormat(srtContent)).toBe('srt');
    });

    it('should detect ASS format', () => {
      const assContent =
        '[Script Info]\nTitle: Test\n\n[Events]\nDialogue: 0,0:00:00.00,0:00:05.00,Default,,0,0,0,,Hello world';
      expect(detectSubtitleFormat(assContent)).toBe('ass');
    });

    it('should detect LRC format', () => {
      const lrcContent = '[00:12.00]Hello world\n[00:24.50]This is a test';
      expect(detectSubtitleFormat(lrcContent)).toBe('lrc');
    });

    it('should default to SRT for content without WEBVTT header', () => {
      expect(detectSubtitleFormat('Some text')).toBe('srt');
      expect(detectSubtitleFormat('')).toBe('srt');
    });
  });

  describe('resolveSubtitleFormat', () => {
    const origEnv = process.env.YT_DLP_SUB_FORMAT;
    afterEach(() => {
      process.env.YT_DLP_SUB_FORMAT = origEnv;
    });

    it('should return param when valid', () => {
      expect(resolveSubtitleFormat('vtt')).toBe('vtt');
      expect(resolveSubtitleFormat('ass')).toBe('ass');
    });

    it('should return YT_DLP_SUB_FORMAT when param omitted', () => {
      process.env.YT_DLP_SUB_FORMAT = 'lrc';
      expect(resolveSubtitleFormat(undefined)).toBe('lrc');
    });

    it('should default to srt when neither param nor env set', () => {
      delete process.env.YT_DLP_SUB_FORMAT;
      expect(resolveSubtitleFormat(undefined)).toBe('srt');
    });
  });

  describe('parseSubtitles', () => {
    it('should parse SRT format correctly', () => {
      const srtContent = `1
00:00:00,000 --> 00:00:05,000
Hello world

2
00:00:05,000 --> 00:00:10,000
This is a test`;

      const result = parseSubtitles(srtContent);
      expect(result).toBe('Hello world This is a test');
    });

    it('should parse VTT format correctly', () => {
      const vttContent = `WEBVTT

00:00:00.000 --> 00:00:05.000
Hello world

00:00:05.000 --> 00:00:10.000
This is a test`;

      const result = parseSubtitles(vttContent);
      expect(result).toBe('Hello world This is a test');
    });

    it('should parse ASS format correctly', () => {
      const assContent = `[Script Info]
Title: Test

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 0,0:00:00.00,0:00:05.00,Default,,0,0,0,,Hello world
Dialogue: 0,0:00:05.00,0:00:10.00,Default,,0,0,0,,This is a test`;
      const result = parseSubtitles(assContent);
      expect(result).toBe('Hello world This is a test');
    });

    it('should parse LRC format correctly', () => {
      const lrcContent = `[00:12.00]Hello world
[00:24.50]This is a test`;
      const result = parseSubtitles(lrcContent);
      expect(result).toBe('Hello world This is a test');
    });

    it('should remove HTML tags from subtitles', () => {
      const srtContent = `1
00:00:00,000 --> 00:00:05,000
Hello <b>world</b>`;

      const result = parseSubtitles(srtContent);
      expect(result).toBe('Hello world');
    });

    it('should remove sound labels from subtitles', () => {
      const srtContent = `1
00:00:00,000 --> 00:00:05,000
Hello [music] world [applause]`;

      const result = parseSubtitles(srtContent);
      expect(result).toBe('Hello world');
    });

    it('should remove speaker markers from subtitles', () => {
      const srtContent = `1
00:00:00,000 --> 00:00:05,000
>> Hello world`;

      const result = parseSubtitles(srtContent);
      expect(result).toBe('Hello world');
    });

    it('should handle empty subtitles', () => {
      expect(parseSubtitles('')).toBe('');
      expect(parseSubtitles('WEBVTT')).toBe('');
    });

    it('should handle subtitles with only timestamps', () => {
      const srtContent = `1
00:00:00,000 --> 00:00:05,000

2
00:00:05,000 --> 00:00:10,000`;

      const result = parseSubtitles(srtContent);
      expect(result).toBe('');
    });

    it('should handle multiline subtitle text', () => {
      const srtContent = `1
00:00:00,000 --> 00:00:05,000
Line one
Line two
Line three`;

      const result = parseSubtitles(srtContent);
      expect(result).toBe('Line one Line two Line three');
    });

    it('should clean up multiple spaces', () => {
      const srtContent = `1
00:00:00,000 --> 00:00:05,000
Hello    world     test`;

      const result = parseSubtitles(srtContent);
      expect(result).toBe('Hello world test');
    });

    it('should handle complex VTT with metadata', () => {
      const vttContent = `WEBVTT
NOTE This is a note

00:00:00.000 --> 00:00:05.000
Hello world

00:00:05.000 --> 00:00:10.000
This is a test`;

      const result = parseSubtitles(vttContent);
      expect(result).toBe('Hello world This is a test');
    });

    it('should skip NOTE lines in VTT', () => {
      const vttContent = `WEBVTT
NOTE This is a note

00:00:00.000 --> 00:00:05.000
Hello world`;

      const result = parseSubtitles(vttContent);
      expect(result).toBe('Hello world');
    });

    it('should deduplicate word-by-word VTT cues with identical text', () => {
      const vttContent = `WEBVTT

00:00:00.000 --> 00:00:00.520
<u>Dearly</u> beloved, we are gathered here
today to pay our respects to MCP, which

00:00:00.520 --> 00:00:00.900
Dearly <u>beloved,</u> we are gathered here
today to pay our respects to MCP, which

00:00:05.000 --> 00:00:06.000
<u>This</u> is new phrase`;
      const result = parseSubtitles(vttContent);
      expect(result).toBe(
        'Dearly beloved, we are gathered here today to pay our respects to MCP, which This is new phrase'
      );
    });
  });

  describe('downloadSubtitles', () => {
    beforeEach(() => {
      jest.clearAllMocks();
    });

    it('should return subtitles content and remove file on successful download', async () => {
      const url = 'https://www.youtube.com/watch?v=video123';
      const content = 'subtitle content';

      let subtitleFilePath = '';

      execFileMock.mockImplementation(
        (
          _file: string,
          args: string[],
          _options: unknown,
          callback: (error: Error | null, result: { stdout: string; stderr: string }) => void
        ) => {
          subtitleFilePath = outputFile(args, 'en.srt');
          void writeFile(subtitleFilePath, content, 'utf-8').then(() =>
            callback(null, { stdout: '', stderr: '' })
          );
        }
      );

      const result = await downloadSubtitles(url, 'auto', 'en');

      expect(execFileMock).toHaveBeenCalled();
      expect(result).toBe(content);
      await expect(access(subtitleFilePath, constants.F_OK)).rejects.toThrow();
    });

    it('gives each language its own track when calls for one video start in one millisecond', async () => {
      const url = 'https://www.youtube.com/watch?v=two-langs';
      const dateSpy = jest.spyOn(Date, 'now').mockReturnValue(1234567890);
      execFileMock.mockImplementation(
        (
          _file: string,
          args: string[],
          _options: unknown,
          cb: (err: null, result: { stdout: string; stderr: string }) => void
        ) => {
          const lang = args[args.indexOf('--sub-lang') + 1];
          void writeFile(outputFile(args, `${lang}.srt`), `track ${lang}`, 'utf-8').then(() =>
            cb(null, { stdout: '', stderr: '' })
          );
        }
      );

      const [en, de] = await Promise.all([
        downloadSubtitles(url, 'auto', 'en'),
        downloadSubtitles(url, 'auto', 'de'),
      ]);

      expect([en, de]).toEqual(['track en', 'track de']);
      dateSpy.mockRestore();
    });

    it("should return '' when the run brings no subtitle file", async () => {
      const url = 'https://www.youtube.com/watch?v=video-no-file';

      execFileMock.mockImplementation(
        (
          _file: string,
          _args: string[],
          _options: unknown,
          callback: (error: Error | null, result: { stdout: string; stderr: string }) => void
        ) => {
          callback(null, { stdout: '', stderr: '' });
        }
      );

      const result = await downloadSubtitles(url, 'auto', 'en');

      expect(result).toBe('');
    });

    it("should return '' when the subtitle file is empty", async () => {
      const url = 'https://www.youtube.com/watch?v=video-empty';
      const content = '   ';
      let subtitleFilePath = '';

      execFileMock.mockImplementation(
        (
          _file: string,
          args: string[],
          _options: unknown,
          callback: (error: Error | null, result: { stdout: string; stderr: string }) => void
        ) => {
          subtitleFilePath = outputFile(args, 'en.srt');
          void writeFile(subtitleFilePath, content, 'utf-8').then(() =>
            callback(null, { stdout: '', stderr: '' })
          );
        }
      );

      const result = await downloadSubtitles(url, 'auto', 'en');

      expect(result).toBe('');
      await expect(access(subtitleFilePath, constants.F_OK)).resolves.toBeUndefined();
      await unlink(subtitleFilePath).catch(() => {});
    });

    // #117: a null here started speech-to-text and an info run, both failing the same way.
    it.each([
      ['private', 'ERROR: [youtube] p1: Private video. Sign in if you have access'],
      ['unavailable', 'ERROR: [youtube] u1: Video unavailable. This video has been removed'],
    ])('should throw %s from the caption run instead of returning null', async (reason, stderr) => {
      execFileMock.mockImplementation(
        (
          _file: string,
          _args: string[],
          _options: unknown,
          callback: (error: Error | null, result: { stdout: string; stderr: string }) => void
        ) => {
          const error = Object.assign(new Error('yt-dlp failed'), { stdout: '', stderr, code: 1 });
          callback(error, { stdout: '', stderr });
        }
      );

      await expect(
        downloadSubtitles('https://www.youtube.com/watch?v=gone', 'auto', 'en')
      ).rejects.toMatchObject({ name: 'YtDlpError', reason });
    });

    // Unchanged on purpose (#117): the audio run can still work for these videos, so the caller
    // keeps its fallback.
    it.each([
      ['age_restricted', 'ERROR: [youtube] a1: Sign in to confirm your age'],
      ['geo_blocked', 'ERROR: The uploader has not made this video available in your country'],
    ])('should still return null when the caption run says %s', async (_reason, stderr) => {
      mockExecFileFailure(stderr);

      await expect(
        downloadSubtitles('https://www.youtube.com/watch?v=abc', 'auto', 'en')
      ).resolves.toBeNull();
    });

    it('should still return content when yt-dlp fails but file exists', async () => {
      const url = 'https://www.youtube.com/watch?v=video123';
      const content = 'subtitle content after error';

      let subtitleFilePath = '';

      execFileMock.mockImplementation(
        (
          _file: string,
          args: string[],
          _options: unknown,
          callback: (error: Error | null, result: { stdout: string; stderr: string }) => void
        ) => {
          const error = new Error('yt-dlp error') as any;
          error.stdout = '';
          error.stderr = 'error';
          subtitleFilePath = outputFile(args, 'en.srt');
          void writeFile(subtitleFilePath, content, 'utf-8').then(() =>
            callback(error, { stdout: '', stderr: 'error' })
          );
        }
      );

      const result = await downloadSubtitles(url, 'auto', 'en');

      expect(result).toBe(content);
      await expect(access(subtitleFilePath, constants.F_OK)).rejects.toThrow();
    });
  });

  describe('downloadSubtitles under a platform rate limit', () => {
    let fetchMock: jest.Mock;

    beforeEach(() => {
      jest.clearAllMocks();
      fetchMock = jest.fn();
      globalThis.fetch = fetchMock as unknown as typeof fetch;
    });

    async function captionRequests(labels: string): Promise<number> {
      const line = (await renderPrometheus())
        .split('\n')
        .find((l) => l.startsWith(`subtitle_requests_total{${labels}`));
      return line ? Number(line.split(' ').pop()) : 0;
    }

    async function seriesExists(labels: string): Promise<boolean> {
      return (await renderPrometheus())
        .split('\n')
        .some((l) => l.startsWith(`subtitle_requests_total{${labels}`));
    }

    async function strikes(platform: string): Promise<number> {
      const line = (await renderPrometheus())
        .split('\n')
        .find((l) => l.startsWith(`subtitle_rate_limit_strikes{platform="${platform}"`));
      return line ? Number(line.split(' ').pop()) : -1;
    }

    it('never fetches a listed track itself: the platform only ever sees yt-dlp', async () => {
      // Fetching the track's own URL from Node (1.4.0–1.5.7) is what YouTube refused with
      // 429 on 2026-09-24 while the same track kept coming through yt-dlp.
      execFileMock.mockImplementation(
        (
          _f: string,
          _a: string[],
          _o: unknown,
          cb: (err: Error | null, result?: { stdout: string; stderr: string }) => void
        ) => setImmediate(() => cb(null, { stdout: '', stderr: '' }))
      );
      await youtube.downloadSubtitles('https://www.youtube.com/watch?v=d', 'official', 'en', 'vtt');
      expect(execFileMock).toHaveBeenCalledTimes(1);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('gives a platform every outcome before it asks, so a refusal reads as a step', async () => {
      // Vimeo is untouched by the other cases here, so the series cannot pre-exist.
      const refused = 'platform="vimeo",path="yt_dlp",outcome="rate_limited"';
      expect(await seriesExists(refused)).toBe(false);

      execFileMock.mockImplementation(
        (
          _f: string,
          _a: string[],
          _o: unknown,
          cb: (err: Error | null, result?: { stdout: string; stderr: string }) => void
        ) => setImmediate(() => cb(null, { stdout: '', stderr: '' }))
      );
      await youtube.downloadSubtitles('https://vimeo.com/76979871', 'auto', 'en');

      // A refusal has something to be a step from now: an alert on increase() over a series
      // born at 1 sees a flat line, which is how the 429 of 2026-09-23 went unreported.
      expect(await seriesExists(refused)).toBe(true);
      expect(await captionRequests(refused)).toBe(0);
    });

    it('counts what it spends on the caption endpoint, and nothing else', async () => {
      const ytDlpOk = 'platform="youtube",path="yt_dlp",outcome="ok"';
      const ytDlp429 = 'platform="youtube",path="yt_dlp",outcome="rate_limited"';
      const before = {
        ok: await captionRequests(ytDlpOk),
        refused: await captionRequests(ytDlp429),
      };

      // One yt-dlp run that reached the platform and came back without a track.
      execFileMock.mockImplementation(
        (
          _f: string,
          _a: string[],
          _o: unknown,
          cb: (err: Error | null, result?: { stdout: string; stderr: string }) => void
        ) => setImmediate(() => cb(null, { stdout: '', stderr: '' }))
      );
      await youtube.downloadSubtitles('https://www.youtube.com/watch?v=p', 'auto', 'en');
      expect(await captionRequests(ytDlpOk)).toBe(before.ok + 1);

      // A yt-dlp run the platform refuses.
      mockExecFileFailure('ERROR: HTTP Error 429: Too Many Requests');
      await youtube
        .downloadSubtitles('https://www.youtube.com/watch?v=r', 'auto', 'en')
        .catch(() => undefined);
      expect(await captionRequests(ytDlp429)).toBe(before.refused + 1);

      // A call the hold turns away never left the server, so it is not a request.
      await youtube
        .downloadSubtitles('https://www.youtube.com/watch?v=r2', 'auto', 'en')
        .catch(() => undefined);
      expect(await captionRequests(ytDlp429)).toBe(before.refused + 1);
      expect(await captionRequests(ytDlpOk)).toBe(before.ok + 1);
    });

    // #117: this run now throws. Before, it returned null and counted as `ok`, the same as every
    // other answer about the video. Dashboards read `error` as a run that the server could not
    // complete, so the count stays where it was.
    it.each([
      ['private', 'ERROR: [youtube] p1: Private video. Sign in if you have access'],
      ['unavailable', 'ERROR: [youtube] u1: Video unavailable. This video has been removed'],
    ])('counts a caption run that says %s as ok, as before', async (_reason, stderr) => {
      const ok = 'platform="youtube",path="yt_dlp",outcome="ok"';
      const failed = 'platform="youtube",path="yt_dlp",outcome="error"';
      const before = { ok: await captionRequests(ok), failed: await captionRequests(failed) };

      mockExecFileFailure(stderr);
      await youtube
        .downloadSubtitles('https://www.youtube.com/watch?v=gone', 'auto', 'en')
        .catch(() => undefined);

      expect(await captionRequests(ok)).toBe(before.ok + 1);
      expect(await captionRequests(failed)).toBe(before.failed);
    });

    it('answers the next call for that platform without spending a request', async () => {
      mockExecFileFailure('ERROR: HTTP Error 429: Too Many Requests');

      await expect(
        youtube.downloadSubtitles('https://www.youtube.com/watch?v=x', 'official', 'en', 'vtt')
      ).rejects.toMatchObject({ name: 'YtDlpError', reason: 'rate_limited' });
      expect(execFileMock).toHaveBeenCalledTimes(1);

      // Another spelling of the same platform: the limit is the platform's, not the URL's.
      await expect(
        youtube.downloadSubtitles('https://youtu.be/y', 'official', 'en', 'vtt')
      ).rejects.toMatchObject({ name: 'YtDlpError', reason: 'rate_limited' });
      expect(execFileMock).toHaveBeenCalledTimes(1);
    });

    it('holds Instagram captions after its login-page rate limit, and only Instagram (#128)', async () => {
      mockExecFileFailure(
        'ERROR: [Instagram] DQx: The webpage request was redirected to the login page. You have exceeded the rate-limit for accessing posts anonymously.'
      );

      await expect(
        youtube.downloadSubtitles('https://www.instagram.com/reel/DQx/', 'auto', 'en')
      ).rejects.toMatchObject({ name: 'YtDlpError', reason: 'rate_limited', statusCode: 502 });
      await expect(
        youtube.downloadSubtitles('https://www.instagram.com/p/DQy/', 'auto', 'en')
      ).rejects.toMatchObject({ name: 'YtDlpError', reason: 'rate_limited' });
      expect(execFileMock).toHaveBeenCalledTimes(1);
      expect(() =>
        assertSubtitlesNotRateLimited('https://www.youtube.com/watch?v=x')
      ).not.toThrow();
    });

    it('clears the limit only when yt-dlp brings back a track', async () => {
      const t0 = 1_700_000_000_000;
      const minute = 60 * 1000;
      const url = 'https://www.youtube.com/watch?v=q';
      const dateSpy = jest.spyOn(Date, 'now').mockReturnValue(t0);
      type Cb = (err: Error | null, result?: { stdout: string; stderr: string }) => void;
      const refuse = () => mockExecFileFailure('ERROR: HTTP Error 429: Too Many Requests');
      const answerWithTrack = () => {
        execFileMock.mockImplementation((_f: string, a: string[], _o: unknown, cb: Cb) => {
          void writeFile(
            outputFile(a, 'en.srt'),
            '1\n00:00:01,000 --> 00:00:02,000\nhi\n',
            'utf-8'
          ).then(() => cb(null, { stdout: '', stderr: '' }));
        });
      };
      const call = () => youtube.downloadSubtitles(url, 'auto', 'en');

      refuse();
      await call().catch(() => undefined);

      dateSpy.mockReturnValue(t0 + 11 * minute);
      answerWithTrack();
      await expect(call()).resolves.toContain('hi');

      // Cleared: a later limit waits the base time again, not twice it.
      refuse();
      await call().catch(() => undefined);
      dateSpy.mockReturnValue(t0 + 22 * minute);
      answerWithTrack();
      await expect(call()).resolves.toContain('hi');
      dateSpy.mockRestore();
    });

    it('keeps the limit when yt-dlp answers without a track', async () => {
      const t0 = 1_700_000_000_000;
      const minute = 60 * 1000;
      const dateSpy = jest.spyOn(Date, 'now').mockReturnValue(t0);
      type Cb = (err: Error | null, result?: { stdout: string; stderr: string }) => void;
      mockExecFileFailure('ERROR: HTTP Error 429: Too Many Requests');
      await youtube
        .downloadSubtitles('https://www.youtube.com/watch?v=n', 'auto', 'en')
        .catch(() => undefined);
      expect(await strikes('youtube')).toBe(1);

      // A run that finds no file may never have asked the caption endpoint at all.
      dateSpy.mockReturnValue(t0 + 11 * minute);
      execFileMock.mockImplementation((_f: string, _a: string[], _o: unknown, cb: Cb) =>
        setImmediate(() => cb(null, { stdout: '', stderr: '' }))
      );
      await expect(
        youtube.downloadSubtitles('https://www.youtube.com/watch?v=n', 'auto', 'en')
      ).resolves.toBe('');

      mockExecFileFailure('ERROR: HTTP Error 429: Too Many Requests');
      await youtube
        .downloadSubtitles('https://www.youtube.com/watch?v=n', 'auto', 'en')
        .catch(() => undefined);
      // Second strike, so the wait is 20 minutes: still held 11 minutes later, and being
      // held means no process runs — a cleared count would have let this call through.
      // The gauge is what the "banned" alert reads: two refusals with no track between.
      expect(await strikes('youtube')).toBe(2);
      dateSpy.mockReturnValue(t0 + 22 * minute);
      execFileMock.mockClear();
      await expect(
        youtube.downloadSubtitles('https://www.youtube.com/watch?v=n', 'auto', 'en')
      ).rejects.toMatchObject({ name: 'YtDlpError', reason: 'rate_limited' });
      expect(execFileMock).not.toHaveBeenCalled();
      dateSpy.mockRestore();
    });

    it('holds the platform back after yt-dlp itself is rate-limited', async () => {
      mockExecFileFailure(
        'ERROR: Unable to download video subtitles: HTTP Error 429: Too Many Requests'
      );

      await expect(
        youtube.downloadSubtitles('https://www.youtube.com/watch?v=z', 'auto', 'en')
      ).rejects.toMatchObject({ name: 'YtDlpError', reason: 'rate_limited' });

      execFileMock.mockClear();
      await expect(
        youtube.downloadSubtitles('https://www.youtube.com/watch?v=z2', 'auto', 'en')
      ).rejects.toMatchObject({ name: 'YtDlpError', reason: 'rate_limited' });
      expect(execFileMock).not.toHaveBeenCalled();
    });
  });

  describe('downloadAudio', () => {
    const url = 'https://www.youtube.com/watch?v=audio123';

    beforeEach(() => {
      jest.clearAllMocks();
      delete process.env.YT_DLP_AUDIO_FORMAT;
      delete process.env.YT_DLP_AUDIO_QUALITY;
      delete process.env.YT_DLP_AUDIO_TIMEOUT;
      delete process.env.YT_DLP_TIMEOUT;
      delete process.env.YT_DLP_AUDIO_CONCURRENT_FRAGMENTS;
      delete process.env.YT_DLP_AUDIO_LIMIT_RATE;
      delete process.env.YT_DLP_AUDIO_RETRIES;
      delete process.env.WHISPER_MAX_DURATION_SECONDS;
    });

    it('gives each call its own audio file when calls for one video start in one millisecond', async () => {
      const dateSpy = jest.spyOn(Date, 'now').mockReturnValue(1234567894);
      execFileMock.mockImplementation(
        (
          _file: string,
          args: string[],
          _options: unknown,
          cb: (err: null, result: { stdout: string; stderr: string }) => void
        ) => {
          void writeFile(outputFile(args, 'm4a'), 'fake audio', 'utf-8').then(() =>
            cb(null, { stdout: '', stderr: '' })
          );
        }
      );

      const [first, second] = await Promise.all([downloadAudio(url), downloadAudio(url)]);

      expect(first).not.toBeNull();
      expect(second).not.toBe(first);
      await unlink(first as string).catch(() => {});
      await unlink(second as string).catch(() => {});
      dateSpy.mockRestore();
    });

    it('clears the caption hold off YouTube when the platform hands over audio (#128)', async () => {
      // Most Instagram posts have no caption track, so without this the hold never clears.
      execFileMock.mockImplementation(
        (
          _file: string,
          args: string[],
          _options: unknown,
          cb: (err: null, result: { stdout: string; stderr: string }) => void
        ) => {
          void writeFile(outputFile(args, 'm4a'), 'fake audio', 'utf-8').then(() =>
            cb(null, { stdout: '', stderr: '' })
          );
        }
      );
      const reel = 'https://www.instagram.com/reel/DQx/';
      resetSubtitleRateLimitsForTests();
      noteSubtitlesRateLimited(reel);
      noteSubtitlesRateLimited(url);

      const fromReel = await downloadAudio(reel);
      const fromWatch = await downloadAudio(url);

      expect(fromReel).not.toBeNull();
      expect(subtitlesRefusedSinceTrack(reel)).toBe(false);
      // On YouTube the caption limit leaves pages and media working (ADR 002): audio proves nothing.
      expect(fromWatch).not.toBeNull();
      expect(subtitlesRefusedSinceTrack(url)).toBe(true);
      await unlink(fromReel as string).catch(() => {});
      await unlink(fromWatch as string).catch(() => {});
      resetSubtitleRateLimitsForTests();
    });

    it('should pass format and audio-quality to yt-dlp and return path to audio file', async () => {
      let audioFilePath = '';

      let capturedArgs: string[] = [];
      execFileMock.mockImplementation(
        (
          file: string,
          args: string[],
          _options: unknown,
          callback: (error: Error | null, result: { stdout: string; stderr: string }) => void
        ) => {
          expect(file).toBe('yt-dlp');
          capturedArgs = args;
          audioFilePath = outputFile(args, 'm4a');
          void writeFile(audioFilePath, 'fake audio', 'utf-8').then(() =>
            callback(null, { stdout: '', stderr: '' })
          );
        }
      );

      const result = await downloadAudio(url);

      expect(execFileMock).toHaveBeenCalled();
      expect(capturedArgs).toContain('-f');
      expect(capturedArgs).toContain('bestaudio[abr<=192]/bestaudio/best*[acodec!=none]/best');
      expect(capturedArgs).toContain('--audio-quality');
      expect(capturedArgs).toContain('5');
      expect(capturedArgs).toContain('--extract-audio');
      expect(capturedArgs).toContain('--audio-format');
      expect(capturedArgs).toContain('m4a');
      expect(result).toBe(audioFilePath);

      await unlink(audioFilePath).catch(() => {});
    });

    it('falls back to a format with sound, then to any format, when the platform has no audio-only format (#63, #108)', async () => {
      let capturedArgs: string[] = [];
      execFileMock.mockImplementation(
        (
          _file: string,
          args: string[],
          _options: unknown,
          callback: (error: Error | null, result: { stdout: string; stderr: string }) => void
        ) => {
          capturedArgs = args;
          callback(null, { stdout: '', stderr: '' });
        }
      );

      await downloadAudio(url);

      const formatIdx = capturedArgs.indexOf('-f');
      expect(capturedArgs[formatIdx + 1]).toBe(
        'bestaudio[abr<=192]/bestaudio/best*[acodec!=none]/best'
      );
    });

    describe('a failed audio run with a platform or server cause (#104)', () => {
      const failWith = (
        fields: { stderr?: string; signal?: string },
        leave?: (p: string) => void
      ) =>
        execFileMock.mockImplementation(
          (
            _file: string,
            args: string[],
            _options: unknown,
            callback: (error: Error | null, result: { stdout: string; stderr: string }) => void
          ) => {
            const partial = outputFile(args, 'm4a.part');
            leave?.(partial);
            void writeFile(partial, 'partial', 'utf-8').then(() =>
              // Node puts stderr in the message of a failed run too.
              callback(
                Object.assign(new Error(`Command failed: yt-dlp\n${fields.stderr ?? ''}`), {
                  code: 1,
                  ...fields,
                }),
                {
                  stdout: '',
                  stderr: '',
                }
              )
            );
          }
        );

      it.each([
        ['bot_check', { stderr: "ERROR: Sign in to confirm you're not a bot" }],
        ['rate_limited', { stderr: 'ERROR: HTTP Error 429: Too Many Requests' }],
        ['timeout', { signal: 'SIGTERM' }],
        ['extractor', { stderr: 'ERROR: [youtube] abc: nsig extraction failed' }],
      ])(
        'throws the 502 error for %s after one run, and removes its files',
        async (reason, fields) => {
          let partial = '';
          failWith(fields, (p) => (partial = p));

          await expect(downloadAudio(url)).rejects.toMatchObject({
            name: 'YtDlpError',
            reason,
            statusCode: 502,
          });
          expect(execFileMock).toHaveBeenCalledTimes(1);
          await expect(access(partial, constants.F_OK)).rejects.toThrow();
        }
      );

      it('keeps null for a failure with no known class or a cause about the video', async () => {
        failWith({ stderr: 'ERROR: something new' });
        expect(await downloadAudio(url)).toBeNull();
        failWith({ stderr: 'ERROR: Private video' });
        expect(await downloadAudio(url)).toBeNull();
        // This video has no format the audio chain takes (#63, #108): not a broken platform.
        failWith({ stderr: 'ERROR: [facebook] 123: Requested format is not available' });
        expect(await downloadAudio(url)).toBeNull();
        expect(execFileMock).toHaveBeenCalledTimes(3);
      });

      it('does not start the caption hold on a 429 (ADR 002 covers caption downloads only)', async () => {
        resetSubtitleRateLimitsForTests();
        failWith({ stderr: 'ERROR: HTTP Error 429: Too Many Requests' });
        await expect(downloadAudio(url)).rejects.toMatchObject({ reason: 'rate_limited' });
        expect(() => assertSubtitlesNotRateLimited(url)).not.toThrow();
      });
    });

    it('deletes the video that a failed audio extraction leaves behind (#108)', async () => {
      // A silent video: the last fallback downloads it, then extraction finds no sound.
      let videoPath = '';
      execFileMock.mockImplementation(
        (
          _file: string,
          args: string[],
          _options: unknown,
          callback: (error: Error | null, result: { stdout: string; stderr: string }) => void
        ) => {
          videoPath = outputFile(args, 'mp4');
          void writeFile(videoPath, 'fake video', 'utf-8').then(() =>
            callback(
              Object.assign(new Error('Command failed: yt-dlp'), {
                code: 1,
                stderr:
                  'ERROR: Postprocessing: WARNING: unable to obtain file audio codec with ffprobe',
              }),
              { stdout: '', stderr: '' }
            )
          );
        }
      );

      expect(await downloadAudio(url)).toBeNull();
      expect(videoPath).not.toBe('');
      await expect(access(videoPath, constants.F_OK)).rejects.toThrow();
    });

    it('should use YT_DLP_AUDIO_FORMAT and YT_DLP_AUDIO_QUALITY when set', async () => {
      process.env.YT_DLP_AUDIO_FORMAT = 'bestaudio[abr<=128]/ba';
      process.env.YT_DLP_AUDIO_QUALITY = '7';
      let audioFilePath = '';

      let capturedArgs: string[] = [];
      execFileMock.mockImplementation(
        (
          _file: string,
          args: string[],
          _options: unknown,
          callback: (error: Error | null, result: { stdout: string; stderr: string }) => void
        ) => {
          capturedArgs = args;
          audioFilePath = outputFile(args, 'm4a');
          void writeFile(audioFilePath, 'fake audio', 'utf-8').then(() =>
            callback(null, { stdout: '', stderr: '' })
          );
        }
      );

      await downloadAudio(url);

      const formatIdx = capturedArgs.indexOf('-f');
      expect(capturedArgs[formatIdx + 1]).toBe('bestaudio[abr<=128]/ba');
      const qualityIdx = capturedArgs.indexOf('--audio-quality');
      expect(capturedArgs[qualityIdx + 1]).toBe('7');

      await unlink(audioFilePath).catch(() => {});
    });

    it('should use YT_DLP_AUDIO_TIMEOUT when set, else YT_DLP_TIMEOUT', async () => {
      let audioFilePath = '';

      let capturedOptions: { timeout?: number } = {};
      execFileMock.mockImplementation(
        (
          _file: string,
          args: string[],
          options: { timeout?: number },
          callback: (error: Error | null, result: { stdout: string; stderr: string }) => void
        ) => {
          capturedOptions = options;
          audioFilePath = outputFile(args, 'm4a');
          void writeFile(audioFilePath, 'fake audio', 'utf-8').then(() =>
            callback(null, { stdout: '', stderr: '' })
          );
        }
      );

      process.env.YT_DLP_AUDIO_TIMEOUT = '900000';
      await downloadAudio(url);
      expect(capturedOptions.timeout).toBe(900000);
      await unlink(audioFilePath).catch(() => {});

      delete process.env.YT_DLP_AUDIO_TIMEOUT;
      process.env.YT_DLP_TIMEOUT = '120000';
      await downloadAudio(url);
      expect(capturedOptions.timeout).toBe(120000);
      await unlink(audioFilePath).catch(() => {});

      delete process.env.YT_DLP_TIMEOUT;
      await downloadAudio(url);
      expect(capturedOptions.timeout).toBe(60000);

      await unlink(audioFilePath).catch(() => {});
    });

    it('should pass YT_DLP_AUDIO_CONCURRENT_FRAGMENTS and YT_DLP_AUDIO_LIMIT_RATE to yt-dlp when set', async () => {
      process.env.YT_DLP_AUDIO_CONCURRENT_FRAGMENTS = '4';
      process.env.YT_DLP_AUDIO_LIMIT_RATE = '4M';
      let audioFilePath = '';

      let capturedArgs: string[] = [];
      execFileMock.mockImplementation(
        (
          _file: string,
          args: string[],
          _options: unknown,
          callback: (error: Error | null, result: { stdout: string; stderr: string }) => void
        ) => {
          capturedArgs = args;
          audioFilePath = outputFile(args, 'm4a');
          void writeFile(audioFilePath, 'fake audio', 'utf-8').then(() =>
            callback(null, { stdout: '', stderr: '' })
          );
        }
      );

      await downloadAudio(url);

      const nIdx = capturedArgs.indexOf('-N');
      expect(nIdx).toBeGreaterThanOrEqual(0);
      expect(capturedArgs[nIdx + 1]).toBe('4');
      const rIdx = capturedArgs.indexOf('-r');
      expect(rIdx).toBeGreaterThanOrEqual(0);
      expect(capturedArgs[rIdx + 1]).toBe('4M');

      await unlink(audioFilePath).catch(() => {});
    });

    it('should cap the video length only when WHISPER_MAX_DURATION_SECONDS is set', async () => {
      let capturedArgs: string[] = [];
      execFileMock.mockImplementation(
        (
          _file: string,
          args: string[],
          _options: unknown,
          callback: (error: Error | null, result: { stdout: string; stderr: string }) => void
        ) => {
          capturedArgs = args;
          callback(null, { stdout: '', stderr: '' });
        }
      );
      const logger = { info: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn() };

      await downloadAudio('https://www.youtube.com/watch?v=nocap1', logger as any);
      expect(capturedArgs).not.toContain('--match-filter');
      expect(logger.error).toHaveBeenCalledWith(
        expect.anything(),
        'Audio file not found after yt-dlp'
      );

      process.env.WHISPER_MAX_DURATION_SECONDS = '120';
      logger.error.mockClear();
      // yt-dlp skipped the video: exit code 0, no file
      const result = await downloadAudio('https://www.youtube.com/watch?v=capped1', logger as any);

      const idx = capturedArgs.indexOf('--match-filter');
      expect(capturedArgs[idx + 1]).toBe('!is_live & duration <=? 120');
      expect(result).toBeNull();
      expect(logger.error).not.toHaveBeenCalled();
      expect(logger.info).toHaveBeenCalledWith(
        { maxDuration: 120 },
        'No audio for Whisper: video too long or of unknown length'
      );
    });

    it('measures the downloaded audio with ffprobe when the platform reports no length', async () => {
      process.env.WHISPER_MAX_DURATION_SECONDS = '120';
      const reel = 'https://www.instagram.com/reel/abc123/';
      let audioFilePath = '';
      const logger = { info: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn() };
      let probeArgs: string[] = [];
      const run = (probe: string | Error) => {
        execFileMock.mockImplementation(
          (
            file: string,
            args: string[],
            _options: unknown,
            callback: (error: Error | null, result: { stdout: string; stderr: string }) => void
          ) => {
            if (file === 'ffprobe') {
              probeArgs = args;
              if (probe instanceof Error) callback(probe, { stdout: '', stderr: 'Invalid data' });
              else callback(null, { stdout: probe, stderr: '' });
              return;
            }
            audioFilePath = outputFile(args, 'm4a');
            void writeFile(audioFilePath, 'fake audio', 'utf-8').then(() =>
              callback(null, { stdout: '', stderr: '' })
            );
          }
        );
        return downloadAudio(reel, logger as any);
      };

      // Longer than the cap: the file is dropped and the caller sees "no audio".
      expect(await run('200.5\n')).toBeNull();
      expect(probeArgs[probeArgs.length - 1]).toBe(audioFilePath);
      // The measured length is kept, so the next call answers too_long with no audio run (#107).
      expect(youtube.measuredAudioSeconds(reel)).toBe(200.5);
      youtube.resetMeasuredAudioSecondsForTests();
      await expect(access(audioFilePath, constants.F_OK)).rejects.toThrow();
      expect(logger.info).toHaveBeenCalledWith(
        { maxDuration: 120, duration: 200.5 },
        'No audio for Whisper: video too long or of unknown length'
      );

      // ffprobe itself fails (unreadable file, or missing binary on a self-host): still
      // dropped, so the cap stays a cap, but the warn says which of the two it was.
      expect(await run(new Error('ffprobe exited 1'))).toBeNull();
      await expect(access(audioFilePath, constants.F_OK)).rejects.toThrow();
      expect(logger.warn).toHaveBeenCalledWith(
        { error: 'ffprobe exited 1' },
        'ffprobe could not read the downloaded audio'
      );

      // Whole seconds, like yt-dlp's own integer duration: a 120 s video whose audio
      // track runs a fraction longer is not over a 120 s cap.
      expect(await run('120.31\n')).toBe(audioFilePath);
      await unlink(audioFilePath).catch(() => {});

      // Within the cap: the file is handed on.
      expect(await run('12.679\n')).toBe(audioFilePath);
      // An unreadable length and a length within the cap are not kept.
      expect(youtube.measuredAudioSeconds(reel)).toBeUndefined();
      await unlink(audioFilePath).catch(() => {});
    });

    it('keeps at most 1000 measured lengths and drops the oldest first', () => {
      for (let i = 0; i <= 1000; i++) youtube.noteMeasuredAudioSeconds(`https://x.test/${i}`, 200);

      expect(youtube.measuredAudioSeconds('https://x.test/0')).toBeUndefined();
      expect(youtube.measuredAudioSeconds('https://x.test/1')).toBe(200);
      expect(youtube.measuredAudioSeconds('https://x.test/1000')).toBe(200);
      youtube.resetMeasuredAudioSecondsForTests();
    });

    it('moves a measured length that is noted again to the newest place', () => {
      for (let i = 0; i < 1000; i++) youtube.noteMeasuredAudioSeconds(`https://x.test/${i}`, 200);
      youtube.noteMeasuredAudioSeconds('https://x.test/0', 300);
      youtube.noteMeasuredAudioSeconds('https://x.test/1000', 200);

      expect(youtube.measuredAudioSeconds('https://x.test/0')).toBe(300);
      expect(youtube.measuredAudioSeconds('https://x.test/1')).toBeUndefined();
      youtube.resetMeasuredAudioSecondsForTests();
    });

    it('reads the length even when the process cap is full', async () => {
      // Fails if the probe goes under the process cap (see probeDurationSeconds).
      process.env.WHISPER_MAX_DURATION_SECONDS = '120';
      process.env.YT_DLP_MAX_CONCURRENCY = '1';
      process.env.YT_DLP_MAX_QUEUE = '0';
      const reel = 'https://www.instagram.com/reel/busy1/';
      let audioFilePath = '';
      const tick = () => new Promise((resolve) => setImmediate(resolve));
      const releases: Array<() => void> = [];

      execFileMock.mockImplementation(
        (
          file: string,
          args: string[],
          _options: unknown,
          callback: (error: Error | null, result: { stdout: string; stderr: string }) => void
        ) => {
          if (file === 'ffprobe') {
            callback(null, { stdout: '12.679\n', stderr: '' });
            return;
          }
          // The download's output, written now so that releasing a slot stays synchronous.
          if (args.includes('--output')) {
            audioFilePath = outputFile(args, 'm4a');
            writeFileSync(audioFilePath, 'fake audio', 'utf-8');
          }
          releases.push(() => callback(null, { stdout: '{"id":"busy1"}', stderr: '' }));
        }
      );

      const first = downloadAudio(reel);
      await tick();
      releases.shift()?.(); // the download finishes and hands the only slot back
      await tick();
      await tick();
      const hog = fetchYtDlpJson('https://www.youtube.com/watch?v=hog1').catch(() => null);
      await tick(); // taken again, and the queue is at its limit of zero
      expect(execFileMock).toHaveBeenCalledTimes(2); // the hog is running, not refused

      expect(await first).toBe(audioFilePath);

      releases.shift()?.();
      await hog;
      await unlink(audioFilePath).catch(() => {});
      delete process.env.YT_DLP_MAX_CONCURRENCY;
      delete process.env.YT_DLP_MAX_QUEUE;
    });
  });

  describe('findSubtitleFile', () => {
    beforeEach(() => {
      jest.clearAllMocks();
    });

    it('should find file that starts with base name and has subtitle extension', async () => {
      const tempDir = tmpdir();
      const basePath = join(tempDir, 'subtitles_video123_1');
      const baseName = basename(basePath);
      const subtitleFilePath = join(tempDir, `${baseName}.en.srt`);

      await writeFile(subtitleFilePath, 'dummy', 'utf-8');
      await writeFile(join(tempDir, 'other.txt'), 'other', 'utf-8');

      const result = await findSubtitleFile(basePath, tempDir);

      expect(result).toBe(subtitleFilePath);
    });

    it('should return null when no suitable files are found', async () => {
      const tempDir = tmpdir();
      const basePath = join(tempDir, 'subtitles_video123_2');

      await writeFile(join(tempDir, 'file.txt'), 'file', 'utf-8');

      const result = await findSubtitleFile(basePath, tempDir);

      expect(result).toBeNull();
    });
  });

  describe('supported extractors only (ADR 009)', () => {
    afterEach(() => {
      delete process.env.YT_DLP_EXTRA_ARGS;
    });

    const limitOf = (args: string[]) => args.slice(args.lastIndexOf('--use-extractors'));

    it('limits every run to the extractors of the supported platforms, after YT_DLP_EXTRA_ARGS', () => {
      process.env.YT_DLP_EXTRA_ARGS = '--use-extractors all';
      const optionalArgs: string[] = [];
      appendYtDlpEnvArgs(optionalArgs, {});
      expect(optionalArgs.slice(-2)).toEqual(['--use-extractors', youtube.SUPPORTED_EXTRACTORS]);
    });

    it('allows an extractor family for each platform of ALLOWED_VIDEO_DOMAINS', () => {
      const families = youtube.SUPPORTED_EXTRACTORS.split(',').map(
        (r) => new RegExp(`^(?:${r})$`, 'i')
      );
      for (const domain of ALLOWED_VIDEO_DOMAINS) {
        const platform = extractPlatformFromUrl(`https://${domain}/`);
        expect([domain, platform, families.some((f) => f.test(platform))]).toEqual([
          domain,
          platform,
          true,
        ]);
      }
      // The generic extractor must never load (ADR 009).
      expect(families.some((f) => f.test('generic'))).toBe(false);
      // Names of the extractors that yt-dlp 2026.03.13 picks for the URL shapes that callers
      // send (offline suitable() check, 2026-11-27). A rename in yt-dlp shows up here.
      for (const name of [
        'youtube',
        'youtube:tab',
        'youtube:search',
        'twitter',
        'instagram',
        'instagram:story',
        'tiktok',
        'vm.tiktok',
        'twitch:vod',
        'twitch:clips',
        'twitch:stream',
        'vimeo',
        'facebook',
        'facebook:reel',
        'bilibili',
        'bilibilibangumi',
        'vk',
        'dailymotion',
        'reddit',
      ]) {
        expect([name, families.some((f) => f.test(name))]).toEqual([name, true]);
      }
      for (const name of ['generic', 'peertube', 'web.archive:youtube']) {
        expect([name, families.some((f) => f.test(name))]).toEqual([name, false]);
      }
    });

    const runs: Array<[string, () => Promise<unknown>]> = [
      ['metadata', () => fetchYtDlpJson('https://www.youtube.com/watch?v=dQw4w9WgXcQ')],
      [
        'track',
        () => downloadSubtitles('https://www.youtube.com/watch?v=dQw4w9WgXcQ', 'official', 'en'),
      ],
      [
        'playlist',
        () =>
          downloadPlaylistSubtitles('https://www.youtube.com/playlist?list=PLx', { lang: 'en' }),
      ],
      [
        'comments',
        () =>
          fetchYtDlpJson('https://www.youtube.com/watch?v=dQw4w9WgXcQ', undefined, [
            '--write-comments',
          ]),
      ],
      ['search', () => searchVideos('mcp', 3)],
      ['audio', () => downloadAudio('https://www.youtube.com/watch?v=dQw4w9WgXcQ')],
      ['frame', () => captureVideoFrame('https://www.youtube.com/watch?v=dQw4w9WgXcQ', 5)],
    ];

    it.each(runs)('passes the extractor limit to the %s run', async (_kind, run) => {
      const seen: string[][] = [];
      execFileMock.mockImplementation(
        (
          file: string,
          args: string[],
          _options: unknown,
          callback: (error: Error | null) => void
        ) => {
          if (file === 'yt-dlp') seen.push(args);
          const error = Object.assign(new Error('Command failed: yt-dlp'), {
            code: 1,
            stderr: 'ERROR: something we have never seen',
          });
          callback(error);
        }
      );
      await run().catch(() => undefined);
      expect(seen.length).toBeGreaterThan(0);
      for (const args of seen) {
        expect(limitOf(args).slice(0, 2)).toEqual([
          '--use-extractors',
          youtube.SUPPORTED_EXTRACTORS,
        ]);
      }
    });
  });

  describe('Vimeo through the player (ADR 011)', () => {
    const page = 'https://vimeo.com/76979871';
    const player = 'http://player.vimeo.com/video/76979871';
    /** The last argument of each yt-dlp run: the address that it opens. */
    const opened = () =>
      execFileMock.mock.calls
        .filter(([file]) => file === 'yt-dlp')
        .map(([, args]) => (args as string[]).at(-1));

    beforeEach(() => {
      jest.clearAllMocks();
    });

    it.each<[string, (url: string) => Promise<unknown>]>([
      ['captions', (url) => downloadSubtitles(url, 'official', 'en')],
      ['video info', (url) => fetchYtDlpJson(url)],
      ['audio', (url) => downloadAudio(url)],
      ['a frame', (url) => captureVideoFrame(url, 1)],
      ['a playlist', (url) => downloadPlaylistSubtitles(url, { type: 'official', lang: 'en' })],
    ])('opens the player for %s, and leaves YouTube alone', async (_name, run) => {
      mockExecFileFailure('ERROR: something we have never seen');
      await run(page).catch(() => {});
      expect(opened().length).toBeGreaterThan(0);
      expect(new Set(opened())).toEqual(new Set([player]));

      execFileMock.mockClear();
      const youtubeUrl = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ';
      await run(youtubeUrl).catch(() => {});
      expect(new Set(opened())).toEqual(new Set([youtubeUrl]));
    });

    it.each([
      ['a Vimeo login', '.vimeo.com\tTRUE\t/\tTRUE\t1999999999\tvimeo\tsession', page],
      ['an HttpOnly login', '#HttpOnly_.vimeo.com\tTRUE\t/\tTRUE\t1999999999\tvimeo\ts', page],
      ['no Vimeo login', '.vimeo.com\tTRUE\t/\tTRUE\t1999999999\tvuid\tx', player],
      ['a login of another site', '.notvimeo.com\tTRUE\t/\tTRUE\t1999999999\tvimeo\tx', player],
    ])('with %s in the cookies file, opens the right address', async (_name, line, expected) => {
      const cookies = join(tmpdir(), 'cookies_vimeo_player.txt');
      await writeFile(cookies, `# Netscape HTTP Cookie File\n${line}\n`);
      process.env.COOKIES_FILE_PATH = cookies;
      try {
        mockExecFileSuccess(JSON.stringify({ id: '76979871' }));
        await fetchYtDlpJson(page);
        expect(opened()).toEqual([expected]);
      } finally {
        delete process.env.COOKIES_FILE_PATH;
        await unlink(cookies);
      }
    });

    it('gives the caller the page of the video, not the player', async () => {
      mockExecFileSuccess(JSON.stringify({ id: '76979871', title: 'T', webpage_url: player }));
      await expect(fetchVideoInfo(page)).resolves.toMatchObject({ webpageUrl: page });
    });

    it('keeps the webpage_url of yt-dlp for an address that it did not change', async () => {
      const canonical = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ';
      mockExecFileSuccess(JSON.stringify({ id: 'dQw4w9WgXcQ', webpage_url: canonical }));
      await expect(fetchVideoInfo('https://youtu.be/dQw4w9WgXcQ')).resolves.toMatchObject({
        webpageUrl: canonical,
      });
    });

    it('stops a caption call at a login wall, so no fallback run follows', async () => {
      mockExecFileFailure('ERROR: [Reddit] x: Account authentication is required. Use --cookies');
      await expect(
        downloadSubtitles('https://www.reddit.com/r/v/comments/x/y/', 'official', 'en')
      ).rejects.toMatchObject({ name: 'YtDlpError', reason: 'login_required' });
      expect(opened()).toHaveLength(1);
    });
  });

  describe('getYtDlpEnv and appendYtDlpEnvArgs', () => {
    afterEach(() => {
      delete process.env.YT_DLP_JS_RUNTIMES;
      delete process.env.YT_DLP_REMOTE_COMPONENTS;
      delete process.env.COOKIES_FILE_PATH;
      delete process.env.YT_DLP_PROXY;
      delete process.env.YT_DLP_RETRIES;
      delete process.env.YT_DLP_RETRY_SLEEP;
      delete process.env.YT_DLP_SLEEP_REQUESTS;
      delete process.env.YT_DLP_SLEEP_INTERVAL;
      delete process.env.YT_DLP_MAX_SLEEP_INTERVAL;
      delete process.env.YT_DLP_SLEEP_SUBTITLES;
      delete process.env.YT_DLP_EXTRA_ARGS;
      delete process.env.YT_DLP_NO_WARNINGS;
    });

    it('should read and trim environment variables for yt-dlp', () => {
      process.env.YT_DLP_JS_RUNTIMES = ' node ';
      process.env.YT_DLP_REMOTE_COMPONENTS = ' custom ';
      process.env.COOKIES_FILE_PATH = ' /path/to/cookies.txt ';
      process.env.YT_DLP_PROXY = ' http://proxy:8080 ';

      const env = getYtDlpEnv();

      expect(env).toEqual({
        jsRuntimes: 'node',
        remoteComponents: 'custom',
        cookiesFilePathFromEnv: '/path/to/cookies.txt',
        proxyFromEnv: 'http://proxy:8080',
      });
    });

    it('should provide default remoteComponents when not set', () => {
      const env = getYtDlpEnv();

      expect(env.remoteComponents).toBe('ejs:github');
    });

    it('should append yt-dlp flags to be placed before the URL argument', () => {
      const baseArgs = ['--dump-single-json', '--skip-download'];
      const optionalArgs: string[] = [];
      const url = 'https://example.com';

      const env = {
        jsRuntimes: 'node',
        remoteComponents: 'ejs:github',
        cookiesFilePathFromEnv: '/cookies.txt',
        proxyFromEnv: 'socks5://127.0.0.1:9050',
      };

      appendYtDlpEnvArgs(optionalArgs, env);
      const args = [...baseArgs, ...optionalArgs, url];

      expect(args).toEqual([
        '--dump-single-json',
        '--skip-download',
        '--no-progress',
        '--quiet',
        '--cookies',
        '/cookies.txt',
        '--proxy',
        'socks5://127.0.0.1:9050',
        '--js-runtimes',
        'node',
        '--remote-components',
        'ejs:github',
        '--use-extractors',
        youtube.SUPPORTED_EXTRACTORS,
        'https://example.com',
      ]);
    });

    it('should never hand yt-dlp the original cookies file, even a writable one', async () => {
      // yt-dlp truncates and rewrites the file it is given when it exits. A run killed during
      // that write emptied the shared file on prod, and every later run refused it.
      const writablePath = join(tmpdir(), 'cookies_writable.txt');
      await writeFile(writablePath, '# Netscape\n', 'utf-8');

      const { path, cleanup } = await copyCookiesFile(writablePath);

      expect(path).not.toBe(writablePath);
      await expect(readFile(path, 'utf-8')).resolves.toBe('# Netscape\n');
      // A signed-in session in a tmpdir that may be shared.
      expect((await stat(path)).mode & 0o777).toBe(0o600);
      await cleanup();
      await expect(access(path, constants.F_OK)).rejects.toThrow();
      await expect(access(writablePath, constants.F_OK)).resolves.toBeUndefined();
      await unlink(writablePath).catch(() => {});
    });

    it('gives each call its own copy when calls start in one millisecond', async () => {
      const original = join(tmpdir(), 'cookies_same_ms.txt');
      await writeFile(original, 'x', 'utf-8');
      const dateSpy = jest.spyOn(Date, 'now').mockReturnValue(1234567890);

      const [first, second] = await Promise.all([
        copyCookiesFile(original),
        copyCookiesFile(original),
      ]);

      expect(first.path).not.toBe(second.path);
      await first.cleanup();
      await second.cleanup();
      await unlink(original).catch(() => {});
      dateSpy.mockRestore();
    });

    it('should copy to temp when cookies file is read-only and cleanup removes temp', async () => {
      const readOnlyPath = join(tmpdir(), 'cookies_readonly.txt');
      // A failed run of this case leaves the file read-only behind it.
      await unlink(readOnlyPath).catch(() => {});
      await writeFile(readOnlyPath, '# Netscape\n', 'utf-8');
      const { chmod } = await import('node:fs/promises');
      await chmod(readOnlyPath, 0o444);

      const { path, cleanup } = await copyCookiesFile(readOnlyPath);

      expect(path).not.toBe(readOnlyPath);
      expect(path).toContain(tmpdir());
      expect(path).toMatch(/cookies_[\w-]+\.txt$/);
      await expect(access(path, constants.F_OK)).resolves.toBeUndefined();
      await cleanup();
      await expect(access(path, constants.F_OK)).rejects.toThrow();
      await chmod(readOnlyPath, 0o644);
      await unlink(readOnlyPath).catch(() => {});
    });

    it('should add --proxy when proxyFromEnv is set and omit when unset', () => {
      const baseArgs = ['--skip-download'];
      const url = 'https://example.com';

      const optionalWithProxy: string[] = [];
      appendYtDlpEnvArgs(optionalWithProxy, {
        proxyFromEnv: 'http://user:pass@proxy:8080',
      });
      expect([...baseArgs, ...optionalWithProxy, url]).toEqual([
        '--skip-download',
        '--no-progress',
        '--quiet',
        '--proxy',
        'http://user:pass@proxy:8080',
        '--use-extractors',
        youtube.SUPPORTED_EXTRACTORS,
        'https://example.com',
      ]);

      const optionalWithoutProxy: string[] = [];
      appendYtDlpEnvArgs(optionalWithoutProxy, {});
      expect([...baseArgs, ...optionalWithoutProxy, url]).toEqual([
        '--skip-download',
        '--no-progress',
        '--quiet',
        '--use-extractors',
        youtube.SUPPORTED_EXTRACTORS,
        'https://example.com',
      ]);
    });

    it('should add -R and --retry-sleep when YT_DLP_RETRIES and YT_DLP_RETRY_SLEEP are set', () => {
      process.env.YT_DLP_RETRIES = '15';
      process.env.YT_DLP_RETRY_SLEEP = 'linear=1::2';
      const optionalArgs: string[] = [];
      appendYtDlpEnvArgs(optionalArgs, {});
      const args = ['--skip-download', ...optionalArgs, 'https://example.com'];

      expect(args).toContain('-R');
      expect(args).toContain('15');
      expect(args).toContain('--retry-sleep');
      expect(args).toContain('linear=1::2');
      expect(args.at(-1)).toBe('https://example.com');
    });

    it('should add YT_DLP_EXTRA_ARGS when set', () => {
      process.env.YT_DLP_EXTRA_ARGS = '--no-check-certificate -v';
      const optionalArgs: string[] = [];
      appendYtDlpEnvArgs(optionalArgs, {});
      const args = ['--skip-download', ...optionalArgs, 'https://example.com'];

      expect(args).toContain('--no-check-certificate');
      expect(args).toContain('-v');
      expect(args.at(-1)).toBe('https://example.com');
    });

    it('should add --no-warnings when YT_DLP_NO_WARNINGS is 1', () => {
      process.env.YT_DLP_NO_WARNINGS = '1';
      const optionalArgs: string[] = [];
      appendYtDlpEnvArgs(optionalArgs, {});
      const args = ['--skip-download', ...optionalArgs, 'https://example.com'];

      expect(args).toContain('--no-warnings');
      expect(args).toContain('--no-progress');
      expect(args).toContain('--quiet');
      expect(args.at(-1)).toBe('https://example.com');
    });

    it('should add sleep options when env vars are set', () => {
      process.env.YT_DLP_SLEEP_REQUESTS = '1';
      process.env.YT_DLP_SLEEP_INTERVAL = '2';
      process.env.YT_DLP_MAX_SLEEP_INTERVAL = '10';
      process.env.YT_DLP_SLEEP_SUBTITLES = '1';
      const optionalArgs: string[] = [];
      appendYtDlpEnvArgs(optionalArgs, {});
      const args = ['--skip-download', ...optionalArgs, 'https://example.com'];

      expect(args).toContain('--sleep-requests');
      expect(args).toContain('1');
      expect(args).toContain('--sleep-interval');
      expect(args).toContain('2');
      expect(args).toContain('--max-sleep-interval');
      expect(args).toContain('10');
      expect(args).toContain('--sleep-subtitles');
      expect(args).toContain('1');
      expect(args.at(-1)).toBe('https://example.com');
    });

    it('should omit --no-progress and --quiet when opts.quiet is false', () => {
      const optionalArgs: string[] = [];
      appendYtDlpEnvArgs(optionalArgs, {}, { quiet: false });
      expect(optionalArgs).not.toContain('--quiet');
      expect(optionalArgs).not.toContain('--no-progress');
    });
  });

  describe('appendYtDlpSubtitleArgs', () => {
    afterEach(() => {
      delete process.env.YT_DLP_ENCODING;
    });

    it('should add --encoding when YT_DLP_ENCODING is set', () => {
      process.env.YT_DLP_ENCODING = 'utf-8';
      const optionalArgs: string[] = [];
      appendYtDlpSubtitleArgs(optionalArgs);
      const args = ['--sub-format', 'srt', ...optionalArgs, 'https://example.com'];

      expect(args).toContain('--encoding');
      expect(args).toContain('utf-8');
      expect(args.at(-1)).toBe('https://example.com');
    });

    it('should not add --encoding when YT_DLP_ENCODING is unset', () => {
      const optionalArgs: string[] = [];
      appendYtDlpSubtitleArgs(optionalArgs);

      expect(optionalArgs).not.toContain('--encoding');
    });
  });

  describe('appendYtDlpAudioArgs', () => {
    afterEach(() => {
      delete process.env.YT_DLP_AUDIO_CONCURRENT_FRAGMENTS;
      delete process.env.YT_DLP_AUDIO_LIMIT_RATE;
      delete process.env.YT_DLP_AUDIO_THROTTLED_RATE;
      delete process.env.YT_DLP_AUDIO_RETRIES;
      delete process.env.YT_DLP_AUDIO_FRAGMENT_RETRIES;
      delete process.env.YT_DLP_AUDIO_RETRY_SLEEP;
      delete process.env.YT_DLP_AUDIO_BUFFER_SIZE;
      delete process.env.YT_DLP_AUDIO_HTTP_CHUNK_SIZE;
      delete process.env.YT_DLP_AUDIO_DOWNLOADER;
      delete process.env.YT_DLP_AUDIO_DOWNLOADER_ARGS;
    });

    it('should add audio-specific args when env vars are set', () => {
      process.env.YT_DLP_AUDIO_CONCURRENT_FRAGMENTS = '8';
      process.env.YT_DLP_AUDIO_LIMIT_RATE = '2M';
      process.env.YT_DLP_AUDIO_FRAGMENT_RETRIES = '20';
      const optionalArgs: string[] = [];
      appendYtDlpAudioArgs(optionalArgs);
      const args = ['-f', 'bestaudio', ...optionalArgs, 'https://example.com'];

      expect(args).toContain('-N');
      expect(args).toContain('8');
      expect(args).toContain('-r');
      expect(args).toContain('2M');
      expect(args).toContain('--fragment-retries');
      expect(args).toContain('20');
      expect(args.at(-1)).toBe('https://example.com');
    });

    it('should not add args when no audio env vars are set', () => {
      const optionalArgs: string[] = [];
      appendYtDlpAudioArgs(optionalArgs);

      expect(optionalArgs).toEqual([]);
    });
  });

  describe('fetchVideoChapters', () => {
    beforeEach(() => {
      jest.clearAllMocks();
    });

    it('should use preFetchedData when provided and not call fetchYtDlpJson', async () => {
      const url = 'https://www.youtube.com/watch?v=video123';
      const preFetchedData = {
        id: 'video123',
        chapters: [
          { start_time: 0, end_time: 60, title: 'Intro' },
          { start_time: 60, end_time: 120, title: 'Main' },
        ],
      };

      const result = await fetchVideoChapters(url, undefined, preFetchedData);

      expect(execFileMock).not.toHaveBeenCalled();
      expect(result).toEqual([
        { startTime: 0, endTime: 60, title: 'Intro' },
        { startTime: 60, endTime: 120, title: 'Main' },
      ]);
    });

    it('should return an empty list for a video without chapters', async () => {
      const result = await fetchVideoChapters('https://www.youtube.com/watch?v=x', undefined, {
        id: 'x',
        chapters: null as unknown as undefined,
      });
      expect(result).toEqual([]);
    });

    it('should return null when preFetchedData is null', async () => {
      const result = await fetchVideoChapters('https://www.youtube.com/watch?v=x', undefined, null);
      expect(execFileMock).not.toHaveBeenCalled();
      expect(result).toBeNull();
    });
  });

  describe('fetchYtDlpJson and fetchVideoInfo', () => {
    // yt-dlp takes the last value of an option, so the arguments of the caller must follow
    // those of YT_DLP_EXTRA_ARGS. The comment limit depends on it (src/comments.ts).
    it('puts the extra arguments after YT_DLP_EXTRA_ARGS and before the URL', async () => {
      process.env.YT_DLP_EXTRA_ARGS = '--extractor-args youtube:player_client=web';
      mockExecFileFailure('ERROR: something we have never seen');
      const url = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ';

      try {
        await fetchYtDlpJson(url, undefined, ['--extractor-args', 'youtube:max_comments=5']);
      } finally {
        delete process.env.YT_DLP_EXTRA_ARGS;
      }

      const args = execFileMock.mock.calls.at(-1)?.[1] as string[];
      expect(args.slice(-3)).toEqual(['--extractor-args', 'youtube:max_comments=5', url]);
      expect(args).toContain('youtube:player_client=web');
    });

    beforeEach(() => {
      jest.clearAllMocks();
      delete process.env.YT_DLP_IGNORE_NO_FORMATS;
    });

    it('should pass --quiet, --no-progress and --ignore-no-formats-error to yt-dlp by default', async () => {
      let capturedArgs: string[] = [];
      execFileMock.mockImplementation(
        (
          _file: string,
          args: string[],
          _options: unknown,
          callback: (error: Error | null, result: { stdout: string; stderr: string }) => void
        ) => {
          capturedArgs = args;
          callback(null, { stdout: JSON.stringify({ id: 'v1', title: 'T' }), stderr: '' });
        }
      );

      await fetchYtDlpJson('https://www.youtube.com/watch?v=v1');

      expect(capturedArgs).toContain('--quiet');
      expect(capturedArgs).toContain('--no-progress');
      expect(capturedArgs).toContain('--ignore-no-formats-error');
    });

    it('should not pass --ignore-no-formats-error when YT_DLP_IGNORE_NO_FORMATS is 0', async () => {
      process.env.YT_DLP_IGNORE_NO_FORMATS = '0';
      let capturedArgs: string[] = [];
      execFileMock.mockImplementation(
        (
          _file: string,
          args: string[],
          _options: unknown,
          callback: (error: Error | null, result: { stdout: string; stderr: string }) => void
        ) => {
          capturedArgs = args;
          callback(null, { stdout: JSON.stringify({ id: 'v1', title: 'T' }), stderr: '' });
        }
      );

      await fetchYtDlpJson('https://www.youtube.com/watch?v=v1');

      expect(capturedArgs).not.toContain('--ignore-no-formats-error');
    });

    it('should return parsed JSON from yt-dlp', async () => {
      const url = 'https://www.youtube.com/watch?v=video123';
      const ytDlpJson = {
        id: 'video123',
        title: 'Test title',
        duration: 120,
        view_count: 10,
      };

      execFileMock.mockImplementation(
        (
          _file: string,
          _args: string[],
          _options: unknown,
          callback: (error: Error | null, result: { stdout: string; stderr: string }) => void
        ) => {
          callback(null, { stdout: JSON.stringify(ytDlpJson), stderr: '' });
        }
      );

      const result = await fetchYtDlpJson(url);

      expect(result).toEqual(ytDlpJson);
    });

    it('should return null when yt-dlp stdout is empty', async () => {
      execFileMock.mockImplementation(
        (
          _file: string,
          _args: string[],
          _options: unknown,
          callback: (error: Error | null, result: { stdout: string; stderr: string }) => void
        ) => {
          callback(null, { stdout: '   ', stderr: '' });
        }
      );

      const result = await fetchYtDlpJson('https://www.youtube.com/watch?v=video123');

      expect(result).toBeNull();
    });

    it('should return null when yt-dlp throws an error', async () => {
      execFileMock.mockImplementation(
        (
          _file: string,
          _args: string[],
          _options: unknown,
          callback: (error: Error | null, result: { stdout: string; stderr: string }) => void
        ) => {
          const error = new Error('yt-dlp failed') as any;
          error.stdout = '';
          error.stderr = 'error';
          callback(error, { stdout: '', stderr: 'error' });
        }
      );

      const result = await fetchYtDlpJson('https://www.youtube.com/watch?v=video123');

      expect(result).toBeNull();
    });

    it('should map YtDlpVideoInfo to VideoInfo', async () => {
      const url = 'https://www.youtube.com/watch?v=video123';
      const ytDlpJson = {
        id: 'video123',
        title: 'Test title',
        uploader: 'Uploader',
        uploader_id: 'uploader123',
        channel: 'Channel',
        channel_id: 'channel123',
        channel_url: 'https://example.com/channel',
        duration: 120,
        description: 'Description',
        upload_date: '20250101',
        webpage_url: 'https://example.com/watch?v=video123',
        view_count: 42,
        like_count: 5,
      };

      execFileMock.mockImplementation(
        (
          _file: string,
          _args: string[],
          _options: unknown,
          callback: (error: Error | null, result: { stdout: string; stderr: string }) => void
        ) => {
          callback(null, { stdout: JSON.stringify(ytDlpJson), stderr: '' });
        }
      );

      const info = await fetchVideoInfo(url);

      expect(info).toEqual({
        id: 'video123',
        title: 'Test title',
        uploader: 'Uploader',
        uploaderId: 'uploader123',
        channel: 'Channel',
        channelId: 'channel123',
        channelUrl: 'https://example.com/channel',
        duration: 120,
        description: 'Description',
        uploadDate: '20250101',
        webpageUrl: 'https://example.com/watch?v=video123',
        viewCount: 42,
        likeCount: 5,
        commentCount: null,
        tags: null,
        categories: null,
        liveStatus: null,
        isLive: null,
        wasLive: null,
        availability: null,
        thumbnail: null,
        thumbnails: null,
      });
    });

    it('should return null from fetchVideoInfo when yt-dlp returns empty output', async () => {
      execFileMock.mockImplementation(
        (
          _file: string,
          _args: string[],
          _options: unknown,
          callback: (error: Error | null, result: { stdout: string; stderr: string }) => void
        ) => {
          callback(null, { stdout: '   ', stderr: '' });
        }
      );

      const info = await fetchVideoInfo('https://www.youtube.com/watch?v=video123');

      expect(info).toBeNull();
    });
  });

  describe('searchVideos', () => {
    beforeEach(() => {
      jest.clearAllMocks();
    });

    it('should return parsed search results from yt-dlp', async () => {
      const searchJson = {
        entries: [
          {
            id: 'vid1',
            title: 'Video One',
            webpage_url: 'https://www.youtube.com/watch?v=vid1',
            duration: 120,
            uploader: 'Channel One',
            view_count: 1000,
            thumbnail: 'https://i.ytimg.com/vi/vid1/default.jpg',
          },
        ],
      };

      execFileMock.mockImplementation(
        (
          file: string,
          args: string[],
          _options: unknown,
          callback: (error: Error | null, result: { stdout: string; stderr: string }) => void
        ) => {
          expect(file).toBe('yt-dlp');
          expect(args).toContain('--flat-playlist');
          expect(args).toContain('--dump-single-json');
          expect(args.some((a) => a.startsWith('ytsearch'))).toBe(true);
          expect(args.some((a) => a.includes('test query'))).toBe(true);
          callback(null, { stdout: JSON.stringify(searchJson), stderr: '' });
        }
      );

      const result = await searchVideos('test query', 10);

      expect(result).toEqual([
        {
          videoId: 'vid1',
          title: 'Video One',
          url: 'https://www.youtube.com/watch?v=vid1',
          duration: 120,
          uploader: 'Channel One',
          viewCount: 1000,
          thumbnail: 'https://i.ytimg.com/vi/vid1/default.jpg',
        },
      ]);
    });

    it('should fall back to i.ytimg.com thumbnail when yt-dlp omits thumbnail', async () => {
      const searchJson = {
        entries: [
          {
            id: 'vid2',
            title: 'Video Two',
            webpage_url: 'https://www.youtube.com/watch?v=vid2',
            duration: 60,
            uploader: 'Channel Two',
            view_count: 500,
          },
        ],
      };

      execFileMock.mockImplementation(
        (
          _file: string,
          _args: string[],
          _options: unknown,
          callback: (error: Error | null, result: { stdout: string; stderr: string }) => void
        ) => {
          callback(null, { stdout: JSON.stringify(searchJson), stderr: '' });
        }
      );

      const result = await searchVideos('query', 10);

      expect(result).toEqual([
        {
          videoId: 'vid2',
          title: 'Video Two',
          url: 'https://www.youtube.com/watch?v=vid2',
          duration: 60,
          uploader: 'Channel Two',
          viewCount: 500,
          thumbnail: 'https://i.ytimg.com/vi/vid2/hqdefault.jpg',
        },
      ]);
    });

    it('should return empty array when yt-dlp stdout is empty', async () => {
      execFileMock.mockImplementation(
        (
          _file: string,
          _args: string[],
          _options: unknown,
          callback: (error: Error | null, result: { stdout: string; stderr: string }) => void
        ) => {
          callback(null, { stdout: '   ', stderr: '' });
        }
      );

      const result = await searchVideos('query', 5);

      expect(result).toEqual([]);
    });

    it('should return null when yt-dlp throws an error', async () => {
      execFileMock.mockImplementation(
        (
          _file: string,
          _args: string[],
          _options: unknown,
          callback: (error: Error | null, result: { stdout: string; stderr: string }) => void
        ) => {
          const error = new Error('yt-dlp failed') as any;
          error.stdout = '';
          error.stderr = 'error';
          callback(error, { stdout: '', stderr: 'error' });
        }
      );

      const result = await searchVideos('query', 10);

      expect(result).toBeNull();
    });

    it('should clamp limit to 1-50 range', async () => {
      execFileMock.mockImplementation(
        (
          file: string,
          args: string[],
          _opts: unknown,
          cb: (e: null, r: { stdout: string }) => void
        ) => {
          const ytsearchArg = args.find((a) => a.startsWith('ytsearch'));
          expect(ytsearchArg).toBe('ytsearch50:query'); // 100 clamped to 50
          cb(null, { stdout: JSON.stringify({ entries: [] }) });
        }
      );
      await searchVideos('query', 100);

      execFileMock.mockImplementation(
        (
          file: string,
          args: string[],
          _opts: unknown,
          cb: (e: null, r: { stdout: string }) => void
        ) => {
          const ytsearchArg = args.find((a) => a.startsWith('ytsearch'));
          expect(ytsearchArg).toBe('ytsearch1:query'); // 0 clamped to 1
          cb(null, { stdout: JSON.stringify({ entries: [] }) });
        }
      );
      await searchVideos('query', 0);
    });

    it('should pass dateBefore, date, matchFilter to yt-dlp when provided', async () => {
      execFileMock.mockImplementation(
        (
          _file: string,
          args: string[],
          _opts: unknown,
          cb: (e: null, r: { stdout: string }) => void
        ) => {
          expect(args).toContain('--datebefore');
          expect(args[args.indexOf('--datebefore') + 1]).toBe('now-1year');
          expect(args).toContain('--date');
          expect(args[args.indexOf('--date') + 1]).toBe('20231215');
          expect(args).toContain('--match-filter');
          expect(args[args.indexOf('--match-filter') + 1]).toBe('!is_live');
          cb(null, { stdout: JSON.stringify({ entries: [] }) });
        }
      );
      await searchVideos('query', 10, undefined, {
        dateBefore: 'now-1year',
        date: '20231215',
        matchFilter: '!is_live',
      });
    });
  });

  describe('collectExecFileErrorDetails', () => {
    it('should include exitCode, cmd, and streams when present', () => {
      const err = new Error('Command failed: yt-dlp') as Error & {
        code?: number;
        cmd?: string;
        stdout?: string;
        stderr?: string;
      };
      err.code = 1;
      err.cmd = 'yt-dlp --help';
      err.stderr = 'boom';
      const d = collectExecFileErrorDetails(err);
      expect(d.message).toContain('Command failed');
      expect(d.exitCode).toBe(1);
      expect(d.cmd).toBe('yt-dlp --help');
      expect(d.stderr).toBe('boom');
    });
  });

  describe('proxy in log lines (#99)', () => {
    const proxy = 'http://user:s3cret@proxy.example.com:8080';
    const pageUrl = 'https://www.youtube.com/watch?v=abc123';
    const streamLine = 'Failed to fetch stream info for frame capture';
    const sectionLine = 'Error downloading video section for frame';
    type ExecCallback = (error: Error | null, result?: { stdout: string; stderr: string }) => void;
    type LogMock = jest.Mock<void, [Record<string, unknown>, string]>;

    let logger: { info: LogMock; error: LogMock; warn: LogMock; debug: LogMock };

    /** The fields of the log line with this message. */
    function lineFields(message: string): Record<string, string> {
      const calls = [...logger.warn.mock.calls, ...logger.error.mock.calls];
      const call = calls.find(([, msg]) => msg === message);
      if (!call) throw new Error(`no log line: ${message}`);
      return call[0] as Record<string, string>;
    }

    /** A failed run as Node reports it: the message and `cmd` hold the real command line. */
    function runFailure(file: string, args: string[], stderr: string): Error {
      const cmd = [file, ...args].join(' ');
      return Object.assign(new Error(`Command failed: ${cmd}\n${stderr}`), {
        code: 1,
        cmd,
        stdout: `stdout ${proxy}`,
        stderr,
      });
    }

    /** Every run fails with this stderr. */
    function mockFailingRuns(stderr = `[debug] Proxy map: {'all': '${proxy}'}`) {
      execFileMock.mockImplementation(
        (file: string, args: string[], _options: unknown, callback: ExecCallback) => {
          callback(runFailure(file, args, stderr));
        }
      );
    }

    function expectMasked(fields: Record<string, string>) {
      for (const name of ['error', 'cmd', 'stdout', 'stderr']) {
        expect(fields[name]).toContain('<proxy>');
        expect(fields[name]).not.toContain('s3cret');
        expect(fields[name]).not.toContain('proxy.example.com');
      }
    }

    beforeEach(() => {
      jest.clearAllMocks();
      process.env.YT_DLP_PROXY = proxy;
      logger = { info: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn() };
    });

    afterEach(() => {
      delete process.env.YT_DLP_PROXY;
    });

    it('masks the proxy in each field and keeps the page URL in cmd', async () => {
      mockFailingRuns();

      await captureVideoFrame(pageUrl, 10, { format: 'jpeg' }, logger as any);

      for (const message of [streamLine, sectionLine]) {
        const fields = lineFields(message);
        expectMasked(fields);
        expect(fields.cmd).toContain('--proxy <proxy>');
        expect(fields.cmd.endsWith(pageUrl)).toBe(true);
      }
    });

    it.each([
      'https://www.tiktok.com/@some.user:1/video/7301',
      'https://example.com?x=a:b@c',
      'https://example.com#a:b@c',
    ])('keeps a page URL with @ after the host whole in cmd: %s', async (page) => {
      mockFailingRuns();

      await captureVideoFrame(page, 10, { format: 'jpeg' }, logger as any);

      expect(lineFields(streamLine).cmd.endsWith(page)).toBe(true);
    });

    it('masks credentials in a URL that differs from the configured value', async () => {
      mockFailingRuns('ERROR: socks5://other:pw2@relay.example.com:1080 refused');

      await captureVideoFrame(pageUrl, 10, { format: 'jpeg' }, logger as any);

      const { stderr } = lineFields(streamLine);
      expect(stderr).toBe('ERROR: socks5://<credentials>@relay.example.com:1080 refused');
    });

    it('masks a password with @ in a URL that differs from the configured value', async () => {
      mockFailingRuns('ERROR: http://user:p@ss@relay.example.com:1080 refused');

      await captureVideoFrame(pageUrl, 10, { format: 'jpeg' }, logger as any);

      const { stderr } = lineFields(streamLine);
      expect(stderr).toBe('ERROR: http://<credentials>@relay.example.com:1080 refused');
    });

    it('masks the proxy on the search failure line', async () => {
      mockFailingRuns();

      await searchVideos('query', 1, logger as any);

      const fields = lineFields('Error searching videos via yt-dlp');
      expectMasked(fields);
      expect(fields.cmd).toContain('--proxy <proxy>');
    });

    it('leaves an absent stream absent on the audio download line', async () => {
      execFileMock.mockImplementation(
        (_file: string, _args: string[], _options: unknown, callback: ExecCallback) => {
          callback(Object.assign(new Error(`Command failed: ${proxy}`), { code: 1 }));
        }
      );

      await downloadAudio(pageUrl, logger as any);

      const fields = lineFields('Error downloading audio via yt-dlp');
      expect(fields.error).toBe('Command failed: <proxy>');
      expect(fields.stdout).toBeUndefined();
      expect(fields.stderr).toBeUndefined();
    });

    it('masks the proxy on the audio download line', async () => {
      mockFailingRuns();

      await downloadAudio(pageUrl, logger as any);

      const fields = lineFields('Error downloading audio via yt-dlp');
      for (const name of ['error', 'stdout', 'stderr']) {
        expect(fields[name]).toContain('<proxy>');
        expect(fields[name]).not.toContain('s3cret');
      }
    });

    it('masks the proxy on the direct stream and capture failure lines', async () => {
      execFileMock.mockImplementation(
        (file: string, args: string[], _options: unknown, callback: ExecCallback) => {
          if (file === 'yt-dlp') {
            callback(null, { stdout: 'abc123\n212.5\nhttps://cdn.example/s.mp4\n', stderr: '' });
            return;
          }
          callback(runFailure(file, args, 'ffmpeg failed'));
        }
      );

      await captureVideoFrame(pageUrl, 10, { format: 'jpeg' }, logger as any);

      const { error } = lineFields(
        'Direct stream frame capture failed, trying section download fallback'
      );
      expect(error).toContain('-http_proxy <proxy>');
      expect(error).not.toContain('s3cret');
      expect(lineFields('Error capturing video frame').cmd).toContain('-http_proxy <proxy>');
    });

    it('keeps the reason and the field names when a proxy is set', async () => {
      mockFailingRuns("ERROR: Sign in to confirm you're not a bot");

      await expect(
        captureVideoFrame(pageUrl, 10, { format: 'jpeg' }, logger as any)
      ).rejects.toMatchObject({ reason: 'bot_check' });

      const fields = lineFields(streamLine);
      expect(fields.reason).toBe('bot_check');
      expect(Object.keys(fields).sort()).toEqual([
        'cmd',
        'error',
        'exitCode',
        'reason',
        'stderr',
        'stdout',
      ]);
    });

    it('leaves the text unchanged when no proxy is set', async () => {
      delete process.env.YT_DLP_PROXY;
      mockFailingRuns('ERROR: plain failure');

      await captureVideoFrame(pageUrl, 10, { format: 'jpeg' }, logger as any);

      const fields = lineFields(streamLine);
      expect(fields.stderr).toBe('ERROR: plain failure');
      expect(fields.cmd.endsWith(pageUrl)).toBe(true);
    });
  });

  describe('classifyYtDlpFailure', () => {
    const cases: Array<[string, string]> = [
      ["ERROR: [youtube] x: Sign in to confirm you're not a bot. Use --cookies", 'bot_check'],
      ['ERROR: Unable to download webpage: HTTP Error 429: Too Many Requests', 'rate_limited'],
      ['ERROR: [youtube] x: Private video. Sign in if you have been granted access', 'private'],
      ['ERROR: [youtube] x: Sign in to confirm your age', 'age_restricted'],
      ['ERROR: The uploader has not made this video available in your country', 'geo_blocked'],
      ['WARNING: [youtube] nsig extraction failed: Some players may not work', 'extractor'],
      ['ERROR: [youtube] x: Video unavailable. This video has been removed', 'unavailable'],
      ['ERROR: something we have never seen', 'unknown'],
      [
        'WARNING: [TikTok] The extractor specified to use impersonation for this download, but no impersonate target is available.\nERROR: [TikTok] 123: Unexpected response from webpage request',
        'extractor',
      ],
      [
        'ERROR: [dailymotion] x5: The extractor is attempting impersonation, but none of these impersonate targets are available: firefox.',
        'extractor',
      ],
      ['ERROR: [youtube] x: Video is unavailable', 'unavailable'],
      [
        "ERROR: [youtube] x: Video unavailable. This content isn't available, try again later. The current session has been rate-limited by YouTube for up to an hour.",
        'rate_limited',
      ],
      ['ERROR: [TikTok] 123: Your IP address is blocked from accessing this post', 'geo_blocked'],
      ['ERROR: [youtube:tab] UCx: This channel does not have a videos tab', 'unavailable'],
      // A run limited to SUPPORTED_EXTRACTORS (ADR 009) that meets a URL outside them.
      ['ERROR: No suitable extractor (Generic) found for URL https://example.com/x', 'unavailable'],
      ['ERROR: [youtube:tab] UCx: This channel does not have a shorts tab', 'unavailable'],
      // Texts from the hosted service's logs, 2026-11 (#128). They matched nothing before.
      [
        'ERROR: [Instagram] DQx: The webpage request was redirected to the login page. You have exceeded the rate-limit for accessing posts anonymously.',
        'rate_limited',
      ],
      [
        "ERROR: [Instagram] DQx: This content isn't available to everyone: It can't be seen by certain audiences.",
        'age_restricted',
      ],
      ['ERROR: [Instagram] DQx: There is no video in this post', 'unavailable'],
      ['ERROR: [TikTok] 7300: Video not available, status code 10204', 'unavailable'],
      // Login walls, texts of 2026-12 (#202). The first two matched nothing before.
      [
        'ERROR: [vimeo] 76979871: The web client only works when logged-in. Use --cookies, --cookies-from-browser',
        'login_required',
      ],
      [
        'ERROR: [Reddit] 6rrwyj: Account authentication is required. Use --cookies, --cookies-from-browser',
        'login_required',
      ],
      [
        'ERROR: [vimeo] 1: Cannot download embed-only video without embedding URL. Please call yt-dlp with the URL of the page that embeds this video.',
        'login_required',
      ],
      [
        'ERROR: [vimeo] 1084537: Unable to download webpage: HTTP Error 401: Unauthorized (caused by <HTTPError 401: Unauthorized>)',
        'login_required',
      ],
      [
        'ERROR: [vimeo] 148751763: Unable to download webpage: HTTP Error 404: Not Found (caused by <HTTPError 404: Not Found>)',
        'unavailable',
      ],
      // The same statuses on another platform stay a fault of the server's request.
      ['ERROR: [twitch] 1: Unable to download webpage: HTTP Error 401: Unauthorized', 'extractor'],
      ['ERROR: [twitch] 1: Unable to download webpage: HTTP Error 404: Not Found', 'extractor'],
    ];

    it.each(cases)('should classify %s as %s', (stderr, expected) => {
      expect(classifyYtDlpFailure({ message: 'Command failed: yt-dlp', stderr })).toBe(expected);
    });

    it('should read a kill by our own timeout as a timeout', () => {
      expect(classifyYtDlpFailure({ message: 'Command failed', signal: 'SIGTERM' })).toBe(
        'timeout'
      );
      // ffmpeg is ended with SIGKILL: it does not act on SIGTERM inside a network read.
      expect(classifyYtDlpFailure({ message: 'Command failed', signal: 'SIGKILL' })).toBe(
        'timeout'
      );
    });

    it('should prefer the stderr cause over the timeout signal', () => {
      expect(
        classifyYtDlpFailure({
          message: 'Command failed',
          signal: 'SIGTERM',
          stderr: 'HTTP Error 429: Too Many Requests',
        })
      ).toBe('rate_limited');
    });

    it('should keep a removed video unavailable when the impersonation warning is also there', () => {
      expect(
        classifyYtDlpFailure({
          message: 'Command failed',
          stderr:
            'WARNING: [youtube] x: no impersonate target is available\nERROR: [youtube] x: Video unavailable. This video has been removed',
        })
      ).toBe('unavailable');
    });

    it('should classify a bot check before an age check when both appear', () => {
      expect(
        classifyYtDlpFailure({
          message: 'Command failed',
          stderr: "Sign in to confirm you're not a bot; age-restricted",
        })
      ).toBe('bot_check');
    });
  });

  describe('yt-dlp failures that are about the server, not the video', () => {
    const botCheck = "ERROR: [youtube] x: Sign in to confirm you're not a bot";

    beforeEach(() => {
      jest.clearAllMocks();
    });

    it('should reject fetchYtDlpJson with a classified error on a bot check', async () => {
      mockExecFileFailure(botCheck);
      await expect(fetchYtDlpJson('https://www.youtube.com/watch?v=abc')).rejects.toMatchObject({
        name: 'YtDlpError',
        reason: 'bot_check',
        statusCode: 502,
      });
    });

    it('should reject fetchYtDlpJson with the per-video reason for a private video', async () => {
      mockExecFileFailure('ERROR: [youtube] x: Private video');
      await expect(fetchYtDlpJson('https://www.youtube.com/watch?v=abc')).rejects.toMatchObject({
        name: 'YtDlpError',
        reason: 'private',
        statusCode: 404,
      });
    });

    it('should leave room for the JSON of a dubbed video', async () => {
      // One 17-minute video with 21 audio tracks listed every auto-caption language once per
      // track: 11.7 MB of JSON, and the 10 MB cap killed yt-dlp on it (prod, 2026-09-24).
      execFileMock.mockImplementation(
        (
          _file: string,
          _args: string[],
          _options: unknown,
          callback: (error: Error | null, result?: { stdout: string; stderr: string }) => void
        ) => callback(null, { stdout: '{"id":"abc"}', stderr: '' })
      );

      await fetchYtDlpJson('https://www.youtube.com/watch?v=abc');

      const options = execFileMock.mock.calls[0][2] as { maxBuffer: number };
      expect(options.maxBuffer).toBeGreaterThan(12 * 1024 * 1024);
    });

    it('should give the JSON run a copy of the cookies, never the file itself', async () => {
      // The run that emptied the prod cookies file was this one.
      const original = join(tmpdir(), 'cookies_json_run.txt');
      await writeFile(original, '# Netscape\n', 'utf-8');
      process.env.COOKIES_FILE_PATH = original;
      execFileMock.mockImplementation(
        (
          _file: string,
          _args: string[],
          _options: unknown,
          callback: (error: Error | null, result?: { stdout: string; stderr: string }) => void
        ) => callback(null, { stdout: '{"id":"abc"}', stderr: '' })
      );

      try {
        await fetchYtDlpJson('https://www.youtube.com/watch?v=abc');
        const args = execFileMock.mock.calls[0][1] as string[];
        expect(args).toContain('--cookies');
        expect(args[args.indexOf('--cookies') + 1]).not.toBe(original);
      } finally {
        delete process.env.COOKIES_FILE_PATH;
        await unlink(original).catch(() => {});
      }
    });

    it('should keep returning null from fetchYtDlpJson when the reason is unknown', async () => {
      mockExecFileFailure('ERROR: something we have never seen');
      await expect(fetchYtDlpJson('https://www.youtube.com/watch?v=abc')).resolves.toBeNull();
    });

    it('should reject a frame capture of a private video after one yt-dlp run', async () => {
      mockExecFileFailure('ERROR: [youtube] x: Private video');
      await expect(
        captureVideoFrame('https://www.youtube.com/watch?v=abc', 10)
      ).rejects.toMatchObject({ name: 'YtDlpError', reason: 'private' });
      expect(execFileMock).toHaveBeenCalledTimes(1);
    });

    it('should reject a refusal that yt-dlp reports as a warning with exit code 0', async () => {
      // --ignore-no-formats-error: exit 0, a JSON stub without formats, the reason in stderr.
      const cases: Array<[string, string]> = [
        ['WARNING: [youtube] Private video\nWARNING: No video formats found!', 'private'],
        [
          'WARNING: [youtube] This video is unavailable\nWARNING: Requested format is not available',
          'unavailable',
        ],
      ];
      for (const [stderr, reason] of cases) {
        execFileMock.mockImplementation(
          (
            _file: string,
            _args: string[],
            _options: unknown,
            callback: (error: Error | null, result?: { stdout: string; stderr: string }) => void
          ) => {
            callback(null, {
              stdout: JSON.stringify({ id: 'x', title: 'youtube video #x', formats: [] }),
              stderr,
            });
          }
        );
        await expect(fetchYtDlpJson('https://www.youtube.com/watch?v=x')).rejects.toMatchObject({
          name: 'YtDlpError',
          reason,
        });
      }
    });

    it('should reject a bot check that yt-dlp reports as a warning when YT_DLP_NO_WARNINGS is 1', async () => {
      process.env.YT_DLP_NO_WARNINGS = '1';
      // Like yt-dlp: --no-warnings drops the WARNING lines, and the refusal is only there.
      execFileMock.mockImplementation(
        (
          _file: string,
          args: string[],
          _options: unknown,
          callback: (error: Error | null, result?: { stdout: string; stderr: string }) => void
        ) => {
          callback(null, {
            stdout: JSON.stringify({ id: 'x', title: 'youtube video #x', formats: [] }),
            stderr: args.includes('--no-warnings')
              ? ''
              : "WARNING: [youtube] x: Sign in to confirm you're not a bot\nWARNING: No video formats found!",
          });
        }
      );
      try {
        await expect(fetchYtDlpJson('https://www.youtube.com/watch?v=x')).rejects.toMatchObject({
          name: 'YtDlpError',
          reason: 'bot_check',
          statusCode: 502,
        });
      } finally {
        delete process.env.YT_DLP_NO_WARNINGS;
      }
    });

    it('should keep a video whose formats failed but whose subtitle tracks are listed', async () => {
      execFileMock.mockImplementation(
        (
          _file: string,
          _args: string[],
          _options: unknown,
          callback: (error: Error | null, result?: { stdout: string; stderr: string }) => void
        ) => {
          callback(null, {
            stdout: JSON.stringify({
              id: 'x',
              title: 'Real title',
              formats: [],
              automatic_captions: { en: [{ ext: 'vtt' }] },
            }),
            stderr:
              'WARNING: [youtube] x: nsig extraction failed\nWARNING: No video formats found!',
          });
        }
      );
      await expect(fetchYtDlpJson('https://www.youtube.com/watch?v=x')).resolves.toMatchObject({
        title: 'Real title',
      });
    });

    it('should keep the metadata of an age-restricted video that yt-dlp still described', async () => {
      execFileMock.mockImplementation(
        (
          _file: string,
          _args: string[],
          _options: unknown,
          callback: (error: Error | null, result?: { stdout: string; stderr: string }) => void
        ) => {
          callback(null, {
            stdout: JSON.stringify({ id: 'x', title: 'Real title', formats: [] }),
            stderr:
              'WARNING: [youtube] x: Sign in to confirm your age\nWARNING: No video formats found!',
          });
        }
      );
      await expect(fetchYtDlpJson('https://www.youtube.com/watch?v=x')).resolves.toMatchObject({
        title: 'Real title',
      });
    });

    it('should reject downloadSubtitles with a classified error on rate limiting', async () => {
      mockExecFileFailure('ERROR: HTTP Error 429: Too Many Requests');
      await expect(
        downloadSubtitles('https://www.youtube.com/watch?v=abc', 'auto', 'en')
      ).rejects.toMatchObject({ name: 'YtDlpError', reason: 'rate_limited' });
    });

    it('should return null, not an empty text, for a run that failed without a class', async () => {
      mockExecFileFailure('ERROR: Unable to download video subtitles: HTTP Error 500');
      await expect(
        downloadSubtitles('https://www.youtube.com/watch?v=abc', 'auto', 'en')
      ).resolves.toBeNull();
    });

    it('should never put the command line or stderr in the error message', async () => {
      mockExecFileFailure(botCheck);
      await expect(
        downloadSubtitles('https://www.youtube.com/watch?v=abc', 'auto', 'en')
      ).rejects.toThrow(/^(?!.*(Command failed|cookies|ERROR:)).*$/s);
    });
  });

  describe('child-process concurrency limiter', () => {
    const url = 'https://www.youtube.com/watch?v=limit123';
    let releases: Array<() => void>;

    /** Lets every pending promise advance to its next await. */
    const tick = () => new Promise((resolve) => setImmediate(resolve));

    const queueLength = async () =>
      Number(/^yt_dlp_queue_length\{[^}]*\} (\d+)$/m.exec(await renderPrometheus())?.[1]);

    /**
     * A call does real I/O before it queues, so poll. The loop stops when the call settles,
     * so that a call that never queues fails its test and does not leak into the next one.
     */
    const waitUntilQueued = async (call: Promise<unknown>, length = 1) => {
      let settled = false;
      void call.finally(() => {
        settled = true;
      });
      while (!settled && (await queueLength()) !== length) await tick();
    };

    /** The clock moves only when a test moves it. Real I/O and `tick` keep working. */
    const useFakeClock = () =>
      jest.useFakeTimers({
        now: 1700000020000,
        doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask', 'hrtime', 'performance'],
      });

    const playlistUrl = 'https://www.youtube.com/playlist?list=PLxxx';

    beforeEach(() => {
      jest.clearAllMocks();
      releases = [];
      process.env.YT_DLP_MAX_CONCURRENCY = '2';
      process.env.YT_DLP_MAX_QUEUE = '1';
      execFileMock.mockImplementation(
        (
          _file: string,
          _args: string[],
          _options: unknown,
          callback: (error: Error | null, result: { stdout: string; stderr: string }) => void
        ) => {
          releases.push(() => callback(null, { stdout: '{"id":"limit123"}', stderr: '' }));
        }
      );
    });

    afterEach(async () => {
      // Hand every slot back, or the rest of the file would queue behind this test.
      while (releases.length > 0) {
        releases.shift()?.();
        await tick();
      }
      delete process.env.YT_DLP_MAX_CONCURRENCY;
      delete process.env.YT_DLP_MAX_QUEUE;
    });

    it('should not start a frame stage that got its slot after the deadline', async () => {
      // The frame's budget counts its wait for a slot; a stage dequeued too late would
      // otherwise run on the time it had before it queued.
      process.env.YT_DLP_MAX_CONCURRENCY = '1';
      process.env.YT_DLP_FRAME_TIMEOUT = '1000';
      let now = 1700000004000;
      const dateSpy = jest.spyOn(Date, 'now').mockImplementation(() => now);
      try {
        const busy = fetchYtDlpJson(url);
        await tick();
        const frame = captureVideoFrame(url, 10).catch((err: unknown) => err);
        await tick();
        now += 2000;
        releases.shift()?.();

        await expect(frame).resolves.toMatchObject({ name: 'YtDlpError', reason: 'timeout' });
        expect(execFileMock).toHaveBeenCalledTimes(1);
        await busy;
      } finally {
        dateSpy.mockRestore();
        delete process.env.YT_DLP_FRAME_TIMEOUT;
      }
    });

    it('should not start a playlist run that got its slot with under 10 s of its 90 s left', async () => {
      // The 90 s of a playlist call include its wait for a slot. A proxy in front of the
      // server must not give up on the call first (#89). A run with less than 10 s writes
      // nothing and still costs platform requests.
      process.env.YT_DLP_MAX_CONCURRENCY = '1';
      let now = 1700000012000;
      const dateSpy = jest.spyOn(Date, 'now').mockImplementation(() => now);
      try {
        const busy = fetchYtDlpJson(url);
        await tick();
        const playlist = downloadPlaylistSubtitles(playlistUrl, {
          lang: 'en',
        }).catch((err: unknown) => err);
        await waitUntilQueued(playlist);
        now += 80_001;
        releases.shift()?.();
        await tick();

        // This check comes first. Without the rule, the test then fails here and does not
        // hang on a run that never ends.
        expect(execFileMock).toHaveBeenCalledTimes(1);
        await expect(playlist).resolves.toMatchObject({
          name: 'YtDlpError',
          reason: 'timeout',
          statusCode: 502,
        });
        await busy;
      } finally {
        dateSpy.mockRestore();
      }
    });

    it('takes a queued playlist call out of the queue when 10 s of its 90 s are left', async () => {
      process.env.YT_DLP_MAX_CONCURRENCY = '1';
      useFakeClock();
      try {
        const busy = fetchYtDlpJson(url);
        await tick();
        const playlist = downloadPlaylistSubtitles(playlistUrl, { lang: 'en' }).catch(
          (err: unknown) => err
        );
        await waitUntilQueued(playlist);

        jest.advanceTimersByTime(79_999);
        expect(await queueLength()).toBe(1);
        jest.advanceTimersByTime(1);

        await expect(playlist).resolves.toMatchObject({
          name: 'YtDlpError',
          reason: 'timeout',
          statusCode: 502,
        });
        expect(await queueLength()).toBe(0);
        expect(execFileMock).toHaveBeenCalledTimes(1);

        // The call that left had no slot, so the busy run still gives back the only one.
        releases.shift()?.();
        await busy;
        const next = fetchYtDlpJson(url);
        await tick();
        expect(execFileMock).toHaveBeenCalledTimes(2);
        releases.shift()?.();
        await next;
      } finally {
        jest.useRealTimers();
      }
    });

    it('stops the queue timer of a playlist call that got its slot', async () => {
      process.env.YT_DLP_MAX_CONCURRENCY = '1';
      process.env.YT_DLP_MAX_QUEUE = '2';
      useFakeClock();
      try {
        const busy = fetchYtDlpJson(url);
        await tick();
        const playlist = downloadPlaylistSubtitles(playlistUrl, { lang: 'en' }).catch(
          (err: unknown) => err
        );
        await waitUntilQueued(playlist);
        const behind = fetchYtDlpJson(url);
        await waitUntilQueued(behind, 2);

        jest.advanceTimersByTime(40_000);
        releases.shift()?.();
        await busy;
        await tick();
        expect(execFileMock.mock.calls[1][2].timeout).toBe(50_000);

        // A timer that still fired would take the call behind it out of the queue.
        jest.advanceTimersByTime(40_000);
        expect(await queueLength()).toBe(1);

        releases.shift()?.();
        await tick();
        jest.advanceTimersByTime(200);
        await expect(playlist).resolves.toEqual([]);
        await tick();
        releases.shift()?.();
        await behind;
      } finally {
        jest.useRealTimers();
      }
    });

    it('keeps a frame call in the queue past its budget', async () => {
      // Only the playlist has a queue timer. The frame answers when a slot frees.
      process.env.YT_DLP_MAX_CONCURRENCY = '1';
      process.env.YT_DLP_FRAME_TIMEOUT = '1000';
      useFakeClock();
      try {
        const busy = fetchYtDlpJson(url);
        await tick();
        const frame = captureVideoFrame(url, 10).catch((err: unknown) => err);
        await waitUntilQueued(frame);

        jest.advanceTimersByTime(5_000);
        expect(await queueLength()).toBe(1);

        releases.shift()?.();
        await expect(frame).resolves.toMatchObject({ name: 'YtDlpError', reason: 'timeout' });
        await busy;
      } finally {
        jest.useRealTimers();
        delete process.env.YT_DLP_FRAME_TIMEOUT;
      }
    });

    it('does not let a queued verbose replay hold the answer past the queue limit', async () => {
      // The failed run gives its slot to the next call, so the replay has to queue.
      process.env.YT_DLP_MAX_CONCURRENCY = '1';
      process.env.YT_DLP_VERBOSE_ON_ERROR = '1';
      useFakeClock();
      const logger = { info: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn() };
      execFileMock.mockImplementationOnce(
        (
          _file: string,
          _args: string[],
          _options: unknown,
          callback: (error: Error | null) => void
        ) => {
          releases.push(() =>
            callback(
              Object.assign(new Error('Command failed: yt-dlp'), {
                code: 1,
                stderr: 'ERROR: Private video',
              })
            )
          );
        }
      );
      try {
        const playlist = downloadPlaylistSubtitles(
          playlistUrl,
          { lang: 'en' },
          logger as any
        ).catch((err: unknown) => err);
        let settled = false;
        void playlist.finally(() => {
          settled = true;
        });
        // Stop on settle, and fail here. Without a first run, `other` would take the free slot
        // and never queue, and the wait below would not end.
        while (!settled && execFileMock.mock.calls.length === 0) await tick();
        expect(execFileMock).toHaveBeenCalledTimes(1);
        const other = fetchYtDlpJson(url);
        await waitUntilQueued(other);

        releases.shift()?.();
        await tick();
        expect(execFileMock).toHaveBeenCalledTimes(2);
        // The call reads its temp directory after a 200 ms wait, then queues the replay.
        while (!settled && (await queueLength()) !== 1) {
          jest.advanceTimersByTime(200);
          await tick();
        }

        jest.advanceTimersByTime(80_000);

        await expect(playlist).resolves.toMatchObject({ name: 'YtDlpError', reason: 'private' });
        expect(await queueLength()).toBe(0);
        expect(execFileMock).toHaveBeenCalledTimes(2);
        expect(logger.error).not.toHaveBeenCalledWith(
          expect.anything(),
          'yt-dlp playlist verbose replay stderr'
        );
        releases.shift()?.();
        await other;
      } finally {
        jest.useRealTimers();
        delete process.env.YT_DLP_VERBOSE_ON_ERROR;
      }
    });

    it('should run up to the cap, queue the next, and refuse beyond the queue', async () => {
      const started: Array<Promise<unknown>> = [];
      for (let i = 0; i < 4; i += 1) {
        started.push(fetchYtDlpJson(url).catch((err: unknown) => err));
        await tick();
      }

      expect(execFileMock).toHaveBeenCalledTimes(2);
      await expect(started[3]).resolves.toMatchObject({
        name: 'ServerBusyError',
        statusCode: 503,
      });

      releases.shift()?.();
      await tick();
      expect(execFileMock).toHaveBeenCalledTimes(3);

      while (releases.length > 0) {
        releases.shift()?.();
        await tick();
      }
      await Promise.all(started.slice(0, 3));

      const metrics = await renderPrometheus();
      expect(metrics).toMatch(/^yt_dlp_processes_active\{[^}]*\} 0$/m);
      expect(metrics).toMatch(/^yt_dlp_queue_length\{[^}]*\} 0$/m);
    });

    it('should not limit anything when YT_DLP_MAX_CONCURRENCY is 0', async () => {
      process.env.YT_DLP_MAX_CONCURRENCY = '0';

      const started: Array<Promise<unknown>> = [];
      for (let i = 0; i < 5; i += 1) {
        started.push(fetchYtDlpJson(url));
        await tick();
      }

      expect(execFileMock).toHaveBeenCalledTimes(5);
      while (releases.length > 0) {
        releases.shift()?.();
        await tick();
      }
      await Promise.all(started);
    });
  });

  describe('downloadPlaylistSubtitles', () => {
    beforeEach(() => {
      jest.clearAllMocks();
      delete process.env.YT_DLP_PLAYLIST_IGNORE_ERRORS;
    });

    it('should pass --yes-playlist, --playlist-items, --max-downloads, --ignore-errors to yt-dlp', async () => {
      let capturedArgs: string[] = [];
      execFileMock.mockImplementation(
        (
          _file: string,
          args: string[],
          _opts: unknown,
          cb: (err: null, stdout: string, stderr: string) => void
        ) => {
          capturedArgs = args;
          setImmediate(() => cb(null, '', ''));
        }
      );
      const results = await downloadPlaylistSubtitles(
        'https://www.youtube.com/playlist?list=PLxxx',
        {
          playlistItems: '1:5',
          maxItems: 3,
          type: 'official',
          lang: 'en',
        }
      );
      expect(results).toEqual([]);
      expect(execFileMock).toHaveBeenCalled();
      expect(capturedArgs).toContain('--yes-playlist');
      expect(capturedArgs).toContain('--ignore-errors');
      expect(capturedArgs).toContain('--playlist-items');
      expect(capturedArgs[capturedArgs.indexOf('--playlist-items') + 1]).toBe('1:5');
      expect(capturedArgs).toContain('--max-downloads');
      expect(capturedArgs[capturedArgs.indexOf('--max-downloads') + 1]).toBe('3');
      expect(capturedArgs).toContain('--write-subs');
    });

    it('gives each run its own folder when runs start in one millisecond', async () => {
      const dateSpy = jest.spyOn(Date, 'now').mockReturnValue(1234567890);
      const templates: string[] = [];
      execFileMock.mockImplementation(
        (
          _file: string,
          args: string[],
          _opts: unknown,
          cb: (err: null, o: string, e: string) => void
        ) => {
          templates.push(args[args.indexOf('--output') + 1]);
          setImmediate(() => cb(null, '', ''));
        }
      );
      const url = 'https://www.youtube.com/playlist?list=PLxxx';

      await Promise.all([
        downloadPlaylistSubtitles(url, { lang: 'en' }),
        downloadPlaylistSubtitles(url, { lang: 'de' }),
      ]);

      expect(templates).toHaveLength(2);
      expect(templates[0]).not.toBe(templates[1]);
      dateSpy.mockRestore();
    });

    it('should omit --ignore-errors when YT_DLP_PLAYLIST_IGNORE_ERRORS=0', async () => {
      process.env.YT_DLP_PLAYLIST_IGNORE_ERRORS = '0';
      let capturedArgs: string[] = [];
      execFileMock.mockImplementation(
        (
          _file: string,
          args: string[],
          _opts: unknown,
          cb: (err: null, stdout: string, stderr: string) => void
        ) => {
          capturedArgs = args;
          setImmediate(() => cb(null, '', ''));
        }
      );
      await downloadPlaylistSubtitles('https://www.youtube.com/playlist?list=PLxxx', {
        lang: 'en',
      });
      expect(capturedArgs).not.toContain('--ignore-errors');
    });

    it('should reject with the classified failure when yt-dlp exits with error', async () => {
      execFileMock.mockImplementation(
        (
          _file: string,
          _args: string[],
          _opts: unknown,
          cb: (err: Error | null, stdout: string, stderr: string) => void
        ) => {
          const err = new Error('Command failed: yt-dlp') as Error & {
            code?: number;
            stderr?: string;
          };
          err.code = 1;
          err.stderr = 'private video';
          setImmediate(() => cb(err, '', ''));
        }
      );
      await expect(
        downloadPlaylistSubtitles('https://www.youtube.com/playlist?list=PLxxx', { lang: 'en' })
      ).rejects.toMatchObject({ name: 'YtDlpError', reason: 'private' });
    });

    it('reports a channel without the requested tab as unavailable', async () => {
      mockExecFileFailure('ERROR: [youtube:tab] UCx: This channel does not have a videos tab');
      await expect(
        downloadPlaylistSubtitles('https://www.youtube.com/@x/videos', { lang: 'en' })
      ).rejects.toMatchObject({ name: 'YtDlpError', reason: 'unavailable' });
    });

    it('reports a cancelled queue that produced nothing and hit a limit as that limit', async () => {
      mockExecFileFailure(
        'ERROR: Unable to download video subtitles: HTTP Error 429: Too Many Requests',
        101
      );

      await expect(
        downloadPlaylistSubtitles('https://www.youtube.com/playlist?list=PLxxx', {
          lang: 'en',
          maxItems: 2,
        })
      ).rejects.toMatchObject({ name: 'YtDlpError', reason: 'rate_limited' });
    });

    it('does not run while the platform is holding subtitle downloads back', async () => {
      noteSubtitlesRateLimited('https://www.youtube.com/watch?v=x');

      await expect(
        downloadPlaylistSubtitles('https://www.youtube.com/playlist?list=PLxxx', {
          lang: 'en',
          maxItems: 2,
        })
      ).rejects.toMatchObject({ name: 'YtDlpError', reason: 'rate_limited' });
      expect(execFileMock).not.toHaveBeenCalled();
    });

    it('treats exit 101 as the end of a bounded run, not as a failure', async () => {
      // `--max-downloads` reached: yt-dlp cancels the queue on purpose and says so on
      // stdout, which `--quiet` swallows — so the call used to fail with `unknown`.
      mockExecFileFailure('', 101);

      await expect(
        downloadPlaylistSubtitles('https://www.youtube.com/playlist?list=PLxxx', {
          lang: 'en',
          maxItems: 2,
        })
      ).resolves.toEqual([]);
    });

    /** The run writes these files and then fails with this error. */
    const failAfterWriting = (
      error: Error,
      files: Record<string, string> = { 'vid1.en.srt': srtTrack }
    ) =>
      execFileMock.mockImplementation(
        (
          _file: string,
          args: string[],
          _options: unknown,
          callback: (error: Error | null) => void
        ) => {
          const dir = dirname(args[args.indexOf('--output') + 1]);
          void Promise.all(
            Object.entries(files).map(([name, text]) => writeFile(join(dir, name), text))
          ).then(() => callback(error));
        }
      );

    it('returns what a bounded run wrote before yt-dlp cancelled the queue', async () => {
      // The handler used to run after `finally` had already removed the temp directory, so
      // every run that stopped at maxItems answered with nothing.
      failAfterWriting(cancelledAtMaxItems());

      const results = await downloadPlaylistSubtitles(
        'https://www.youtube.com/playlist?list=PLxxx',
        { lang: 'en', maxItems: 1 }
      );

      expect(results.map((r) => r.videoId)).toEqual(['vid1']);
    });

    it('gives the run 90 s from the start of the call, even with YT_DLP_TIMEOUT at 120 s', async () => {
      // A proxy in front of the server can close a silent response after 100 s (#89).
      process.env.YT_DLP_TIMEOUT = '120000';
      const dateSpy = jest.spyOn(Date, 'now').mockReturnValue(1700000010000);
      let timeout: number | undefined;
      execFileMock.mockImplementation(
        (
          _file: string,
          _args: string[],
          options: { timeout?: number },
          cb: (err: null, stdout: string, stderr: string) => void
        ) => {
          timeout = options.timeout;
          setImmediate(() => cb(null, '', ''));
        }
      );
      try {
        await downloadPlaylistSubtitles('https://www.youtube.com/playlist?list=PLxxx', {
          lang: 'en',
        });
        expect(timeout).toBe(90_000);
      } finally {
        dateSpy.mockRestore();
        delete process.env.YT_DLP_TIMEOUT;
      }
    });

    it('gives the verbose replay only what is left of the 90 s', async () => {
      process.env.YT_DLP_VERBOSE_ON_ERROR = '1';
      let now = 1700000011000;
      const dateSpy = jest.spyOn(Date, 'now').mockImplementation(() => now);
      const timeouts: Array<number | undefined> = [];
      execFileMock.mockImplementation(
        (
          _file: string,
          _args: string[],
          options: { timeout?: number },
          callback: (error: Error | null) => void
        ) => {
          timeouts.push(options.timeout);
          now += 30_000; // each run takes 30 s
          const error = Object.assign(new Error('Command failed: yt-dlp'), {
            code: 1,
            stderr: 'ERROR: Private video',
          });
          setImmediate(() => callback(error));
        }
      );
      try {
        await expect(
          downloadPlaylistSubtitles('https://www.youtube.com/playlist?list=PLxxx', { lang: 'en' })
        ).rejects.toMatchObject({ name: 'YtDlpError', reason: 'private' });
        expect(timeouts).toEqual([90_000, 60_000]);
      } finally {
        dateSpy.mockRestore();
        delete process.env.YT_DLP_VERBOSE_ON_ERROR;
      }
    });

    /** execFile reports a run that it killed at its timeout like this: a signal, no exit code. */
    const killedAtDeadline = (stderr?: string) =>
      Object.assign(new Error('Command failed: yt-dlp'), {
        code: null,
        killed: true,
        signal: 'SIGTERM',
        stderr,
      });

    /** The deadline kills the run before it writes a file. */
    const failAtDeadline = (stderr = '') => mockExecFileFailure(stderr, null, 'SIGTERM');

    it('returns what the run wrote before the deadline stopped it', async () => {
      failAfterWriting(killedAtDeadline());

      const results = await downloadPlaylistSubtitles(
        'https://www.youtube.com/playlist?list=PLxxx',
        { lang: 'en' }
      );

      expect(results.map((r) => r.videoId)).toEqual(['vid1']);
    });

    it('answers timeout when the deadline stopped the run before it wrote anything', async () => {
      failAtDeadline();

      await expect(
        downloadPlaylistSubtitles('https://www.youtube.com/playlist?list=PLxxx', { lang: 'en' })
      ).rejects.toMatchObject({ name: 'YtDlpError', reason: 'timeout', statusCode: 502 });
    });

    it('answers timeout, not the error on one item, when the deadline stopped a run that wrote nothing', async () => {
      // --ignore-errors keeps going after a private item and leaves its error in stderr. The
      // run wrote nothing because the 90 s ran out, not because of that item (#89).
      failAtDeadline('ERROR: [youtube] abc: Private video');

      await expect(
        downloadPlaylistSubtitles('https://www.youtube.com/playlist?list=PLxxx', { lang: 'en' })
      ).rejects.toMatchObject({ name: 'YtDlpError', reason: 'timeout', statusCode: 502 });
    });

    it('keeps a rate limit as the answer when the deadline stopped a run that wrote nothing', async () => {
      // yt-dlp retried a 429 until the deadline. The caller needs to hear about the limit
      // (ADR 002).
      failAtDeadline(
        'ERROR: Unable to download video subtitles: HTTP Error 429: Too Many Requests'
      );

      await expect(
        downloadPlaylistSubtitles('https://www.youtube.com/playlist?list=PLxxx', { lang: 'en' })
      ).rejects.toMatchObject({ name: 'YtDlpError', reason: 'rate_limited', statusCode: 502 });
    });

    it('keeps a bot check as the answer when the deadline stopped a run that wrote nothing', async () => {
      failAtDeadline("ERROR: [youtube] abc: Sign in to confirm you're not a bot");

      await expect(
        downloadPlaylistSubtitles('https://www.youtube.com/playlist?list=PLxxx', { lang: 'en' })
      ).rejects.toMatchObject({ name: 'YtDlpError', reason: 'bot_check', statusCode: 502 });
    });

    it('answers timeout, not an extractor warning, when the deadline stopped a run that wrote nothing', async () => {
      // yt-dlp can recover from this line, for example with another player client.
      failAtDeadline('WARNING: [youtube] abc: nsig extraction failed');

      await expect(
        downloadPlaylistSubtitles('https://www.youtube.com/playlist?list=PLxxx', { lang: 'en' })
      ).rejects.toMatchObject({ name: 'YtDlpError', reason: 'timeout', statusCode: 502 });
    });

    it.each(['lrc', 'vtt'] as const)(
      'returns one %s track when a kill left the source and the converted file',
      async (format) => {
        // The other file holds the same track. Each format comes first once, so that the
        // order of the directory listing cannot make this test pass.
        failAfterWriting(killedAtDeadline(), {
          'vid1.en.vtt': 'vtt text',
          'vid1.en.lrc': 'lrc text',
        });

        const results = await downloadPlaylistSubtitles(
          'https://www.youtube.com/playlist?list=PLxxx',
          { lang: 'en', format }
        );

        expect(results).toEqual([{ videoId: 'vid1', content: `${format} text` }]);
      }
    );

    it('keeps the source track when the converted file is still empty', async () => {
      failAfterWriting(killedAtDeadline(), {
        'vid1.en.vtt': 'vtt text',
        'vid1.en.lrc': '',
      });

      const results = await downloadPlaylistSubtitles(
        'https://www.youtube.com/playlist?list=PLxxx',
        { lang: 'en', format: 'lrc' }
      );

      expect(results).toEqual([{ videoId: 'vid1', content: 'vtt text' }]);
    });

    describe('caption hold after a partial result', () => {
      const playlistUrl = 'https://www.youtube.com/playlist?list=PLxxx';
      const refused = 'ERROR: Unable to download video subtitles: HTTP Error 429';

      const strikes = async () =>
        Number(
          /^subtitle_rate_limit_strikes\{[^}]*platform="youtube"[^}]*\} (\d+)$/m.exec(
            await renderPrometheus()
          )?.[1]
        );

      /** A 429 sets strike 1, and the wait of that hold has ended. */
      const refuseOnceAndWaitOutTheHold = async (advance: () => void) => {
        mockExecFileFailure(refused);
        await expect(downloadPlaylistSubtitles(playlistUrl, { lang: 'en' })).rejects.toMatchObject({
          reason: 'rate_limited',
        });
        expect(await strikes()).toBe(1);
        advance();
      };

      it.each([
        ['the deadline stopped the run', () => killedAtDeadline()],
        ['yt-dlp cancelled the queue', cancelledAtMaxItems],
      ])('resets the strikes when tracks came back and %s', async (_case, error) => {
        // ADR 002: a delivered track clears the hold. Without the reset, the next 429 reads
        // as strike 2, which is the ban alert.
        let now = 1700000030000;
        const dateSpy = jest.spyOn(Date, 'now').mockImplementation(() => now);
        try {
          await refuseOnceAndWaitOutTheHold(() => {
            now += 3_600_000;
          });

          failAfterWriting(error());
          const results = await downloadPlaylistSubtitles(playlistUrl, { lang: 'en' });
          expect(results.map((r) => r.videoId)).toEqual(['vid1']);
          expect(await strikes()).toBe(0);

          mockExecFileFailure(refused);
          await expect(
            downloadPlaylistSubtitles(playlistUrl, { lang: 'en' })
          ).rejects.toMatchObject({ reason: 'rate_limited' });
          expect(await strikes()).toBe(1);
        } finally {
          dateSpy.mockRestore();
        }
      });

      it('keeps the strikes when a failed run returned no track', async () => {
        let now = 1700000032000;
        const dateSpy = jest.spyOn(Date, 'now').mockImplementation(() => now);
        try {
          await refuseOnceAndWaitOutTheHold(() => {
            now += 3_600_000;
          });

          mockExecFileFailure('ERROR: [youtube] abc: Private video');
          await expect(
            downloadPlaylistSubtitles(playlistUrl, { lang: 'en' })
          ).rejects.toMatchObject({ reason: 'private' });
          expect(await strikes()).toBe(1);
        } finally {
          dateSpy.mockRestore();
        }
      });

      it('keeps the hold when the run that returned tracks also got a 429', async () => {
        let now = 1700000031000;
        const dateSpy = jest.spyOn(Date, 'now').mockImplementation(() => now);
        try {
          await refuseOnceAndWaitOutTheHold(() => {
            now += 3_600_000;
          });

          failAfterWriting(killedAtDeadline(refused));
          const results = await downloadPlaylistSubtitles(playlistUrl, { lang: 'en' });
          expect(results.map((r) => r.videoId)).toEqual(['vid1']);
          expect(await strikes()).toBe(2);

          execFileMock.mockClear();
          await expect(
            downloadPlaylistSubtitles(playlistUrl, { lang: 'en' })
          ).rejects.toMatchObject({ reason: 'rate_limited' });
          expect(execFileMock).not.toHaveBeenCalled();
        } finally {
          dateSpy.mockRestore();
        }
      });
    });

    it('starts no verbose replay while the caption hold is active', async () => {
      // The run just got a 429. A second run would send one caption request per item into
      // the limit (ADR 002).
      process.env.YT_DLP_VERBOSE_ON_ERROR = '1';
      execFileMock.mockClear();
      mockExecFileFailure('ERROR: Unable to download video subtitles: HTTP Error 429');
      const logger = { info: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn() };
      try {
        await expect(
          downloadPlaylistSubtitles(
            'https://www.youtube.com/playlist?list=PLxxx',
            { lang: 'en' },
            logger as any
          )
        ).rejects.toMatchObject({ name: 'YtDlpError', reason: 'rate_limited' });
        expect(execFileMock).toHaveBeenCalledTimes(1);
        expect(logger.error).not.toHaveBeenCalledWith(
          expect.anything(),
          'yt-dlp playlist verbose replay stderr'
        );
      } finally {
        delete process.env.YT_DLP_VERBOSE_ON_ERROR;
      }
    });

    it('starts no verbose replay when the deadline stopped the run', async () => {
      // No time is left. Without a guard, the replay waits for a slot and then logs its own
      // refusal as if it were the stderr of a run.
      process.env.YT_DLP_VERBOSE_ON_ERROR = '1';
      let now = 1700000013000;
      const dateSpy = jest.spyOn(Date, 'now').mockImplementation(() => now);
      execFileMock.mockImplementation(
        (
          _file: string,
          _args: string[],
          _options: unknown,
          callback: (error: Error | null) => void
        ) => {
          now += 90_000;
          setImmediate(() => callback(killedAtDeadline()));
        }
      );
      const logger = { info: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn() };
      execFileMock.mockClear();
      try {
        await expect(
          downloadPlaylistSubtitles(
            'https://www.youtube.com/playlist?list=PLxxx',
            { lang: 'en' },
            logger as any
          )
        ).rejects.toMatchObject({ name: 'YtDlpError', reason: 'timeout', statusCode: 502 });
        expect(execFileMock).toHaveBeenCalledTimes(1);
        expect(logger.error).not.toHaveBeenCalledWith(
          expect.anything(),
          'yt-dlp playlist verbose replay stderr'
        );
      } finally {
        dateSpy.mockRestore();
        delete process.env.YT_DLP_VERBOSE_ON_ERROR;
      }
    });

    describe('caption request counter (#105)', () => {
      const playlistUrl = 'https://www.youtube.com/playlist?list=PLxxx';
      const refused = 'ERROR: Unable to download video subtitles: HTTP Error 429';

      /** The value of one series, or undefined when the series does not exist. */
      const requests = async (path: string, outcome: string, platform = 'youtube') => {
        const series = `subtitle_requests_total{platform="${platform}",path="${path}",outcome="${outcome}"`;
        const line = (await renderPrometheus()).split('\n').find((l) => l.startsWith(series));
        return line === undefined ? undefined : Number(line.split(' ').pop());
      };

      const snapshot = async () => ({
        ok: await requests('playlist', 'ok'),
        rateLimited: await requests('playlist', 'rate_limited'),
        error: await requests('playlist', 'error'),
        singleOk: await requests('yt_dlp', 'ok'),
        singleRateLimited: await requests('yt_dlp', 'rate_limited'),
        singleError: await requests('yt_dlp', 'error'),
      });

      /** The difference of each series against `before`. */
      const spent = async (before: Awaited<ReturnType<typeof snapshot>>) => {
        const after = await snapshot();
        const diff = (k: keyof typeof before) => (after[k] ?? 0) - (before[k] ?? 0);
        return {
          ok: diff('ok'),
          rateLimited: diff('rateLimited'),
          error: diff('error'),
          single: diff('singleOk') + diff('singleRateLimited') + diff('singleError'),
        };
      };

      /** yt-dlp exits non-zero with this code and stderr. */
      const exitWith = (code: number, stderr: string) =>
        Object.assign(new Error('Command failed: yt-dlp'), { code, stderr });

      it('gives the playlist path every outcome at zero before its first run', async () => {
        // No other case in this file uses Bilibili, so the series cannot exist yet. A series
        // that is born at 1 gives increase() no step, and the alert on it stays silent.
        const bilibili = 'https://www.bilibili.com/list/1';
        const outcomes = ['ok', 'rate_limited', 'error'];
        for (const o of outcomes) expect(await requests('playlist', o, 'bilibili')).toBeUndefined();

        mockExecFileFailure(refused);
        await expect(downloadPlaylistSubtitles(bilibili, { lang: 'en' })).rejects.toMatchObject({
          reason: 'rate_limited',
        });

        expect(await requests('playlist', 'ok', 'bilibili')).toBe(0);
        expect(await requests('playlist', 'rate_limited', 'bilibili')).toBe(1);
        expect(await requests('playlist', 'error', 'bilibili')).toBe(0);
      });

      it('counts each track that a run delivers as one answered request', async () => {
        const before = await snapshot();
        execFileMock.mockImplementation(
          (
            _file: string,
            args: string[],
            _options: unknown,
            callback: (error: Error | null, result?: { stdout: string; stderr: string }) => void
          ) => {
            const dir = dirname(args[args.indexOf('--output') + 1]);
            void Promise.all([
              writeFile(join(dir, 'vid1.en.srt'), srtTrack),
              writeFile(join(dir, 'vid2.en.srt'), srtTrack),
            ]).then(() => callback(null, { stdout: '', stderr: '' }));
          }
        );

        const results = await downloadPlaylistSubtitles(playlistUrl, { lang: 'en' });

        expect(results).toHaveLength(2);
        expect(await spent(before)).toEqual({ ok: 2, rateLimited: 0, error: 0, single: 0 });
      });

      it('counts a 429 as one refused request, and a run that the hold stops as none', async () => {
        const before = await snapshot();
        mockExecFileFailure(refused);

        await expect(downloadPlaylistSubtitles(playlistUrl, { lang: 'en' })).rejects.toMatchObject({
          reason: 'rate_limited',
        });
        expect(await spent(before)).toEqual({ ok: 0, rateLimited: 1, error: 0, single: 0 });

        // The hold refuses the next run before yt-dlp starts, so no request leaves the server.
        execFileMock.mockClear();
        await expect(downloadPlaylistSubtitles(playlistUrl, { lang: 'en' })).rejects.toMatchObject({
          reason: 'rate_limited',
        });
        expect(execFileMock).not.toHaveBeenCalled();
        expect(await spent(before)).toEqual({ ok: 0, rateLimited: 1, error: 0, single: 0 });
      });

      it.each([
        [
          'yt-dlp cancelled the queue at maxItems',
          () => failAfterWriting(cancelledAtMaxItems()),
          { ok: 1, rateLimited: 0, error: 0, single: 0 },
        ],
        [
          'the run got a 429 and the deadline stopped it',
          () => failAfterWriting(killedAtDeadline(refused)),
          { ok: 1, rateLimited: 1, error: 0, single: 0 },
        ],
        [
          // The private video sent no caption request, and every other request was answered.
          'one video of the run is private',
          () => failAfterWriting(exitWith(1, 'ERROR: [youtube] abc: Private video')),
          { ok: 1, rateLimited: 0, error: 0, single: 0 },
        ],
        [
          'the run met a bot check and then stopped at maxItems',
          () =>
            failAfterWriting(
              exitWith(101, "ERROR: [youtube] abc: Sign in to confirm you're not a bot")
            ),
          { ok: 1, rateLimited: 0, error: 1, single: 0 },
        ],
        [
          'the deadline stopped the run',
          () => failAfterWriting(killedAtDeadline()),
          { ok: 1, rateLimited: 0, error: 1, single: 0 },
        ],
      ])('counts the tracks and the failure when %s', async (_case, mock, expected) => {
        const before = await snapshot();
        mock();

        const results = await downloadPlaylistSubtitles(playlistUrl, { lang: 'en' });

        expect(results.map((r) => r.videoId)).toEqual(['vid1']);
        expect(await spent(before)).toEqual(expected);
      });

      it('counts a failed run that delivered nothing as one error', async () => {
        const before = await snapshot();
        mockExecFileFailure('ERROR: [youtube] abc: Private video');

        await expect(downloadPlaylistSubtitles(playlistUrl, { lang: 'en' })).rejects.toMatchObject({
          reason: 'private',
        });
        expect(await spent(before)).toEqual({ ok: 0, rateLimited: 0, error: 1, single: 0 });
      });

      it('counts no failure when yt-dlp stopped at maxItems before any track', async () => {
        // For example, the first videos have no track in this language.
        const before = await snapshot();
        failAfterWriting(cancelledAtMaxItems(), {});

        await expect(
          downloadPlaylistSubtitles(playlistUrl, { lang: 'en', maxItems: 1 })
        ).resolves.toEqual([]);
        expect(await spent(before)).toEqual({ ok: 0, rateLimited: 0, error: 0, single: 0 });
      });

      it('counts no failure when the read fails after yt-dlp exited 0', async () => {
        const before = await snapshot();
        execFileMock.mockImplementation(
          (
            _file: string,
            args: string[],
            _options: unknown,
            callback: (error: Error | null, result?: { stdout: string; stderr: string }) => void
          ) => {
            // The folder is gone, so the read of the results throws.
            const dir = dirname(args[args.indexOf('--output') + 1]);
            void rm(dir, { recursive: true, force: true }).then(() =>
              callback(null, { stdout: '', stderr: '' })
            );
          }
        );

        await expect(downloadPlaylistSubtitles(playlistUrl, { lang: 'en' })).rejects.toMatchObject({
          name: 'YtDlpError',
        });
        expect(execFileMock).toHaveBeenCalledTimes(1);
        expect(await spent(before)).toEqual({ ok: 0, rateLimited: 0, error: 0, single: 0 });
      });

      it('counts the verbose replay as one more run', async () => {
        process.env.YT_DLP_VERBOSE_ON_ERROR = '1';
        const before = await snapshot();
        let runs = 0;
        execFileMock.mockImplementation(
          (
            _file: string,
            args: string[],
            _options: unknown,
            callback: (error: Error | null, result?: { stdout: string; stderr: string }) => void
          ) => {
            runs += 1;
            if (runs === 1) {
              setImmediate(() => callback(exitWith(1, 'ERROR: [youtube] abc: Private video')));
              return;
            }
            // The replay asks for every item again, and this time a track comes back.
            const dir = dirname(args[args.indexOf('--output') + 1]);
            void writeFile(join(dir, 'vid1.en.srt'), srtTrack).then(() =>
              callback(null, { stdout: '', stderr: '' })
            );
          }
        );
        try {
          await expect(
            downloadPlaylistSubtitles(playlistUrl, { lang: 'en' })
          ).rejects.toMatchObject({ reason: 'private' });
          expect(runs).toBe(2);
          expect(await spent(before)).toEqual({ ok: 1, rateLimited: 0, error: 1, single: 0 });
        } finally {
          delete process.env.YT_DLP_VERBOSE_ON_ERROR;
        }
      });
    });
  });

  describe('captureVideoFrame', () => {
    const url = 'https://www.youtube.com/watch?v=frame123';
    type ExecCallback = (error: Error | null, result?: { stdout: string; stderr: string }) => void;
    type Run = (args: string[], callback: ExecCallback) => void;

    const isLookup = ([file, args]: unknown[]) =>
      file === 'yt-dlp' && !(args as string[]).includes('--download-sections');
    const lookups = () => execFileMock.mock.calls.filter(isLookup).length;
    const sections = () =>
      execFileMock.mock.calls.filter(([, args]) =>
        (args as string[]).includes('--download-sections')
      ).length;
    const makeLogger = () => ({
      info: jest.fn(),
      error: jest.fn(),
      warn: jest.fn(),
      debug: jest.fn(),
    });
    const noImageLines = (warn: jest.Mock) =>
      (warn.mock.calls as Array<[Record<string, unknown>, string]>).filter(
        ([, msg]) => msg === 'Frame capture produced no image'
      );

    // yt-dlp prints the format line with the spacing of Python json.dumps.
    const formatLine =
      '{"format_id": "18", "protocol": "https", "ext": "mp4", "vcodec": "avc1.42001E"}';
    // A real stream URL holds a signature and the IP address of the server.
    const signedUrl = 'https://cdn.example/stream.mp4?ip=203.0.113.9&sig=abc';
    const exitOk: Run = (_args, callback) => callback(null, { stdout: '', stderr: '' });
    const writeFrame: Run = (args, callback) =>
      void writeFile(args[args.length - 1], 'jpeg').then(() => exitOk(args, callback));
    const writeClip: Run = (args, callback) =>
      void writeFile(
        args[args.indexOf('--output') + 1].replace('%(ext)s', 'mp4'),
        'fake clip'
      ).then(() => exitOk(args, callback));

    const noStream: Run = (_args, callback) =>
      callback(
        Object.assign(new Error('Command failed: ffmpeg'), {
          code: 1,
          stderr: 'Output file #0 does not contain any stream',
        })
      );

    /**
     * Sends each run of a frame call to its stage. By default, each stage does what #90 saw in
     * production. The lookup prints the format and a signed URL. The direct read exits 0 and
     * writes no frame. The section download writes a clip of 9 bytes. The clip read finds no stream.
     */
    function mockFrameRuns({
      lookup = `vid123\n212\n${formatLine}\n${signedUrl}\n`,
      directRead = exitOk,
      section = writeClip,
      clipRead = noStream,
    }: { lookup?: string | Run; directRead?: Run; section?: Run; clipRead?: Run } = {}) {
      execFileMock.mockImplementation(
        (file: string, args: string[], _options: unknown, callback: ExecCallback) => {
          if (file === 'yt-dlp' && args.includes('--download-sections')) section(args, callback);
          else if (file === 'yt-dlp' && typeof lookup !== 'string') lookup(args, callback);
          else if (file === 'yt-dlp') callback(null, { stdout: lookup as string, stderr: '' });
          else if (args[args.indexOf('-i') + 1].startsWith('https://')) directRead(args, callback);
          else clipRead(args, callback);
        }
      );
    }

    beforeEach(() => {
      jest.clearAllMocks();
      delete process.env.COOKIES_FILE_PATH;
      delete process.env.YT_DLP_PROXY;
      delete process.env.YT_DLP_TIMEOUT;
      delete process.env.YT_DLP_FRAME_TIMEOUT;
    });

    it('should capture frame via direct stream URL with -ss seek', async () => {
      const frameBytes = Buffer.from('fake-jpeg-bytes');
      const ffmpegCalls: string[][] = [];

      execFileMock.mockImplementation(
        (file: string, args: string[], _options: unknown, callback: ExecCallback) => {
          if (file === 'yt-dlp') {
            callback(null, {
              stdout: 'vid123\n212.5\nhttps://cdn.example/stream.mp4\n',
              stderr: '',
            });
            return;
          }
          ffmpegCalls.push(args);
          void writeFile(args[args.length - 1], frameBytes).then(() =>
            callback(null, { stdout: '', stderr: '' })
          );
        }
      );

      const outcome = await captureVideoFrame(url, 83.5, {
        format: 'jpeg',
        width: 1280,
        quality: 4,
      });

      expect(outcome.ok).toBe(true);
      if (outcome.ok) {
        expect(outcome.videoId).toBe('vid123');
        expect(outcome.mimeType).toBe('image/jpeg');
        expect(outcome.data.equals(frameBytes)).toBe(true);
      }
      expect(ffmpegCalls).toHaveLength(1);
      const args = ffmpegCalls[0];
      expect(args[args.indexOf('-ss') + 1]).toBe('83.5');
      expect(args[args.indexOf('-i') + 1]).toBe('https://cdn.example/stream.mp4');
      expect(args[args.indexOf('-q:v') + 1]).toBe('4');
      expect(args).toContain('scale=min(iw\\,1280):-2');
      const outputPath = args[args.length - 1];
      expect(outputPath.startsWith(join(tmpdir(), 'frame_'))).toBe(true);
      expect(outputPath).toMatch(/\.jpg$/);
      // output file is consumed and removed
      await expect(access(outputPath, constants.F_OK)).rejects.toThrow();
    });

    it('should return timestamp_beyond_duration without running ffmpeg', async () => {
      execFileMock.mockImplementation(
        (_file: string, _args: string[], _options: unknown, callback: ExecCallback) => {
          callback(null, {
            stdout: 'vid123\n100\nhttps://cdn.example/stream.mp4\n',
            stderr: '',
          });
        }
      );

      const outcome = await captureVideoFrame(url, 500);

      expect(outcome).toMatchObject({
        ok: false,
        reason: 'timestamp_beyond_duration',
        videoId: 'vid123',
        durationSeconds: 100,
      });
      expect(execFileMock).toHaveBeenCalledTimes(1);
    });

    it('should fall back to section download when direct capture fails', async () => {
      const frameBytes = Buffer.from('fake-png-bytes');
      let ffmpegCallCount = 0;
      let sectionArgs: string[] = [];
      let clipPath = '';
      let outputPath = '';

      execFileMock.mockImplementation(
        (file: string, args: string[], _options: unknown, callback: ExecCallback) => {
          if (file === 'yt-dlp') {
            if (args.includes('--download-sections')) {
              sectionArgs = args;
              clipPath = args[args.indexOf('--output') + 1].replace('%(ext)s', 'mp4');
              void writeFile(clipPath, 'fake clip').then(() =>
                callback(null, { stdout: '', stderr: '' })
              );
              return;
            }
            callback(null, {
              stdout: 'vid123\n212\nhttps://cdn.example/stream.mp4\n',
              stderr: '',
            });
            return;
          }
          ffmpegCallCount += 1;
          if (ffmpegCallCount === 1) {
            callback(new Error('ffmpeg: connection refused'));
            return;
          }
          outputPath = args[args.length - 1];
          void writeFile(outputPath, frameBytes).then(() =>
            callback(null, { stdout: '', stderr: '' })
          );
        }
      );

      const outcome = await captureVideoFrame(url, 10, { format: 'png' });

      expect(outcome.ok).toBe(true);
      if (outcome.ok) {
        expect(outcome.mimeType).toBe('image/png');
        expect(outcome.data.equals(frameBytes)).toBe(true);
      }
      expect(sectionArgs).toContain('--force-keyframes-at-cuts');
      // yt-dlp's own ffmpeg outlives a yt-dlp killed by the timeout.
      expect(sectionArgs[sectionArgs.indexOf('--downloader-args') + 1]).toBe(
        'ffmpeg_i:-rw_timeout 15000000'
      );
      expect(sectionArgs[sectionArgs.indexOf('--download-sections') + 1]).toBe('*10-12');
      expect(outputPath.startsWith(join(tmpdir(), 'frame_'))).toBe(true);
      expect(outputPath).toMatch(/\.png$/);
      expect(clipPath.startsWith(join(tmpdir(), 'frame_clip_'))).toBe(true);
      // clip is cleaned up
      await expect(access(clipPath, constants.F_OK)).rejects.toThrow();
    });

    it('should spend one budget across every stage and kill ffmpeg outright', async () => {
      // Each process used to get the whole timeout, and ffmpeg blocked in a network read
      // ignored the SIGTERM that ended it: failed frames took up to 1327 s on prod.
      process.env.YT_DLP_FRAME_TIMEOUT = '1000';
      let now = 1700000003000;
      const dateSpy = jest.spyOn(Date, 'now').mockImplementation(() => now);
      const calls: Array<{ file: string; args: string[]; options: Record<string, unknown> }> = [];

      execFileMock.mockImplementation(
        (
          file: string,
          args: string[],
          options: Record<string, unknown>,
          callback: ExecCallback
        ) => {
          calls.push({ file, args, options });
          if (file === 'yt-dlp') {
            now += 300;
            callback(null, { stdout: 'vid123\n212\nhttps://cdn.example/stream.mp4\n', stderr: '' });
            return;
          }
          now += 700; // killed at the deadline
          callback(Object.assign(new Error('ffmpeg killed'), { code: null, signal: 'SIGKILL' }));
        }
      );

      await expect(captureVideoFrame(url, 10)).rejects.toMatchObject({
        name: 'YtDlpError',
        reason: 'timeout',
      });

      // The section download is never started: the budget is gone.
      expect(calls.map((c) => c.file)).toEqual(['yt-dlp', 'ffmpeg']);
      expect(calls[0].options.timeout).toBe(1000);
      const ffmpeg = calls[1];
      expect(ffmpeg.options.timeout).toBe(700);
      expect(ffmpeg.options.killSignal).toBe('SIGKILL');
      expect(ffmpeg.args.slice(0, ffmpeg.args.indexOf('-i'))).toContain('-rw_timeout');
      dateSpy.mockRestore();
    });

    it('should answer timeout, and log no no-image line, when the clip read used up the budget', async () => {
      process.env.YT_DLP_FRAME_TIMEOUT = '1000';
      const logger = makeLogger();
      let now = 1700000005000;
      const dateSpy = jest.spyOn(Date, 'now').mockImplementation(() => now);
      let ffmpegCalls = 0;
      execFileMock.mockImplementation(
        (file: string, args: string[], _options: unknown, callback: ExecCallback) => {
          if (file === 'yt-dlp' && args.includes('--download-sections')) {
            const clipPath = args[args.indexOf('--output') + 1].replace('%(ext)s', 'mp4');
            void writeFile(clipPath, 'fake clip').then(() =>
              callback(null, { stdout: '', stderr: '' })
            );
            return;
          }
          if (file === 'yt-dlp') {
            callback(null, { stdout: 'vid123\n212\nhttps://cdn.example/stream.mp4\n', stderr: '' });
            return;
          }
          ffmpegCalls += 1;
          if (ffmpegCalls === 2) now += 1000; // the clip read is killed at the deadline
          callback(Object.assign(new Error('ffmpeg failed'), { code: null, signal: 'SIGKILL' }));
        }
      );

      try {
        await expect(captureVideoFrame(url, 10, {}, logger as any)).rejects.toMatchObject({
          name: 'YtDlpError',
          reason: 'timeout',
        });
        expect(ffmpegCalls).toBe(2);
        // The no-image line pairs with the 404 answer, so a timeout must not log it.
        expect(noImageLines(logger.warn)).toHaveLength(0);
      } finally {
        dateSpy.mockRestore();
      }
    });

    it('should set no timeout at all when the frame budget is 0', async () => {
      process.env.YT_DLP_FRAME_TIMEOUT = '0';
      const timeouts: unknown[] = [];
      execFileMock.mockImplementation(
        (file: string, args: string[], options: { timeout?: number }, callback: ExecCallback) => {
          timeouts.push(options.timeout);
          if (file === 'yt-dlp') {
            callback(null, { stdout: 'vid123\n212\nhttps://cdn.example/stream.mp4\n', stderr: '' });
            return;
          }
          void writeFile(args[args.length - 1], Buffer.from('jpeg')).then(() =>
            callback(null, { stdout: '', stderr: '' })
          );
        }
      );

      await expect(captureVideoFrame(url, 10)).resolves.toMatchObject({ ok: true });
      expect(timeouts).toEqual([undefined, undefined]);
    });

    it('should return capture_failed when all attempts fail', async () => {
      execFileMock.mockImplementation(
        (file: string, args: string[], _options: unknown, callback: ExecCallback) => {
          if (file === 'yt-dlp' && !args.includes('--download-sections')) {
            callback(null, {
              stdout: 'vid123\nNA\nhttps://cdn.example/stream.mp4\n',
              stderr: '',
            });
            return;
          }
          callback(Object.assign(new Error('boom'), { code: 1 }));
        }
      );

      const outcome = await captureVideoFrame(url, 10);

      expect(outcome.ok).toBe(false);
      if (!outcome.ok && outcome.reason === 'capture_failed') {
        expect(outcome.videoId).toBe('vid123');
        expect(outcome.details.message).toContain('boom');
      } else {
        throw new Error(`Expected capture_failed outcome, got ${JSON.stringify(outcome)}`);
      }
    });

    it('asks for H.264 first and for a stream that is not HLS next, in both yt-dlp runs (#116)', async () => {
      // yt-dlp ranks VP9 and AV1 above H.264. The ffmpeg of the image finds no video stream
      // in the HLS VP9 formats of YouTube. The choices were checked with yt-dlp 2026.03.13 on
      // local info files (2026-11-12): 230 over 605, and https webm VP9 over 605 without H.264.
      mockFrameRuns();

      await captureVideoFrame(url, 10, { width: 640 });

      const selector = [
        "bv*[width<=?640][vcodec~='^(avc|h264)']",
        'bv*[width<=?640][protocol!*=m3u8][ext=mp4]',
        'bv*[width<=?640][protocol!*=m3u8]',
        'bv*[width<=?640]',
        'bv*',
        'b',
      ].join('/');
      const selectors = execFileMock.mock.calls
        .filter(([file]) => file === 'yt-dlp')
        .map(([, args]) => (args as string[])[(args as string[]).indexOf('-f') + 1]);
      expect(selectors).toEqual([selector, selector]);
    });

    describe('stream lookup reuse', () => {
      const lookupOut = { stdout: 'vid123\n212\nhttps://cdn.example/stream.mp4\n', stderr: '' };
      const tick = () => new Promise((resolve) => setImmediate(resolve));

      async function streamCount(metric: string): Promise<number> {
        const line = (await renderPrometheus())
          .split('\n')
          .find((l) => l.startsWith(`${metric}{kind="stream"`));
        return line ? Number(line.split(' ').pop()) : 0;
      }

      /**
       * Every run gives a frame by default. A read of a stream URL answers through `directRead`,
       * and a lookup answers through `lookup`.
       */
      function mockRuns(
        directRead: (answer: (fail: boolean) => void) => void = (answer) => answer(false),
        lookup: (answer: () => void) => void = (answer) => answer()
      ) {
        mockFrameRuns({
          lookup: (_args, callback) => lookup(() => callback(null, lookupOut)),
          directRead: (args, callback) =>
            directRead((fail) =>
              fail
                ? callback(Object.assign(new Error('Server returned 403 Forbidden'), { code: 1 }))
                : writeFrame(args, callback)
            ),
          clipRead: writeFrame,
        });
      }

      it('runs one lookup for frames of one video and width, and counts a miss, then hits', async () => {
        mockRuns();
        const misses = await streamCount('cache_misses_total');
        const hits = await streamCount('cache_hits_total');

        await expect(captureVideoFrame(url, 10)).resolves.toMatchObject({ ok: true });
        await expect(captureVideoFrame(url, 20)).resolves.toMatchObject({ ok: true });
        // A timestamp past the end gets the same answer from the reused lookup.
        await expect(captureVideoFrame(url, 500)).resolves.toMatchObject({
          ok: false,
          reason: 'timestamp_beyond_duration',
          durationSeconds: 212,
        });

        expect(lookups()).toBe(1);
        expect(await streamCount('cache_misses_total')).toBe(misses + 1);
        expect(await streamCount('cache_hits_total')).toBe(hits + 2);
      });

      it('lets frames that run at the same time wait for one lookup', async () => {
        const held: Array<() => void> = [];
        mockRuns(undefined, (answer) => held.push(answer));

        const frames = Promise.allSettled([10, 20, 30].map((t) => captureVideoFrame(url, t)));
        try {
          await tick();
          expect(lookups()).toBe(1);
        } finally {
          // Answer every held lookup also when the test fails, so that no process slot stays taken.
          for (const answer of held.splice(0)) answer();
          await frames;
        }
        for (const outcome of await frames) {
          expect(outcome).toMatchObject({ status: 'fulfilled', value: { ok: true } });
        }
      });

      it('runs a new lookup 5 minutes after the last one started', async () => {
        let now = 1_700_000_200_000;
        const dateSpy = jest.spyOn(Date, 'now').mockImplementation(() => now);
        mockRuns();
        try {
          await expect(captureVideoFrame(url, 10)).resolves.toMatchObject({ ok: true });
          now += 5 * 60_000 - 1;
          await expect(captureVideoFrame(url, 20)).resolves.toMatchObject({ ok: true });
          expect(lookups()).toBe(1);
          now += 2;
          await expect(captureVideoFrame(url, 30)).resolves.toMatchObject({ ok: true });
          expect(lookups()).toBe(2);
        } finally {
          dateSpy.mockRestore();
        }
      });

      it('counts the 5 minutes from the start of a lookup, not from its end', async () => {
        // The budget would end the call while the clock moves. This test is about the lookup.
        process.env.YT_DLP_FRAME_TIMEOUT = '0';
        let now = 1_700_000_500_000;
        const dateSpy = jest.spyOn(Date, 'now').mockImplementation(() => now);
        const held: Array<() => void> = [];
        mockRuns(undefined, (answer) => held.push(answer));
        try {
          const first = captureVideoFrame(url, 10);
          await tick();
          now += 4 * 60_000;
          for (const answer of held.splice(0)) answer();
          await expect(first).resolves.toMatchObject({ ok: true });

          now += 60_000 - 1;
          await expect(captureVideoFrame(url, 20)).resolves.toMatchObject({ ok: true });
          expect(lookups()).toBe(1);
          now += 2;
          mockRuns();
          await expect(captureVideoFrame(url, 30)).resolves.toMatchObject({ ok: true });
          expect(lookups()).toBe(2);
        } finally {
          for (const answer of held.splice(0)) answer();
          dateSpy.mockRestore();
        }
      });

      it('removes an expired lookup of another video at the next miss', async () => {
        let now = 1_700_000_600_000;
        const dateSpy = jest.spyOn(Date, 'now').mockImplementation(() => now);
        mockRuns();
        try {
          await expect(captureVideoFrame(url, 10)).resolves.toMatchObject({ ok: true });
          await expect(captureVideoFrame(`${url}other`, 10)).resolves.toMatchObject({ ok: true });
          expect(streamLookupCountForTests()).toBe(2);

          now += 5 * 60_000;
          await expect(captureVideoFrame(`${url}third`, 10)).resolves.toMatchObject({ ok: true });

          expect(streamLookupCountForTests()).toBe(1);
        } finally {
          dateSpy.mockRestore();
        }
      });

      it('runs a lookup of its own for another width', async () => {
        mockRuns();

        for (const [timestamp, width] of [
          [10, 1280],
          [20, 1280],
          [30, 640],
        ]) {
          await expect(captureVideoFrame(url, timestamp, { width })).resolves.toMatchObject({
            ok: true,
          });
        }

        const selectors = execFileMock.mock.calls
          .filter(isLookup)
          .map(([, args]) => (args as string[])[(args as string[]).indexOf('-f') + 1]);
        expect(selectors).toEqual([
          expect.stringContaining('width<=?1280'),
          expect.stringContaining('width<=?640'),
        ]);
      });

      it('keeps no failed or empty lookup', async () => {
        mockExecFileFailure('ERROR: [youtube] x: Private video');
        await expect(captureVideoFrame(url, 10)).rejects.toMatchObject({ reason: 'private' });
        // A failure of no known class gives no stream info, so the lookup is empty.
        mockExecFileFailure('ERROR: something we have never seen');
        await expect(captureVideoFrame(url, 10)).resolves.toMatchObject({
          ok: false,
          reason: 'capture_failed',
        });
        mockRuns();
        await expect(captureVideoFrame(url, 10)).resolves.toMatchObject({ ok: true });
        await expect(captureVideoFrame(url, 20)).resolves.toMatchObject({ ok: true });

        expect(lookups()).toBe(3);
      });

      it('drops a reused lookup whose stream gives no frame, and takes the section download without a new lookup', async () => {
        let failing = false;
        mockRuns((answer) => answer(failing));

        await expect(captureVideoFrame(url, 10)).resolves.toMatchObject({ ok: true });
        failing = true;
        await expect(captureVideoFrame(url, 20)).resolves.toMatchObject({ ok: true });
        expect(lookups()).toBe(1);
        expect(sections()).toBe(1);
        failing = false;
        await expect(captureVideoFrame(url, 30)).resolves.toMatchObject({ ok: true });
        expect(lookups()).toBe(2);
      });

      it.each([
        ['Private video', 'private'],
        ['Video unavailable', 'unavailable'],
        ['The uploader has not made this video available in your country', 'geo_blocked'],
        ['Sign in to confirm your age', 'age_restricted'],
      ])(
        'answers the exact class when a reused lookup stopped working and the section download says: %s',
        async (refusal, reason) => {
          mockRuns();
          await expect(captureVideoFrame(url, 10)).resolves.toMatchObject({ ok: true });

          // This call runs no lookup, so only the section download can name the failure.
          mockExecFileFailure(`ERROR: [youtube] x: ${refusal}`);
          await expect(captureVideoFrame(url, 20)).rejects.toMatchObject({
            name: 'YtDlpError',
            reason,
          });
          expect(lookups()).toBe(1);
          expect(sections()).toBe(1);

          mockRuns();
          await expect(captureVideoFrame(url, 30)).resolves.toMatchObject({ ok: true });
          expect(lookups()).toBe(2);
        }
      );

      it('uses a clip that exists although the section download failed with a known class', async () => {
        execFileMock.mockImplementation(
          (file: string, args: string[], _options: unknown, callback: ExecCallback) => {
            if (args.includes('--download-sections')) {
              const clip = args[args.indexOf('--output') + 1].replace('%(ext)s', 'mp4');
              void writeFile(clip, 'fake clip').then(() =>
                callback(Object.assign(new Error('ERROR: Video unavailable'), { code: 1 }))
              );
            } else if (file === 'yt-dlp') {
              callback(null, lookupOut);
            } else if (args[args.indexOf('-i') + 1].startsWith('https://')) {
              callback(Object.assign(new Error('Server returned 403 Forbidden'), { code: 1 }));
            } else {
              void writeFile(args[args.length - 1], 'jpeg').then(() =>
                callback(null, { stdout: '', stderr: '' })
              );
            }
          }
        );

        await expect(captureVideoFrame(url, 10)).resolves.toMatchObject({ ok: true });
      });

      it('keeps a lookup when the server refuses a direct read before ffmpeg starts', async () => {
        process.env.YT_DLP_MAX_CONCURRENCY = '1';
        process.env.YT_DLP_MAX_QUEUE = '0';
        const reads: Array<(fail: boolean) => void> = [];
        let holdReads = true;
        mockRuns((answer) => (holdReads ? reads.push(answer) : answer(false)));

        const first = captureVideoFrame(url, 10);
        try {
          // The read of the first call holds the only process slot.
          await tick();
          await expect(captureVideoFrame(url, 20)).rejects.toMatchObject({
            name: 'ServerBusyError',
          });
        } finally {
          holdReads = false;
          for (const answer of reads.splice(0)) answer(false);
          await first;
          delete process.env.YT_DLP_MAX_CONCURRENCY;
          delete process.env.YT_DLP_MAX_QUEUE;
        }

        await expect(captureVideoFrame(url, 30)).resolves.toMatchObject({ ok: true });
        expect(lookups()).toBe(1);
      });

      it('keeps a lookup that answers a timestamp beyond the end of the video', async () => {
        mockRuns();

        await expect(captureVideoFrame(url, 500)).resolves.toMatchObject({
          ok: false,
          reason: 'timestamp_beyond_duration',
        });
        await expect(captureVideoFrame(url, 10)).resolves.toMatchObject({ ok: true });

        expect(lookups()).toBe(1);
      });

      describe('cookies copy', () => {
        const original = join(tmpdir(), 'cookies_stream_lookup.txt');
        const cookiesOf = (args: string[]) => args[args.indexOf('--cookies') + 1];
        const ytDlpRuns = () =>
          execFileMock.mock.calls
            .filter(([file]) => file === 'yt-dlp')
            .map(([, a]) => a as string[]);

        beforeEach(async () => {
          await writeFile(original, '# Netscape\n');
          process.env.COOKIES_FILE_PATH = original;
        });

        afterEach(async () => {
          delete process.env.COOKIES_FILE_PATH;
          await unlink(original).catch(() => {});
        });

        it('makes no copy for a hit whose direct read gives a frame', async () => {
          mockRuns();
          await expect(captureVideoFrame(url, 10)).resolves.toMatchObject({ ok: true });

          // A copy of a missing file fails the call, so this call must not try to make one.
          await unlink(original);
          await expect(captureVideoFrame(url, 20)).resolves.toMatchObject({ ok: true });

          expect(lookups()).toBe(1);
        });

        it('makes a copy for a hit that falls back to the section download, and deletes it', async () => {
          let failing = false;
          mockRuns((answer) => answer(failing));
          await expect(captureVideoFrame(url, 10)).resolves.toMatchObject({ ok: true });
          failing = true;
          await expect(captureVideoFrame(url, 20)).resolves.toMatchObject({ ok: true });

          const [lookupRun, sectionRun] = ytDlpRuns();
          expect(sectionRun).toContain('--download-sections');
          expect(sectionRun).toContain('--cookies');
          expect(cookiesOf(sectionRun)).not.toBe(original);
          expect(cookiesOf(sectionRun)).not.toBe(cookiesOf(lookupRun));
          await expect(access(cookiesOf(sectionRun), constants.F_OK)).rejects.toThrow();
        });

        it('shares one copy between the lookup and the section download of a call', async () => {
          mockRuns((answer) => answer(true));
          await expect(captureVideoFrame(url, 10)).resolves.toMatchObject({ ok: true });

          const [lookupRun, sectionRun] = ytDlpRuns();
          expect(sectionRun).toContain('--download-sections');
          expect(cookiesOf(lookupRun)).not.toBe(original);
          expect(cookiesOf(sectionRun)).toBe(cookiesOf(lookupRun));
          await expect(access(cookiesOf(lookupRun), constants.F_OK)).rejects.toThrow();
        });
      });

      it('does not let a late read failure drop a newer lookup', async () => {
        const reads: Array<(fail: boolean) => void> = [];
        mockRuns((answer) => {
          reads.push(answer);
        });

        const frames: Array<Promise<unknown>> = [];
        try {
          // A and B share the first lookup, and both reads wait.
          frames.push(captureVideoFrame(url, 10), captureVideoFrame(url, 20));
          await tick();
          // The read of A fails: A drops the first lookup and takes the section download.
          reads.shift()?.(true);
          await expect(frames[0]).resolves.toMatchObject({ ok: true });
          // C runs the second lookup, and its read waits.
          frames.push(captureVideoFrame(url, 30));
          await tick();
          // The read of B, from the first lookup, fails late. The second lookup must stay.
          reads.shift()?.(true);
          await expect(frames[1]).resolves.toMatchObject({ ok: true });
          frames.push(captureVideoFrame(url, 40));
          await tick();

          expect(lookups()).toBe(2);
        } finally {
          while (reads.length > 0) reads.shift()?.(false);
          await Promise.allSettled(frames);
        }
      });

      it('gives each call its own frame and clip files when calls that share a lookup fall back together', async () => {
        // Calls that wait on one lookup resume together. If their direct reads fail, as each read
        // on TikTok and Bilibili does, they start the section download in the same millisecond.
        // Names from the URL and the millisecond alone gave them one clip file.
        let now = 1_700_000_400_000;
        const dateSpy = jest.spyOn(Date, 'now').mockImplementation(() => now);
        mockRuns((answer) => answer(true));
        const argsOf = (file: string) =>
          execFileMock.mock.calls.filter(([f]) => f === file).map(([, args]) => args as string[]);
        try {
          const first = captureVideoFrame(url, 10);
          now += 1;
          // These two also start in the same millisecond.
          const outcomes = await Promise.allSettled([
            first,
            captureVideoFrame(url, 20),
            captureVideoFrame(url, 30),
          ]);

          expect(lookups()).toBe(1);
          const clips = argsOf('yt-dlp')
            .filter((args) => args.includes('--download-sections'))
            .map((args) => args[args.indexOf('--output') + 1]);
          expect(new Set(clips).size).toBe(3);
          const frameFiles = argsOf('ffmpeg').map((args) => args[args.length - 1]);
          expect(new Set(frameFiles).size).toBe(3);
          for (const outcome of outcomes) {
            expect(outcome).toMatchObject({ status: 'fulfilled', value: { ok: true } });
          }
        } finally {
          dateSpy.mockRestore();
        }
      });
    });

    describe('log line when no frame comes', () => {
      const chosenFormat = {
        format_id: '18',
        protocol: 'https',
        ext: 'mp4',
        vcodec: 'avc1.42001E',
      };
      // Matches a URL, or the host or the IP of the stream. It does not match the text http,
      // because https is a value of the protocol field.
      const anyUrl = /:\/\/|cdn\.example|203\.0\.113/;
      it('should log the chosen format and the clip, and no URL, when no frame comes', async () => {
        const logger = makeLogger();
        mockFrameRuns();

        await expect(captureVideoFrame(url, 10, {}, logger as any)).resolves.toMatchObject({
          ok: false,
          reason: 'capture_failed',
        });

        const lines = noImageLines(logger.warn);
        expect(lines).toHaveLength(1);
        expect(JSON.stringify(lines[0])).not.toMatch(anyUrl);
        expect(lines[0][0]).toEqual({
          streamFormat: chosenFormat,
          streamUrlCount: 1,
          clip: { ext: 'mp4', bytes: 9 },
        });
        // The parse reads the format from the line after the duration.
        const lookupArgs = execFileMock.mock.calls[0][1] as string[];
        expect(lookupArgs.filter((_, i) => lookupArgs[i - 1] === '--print')).toEqual([
          'id',
          'duration',
          '%(.{format_id,protocol,ext,vcodec})j',
          'urls',
        ]);
        // No extra run: the format comes from the lookup, and the clip facts from the file.
        expect(execFileMock.mock.calls.map(([file]: unknown[]) => file)).toEqual([
          'yt-dlp',
          'ffmpeg',
          'yt-dlp',
          'ffmpeg',
        ]);
      });

      it('should log that there was no clip, and no URL, when the section download leaves none', async () => {
        const logger = makeLogger();
        mockFrameRuns({
          // Two stream URLs, so a count that is always 1 for a lookup fails this test.
          lookup: `vid123\n212\n${formatLine}\n${signedUrl}\n${signedUrl}&n=2\n`,
          // Like a real failed read, the error names the stream URL.
          directRead: (_args, callback) =>
            callback(
              Object.assign(
                new Error(`Command failed: ffmpeg -ss 10 -i ${signedUrl}\nServer returned 403`),
                { code: 1 }
              )
            ),
          section: exitOk,
        });

        await expect(captureVideoFrame(url, 10, {}, logger as any)).resolves.toMatchObject({
          ok: false,
          reason: 'capture_failed',
        });

        const lines = noImageLines(logger.warn);
        expect(lines).toHaveLength(1);
        expect(JSON.stringify(lines[0])).not.toMatch(anyUrl);
        expect(lines[0][0]).toEqual({ streamFormat: chosenFormat, streamUrlCount: 2, clip: null });
      });

      it.each([
        ['a URL', 'http://user:s3cret@proxy.example:8080'],
        ['a value with no scheme', 'user:s3cret@proxy.example:8080'],
      ])(
        'should keep the stream URL and the proxy out of every line of a failed call, with %s as proxy',
        async (_name, proxy) => {
          process.env.YT_DLP_PROXY = proxy;
          const logger = makeLogger();
          mockFrameRuns({
            // Like a real failed read: Node puts the command line into `message` and `cmd`, and
            // ffmpeg names its input in stderr.
            directRead: (args, callback) => {
              const cmd = `ffmpeg ${args.join(' ')}`;
              const stderr = `${args[args.indexOf('-i') + 1]}: Server returned 403 Forbidden`;
              callback(
                Object.assign(new Error(`Command failed: ${cmd}\n${stderr}`), {
                  code: 1,
                  cmd,
                  stderr,
                })
              );
            },
            section: exitOk,
          });

          await expect(captureVideoFrame(url, 10, {}, logger as any)).resolves.toMatchObject({
            ok: false,
            reason: 'capture_failed',
          });

          const lines = [logger.debug, logger.info, logger.warn, logger.error].flatMap(
            (log) => log.mock.calls as Array<[Record<string, unknown>, string]>
          );
          expect(JSON.stringify(lines)).not.toMatch(anyUrl);
          expect(JSON.stringify(lines)).not.toMatch(/s3cret/);
          // The mask keeps the rest of the text, so the lines still say what failed.
          const fieldsOf = (msg: string) => lines.find(([, m]) => m === msg)?.[0];
          expect(
            fieldsOf('Direct stream frame capture failed, trying section download fallback')?.error
          ).toContain('Server returned 403 Forbidden');
          const errorLine = fieldsOf('Error capturing video frame');
          expect(errorLine?.error).toContain('Server returned 403 Forbidden');
          expect(errorLine?.stderr).toBe('<url> Server returned 403 Forbidden');
          expect(errorLine?.cmd).toContain('-http_proxy <proxy> -ss 10 -i <url> ');
        }
      );

      it('should keep the page URL in the cmd of a failed yt-dlp run', async () => {
        // Operator tooling reads this field to hash the video address, so the mask stays away.
        const logger = makeLogger();
        mockFrameRuns({
          section: (args, callback) =>
            callback(
              Object.assign(new Error('Command failed: yt-dlp'), {
                code: 1,
                cmd: `yt-dlp ${args.join(' ')}`,
              })
            ),
        });

        await captureVideoFrame(url, 10, {}, logger as any);

        expect(logger.error).toHaveBeenCalledWith(
          expect.objectContaining({ cmd: expect.stringContaining(url) }),
          'Error downloading video section for frame'
        );
      });

      it('should log no such line when a frame comes', async () => {
        const logger = makeLogger();
        mockFrameRuns({ directRead: writeFrame });
        await expect(captureVideoFrame(url, 10, {}, logger as any)).resolves.toMatchObject({
          ok: true,
        });
        mockFrameRuns({ clipRead: writeFrame });
        await expect(captureVideoFrame(url, 20, {}, logger as any)).resolves.toMatchObject({
          ok: true,
        });

        // The second frame came from the clip, the last stage before the line.
        expect(sections()).toBe(1);
        expect(noImageLines(logger.warn)).toHaveLength(0);
      });

      it('should log the format of a reused lookup', async () => {
        const logger = makeLogger();
        let directReads = 0;
        mockFrameRuns({
          // The first call reads its frame from the stream. The second gets no frame from it.
          directRead: (args, callback) =>
            (++directReads === 1 ? writeFrame : exitOk)(args, callback),
        });

        await expect(captureVideoFrame(url, 10, {}, logger as any)).resolves.toMatchObject({
          ok: true,
        });
        await expect(captureVideoFrame(url, 20, {}, logger as any)).resolves.toMatchObject({
          ok: false,
          reason: 'capture_failed',
        });

        expect(lookups()).toBe(1);
        expect(noImageLines(logger.warn).map(([fields]) => fields.streamFormat)).toEqual([
          chosenFormat,
        ]);
      });

      it('should still read the stream when the format line is not a JSON object', async () => {
        const inputs: string[] = [];
        mockFrameRuns({
          // yt-dlp prints NA when it knows none of the four fields.
          lookup: 'vid123\n212\nNA\nhttps://cdn.example/stream.mp4\n',
          directRead: (args, callback) => {
            inputs.push(args[args.indexOf('-i') + 1]);
            writeFrame(args, callback);
          },
        });

        await expect(captureVideoFrame(url, 10)).resolves.toMatchObject({ ok: true });
        expect(inputs).toEqual(['https://cdn.example/stream.mp4']);
      });

      it('should log a null format and a count of 0 when the lookup gives nothing', async () => {
        // A null format with a count of 0 means that the lookup gave nothing. A null format
        // with a count above 0 means that the format template does not work.
        const logger = makeLogger();
        mockFrameRuns({ lookup: '' });

        await expect(captureVideoFrame(url, 10, {}, logger as any)).resolves.toMatchObject({
          ok: false,
          reason: 'capture_failed',
        });

        const lines = noImageLines(logger.warn);
        expect(lines).toHaveLength(1);
        expect(lines[0][0]).toEqual({
          streamFormat: null,
          streamUrlCount: 0,
          clip: { ext: 'mp4', bytes: 9 },
        });
      });
    });
  });

  describe('getImageWidth', () => {
    function makePngHeader(width: number, height: number): Buffer {
      const buf = Buffer.alloc(24);
      buf.writeUInt32BE(0x89504e47, 0);
      buf.writeUInt32BE(0x0d0a1a0a, 4);
      buf.writeUInt32BE(13, 8);
      buf.write('IHDR', 12, 'ascii');
      buf.writeUInt32BE(width, 16);
      buf.writeUInt32BE(height, 20);
      return buf;
    }

    function makeJpegHeader(width: number, height: number): Buffer {
      const soi = Buffer.from([0xff, 0xd8]);
      // Minimal APP0 segment (length 4 = length bytes + 2 payload bytes)
      const app0 = Buffer.from([0xff, 0xe0, 0x00, 0x04, 0x00, 0x00]);
      const sof = Buffer.alloc(9);
      sof[0] = 0xff;
      sof[1] = 0xc0;
      sof.writeUInt16BE(0x0011, 2);
      sof[4] = 8;
      sof.writeUInt16BE(height, 5);
      sof.writeUInt16BE(width, 7);
      return Buffer.concat([soi, app0, sof]);
    }

    it('should read width from PNG IHDR', () => {
      expect(getImageWidth(makePngHeader(1280, 720))).toBe(1280);
      expect(getImageWidth(makePngHeader(640, 360))).toBe(640);
    });

    it('should read width from JPEG SOF0 after skipping other segments', () => {
      expect(getImageWidth(makeJpegHeader(1920, 1080))).toBe(1920);
    });

    it('should return null for unrecognized data', () => {
      expect(getImageWidth(Buffer.from('not an image at all, padding'))).toBeNull();
      expect(getImageWidth(Buffer.alloc(0))).toBeNull();
    });
  });
});
