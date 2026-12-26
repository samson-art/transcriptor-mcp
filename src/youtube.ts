import { execFile, type ExecFileException, type ExecFileOptions } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { readdir, readFile, stat, unlink, writeFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { tmpdir } from 'node:os';
import type { FastifyBaseLogger } from 'fastify';

import { parseIntEnv } from './env.js';
import {
  HttpError,
  ServerBusyError,
  VIDEO_GONE_REASONS,
  YT_DLP_INFRA_REASONS,
  YtDlpError,
  type YtDlpFailureReason,
} from './errors.js';
import {
  primeSubtitleRequests,
  recordCacheHit,
  recordCacheMiss,
  recordSubtitleRequest,
  setYtDlpProcessGauges,
} from './metrics.js';
import { extractPlatformFromUrl, toYtDlpUrl } from './platform.js';
import {
  assertSubtitlesNotRateLimited,
  clearSubtitlesRateLimit,
  noteSubtitlesRateLimited,
} from './subtitle-rate-limit.js';

const execFileRaw = promisify(execFile);

/** Waiters are resumed with the slot already theirs, so the cap cannot be overshot. */
let activeProcesses = 0;
const processWaiters: Array<() => void> = [];

// prom-client's pull-style `collect` hook would be the natural fit, but it is
// only typed on the constructor config, and declaring these gauges here (or
// having metrics.ts read this module) breaks the partial metrics mocks the test
// suites use. Two pushes on a path that already spawns a process are cheap.
function syncProcessGauges(): void {
  setYtDlpProcessGauges(activeProcesses, processWaiters.length);
}

/**
 * A strict deadline refuses a run with less time than this. yt-dlp needs seconds to start
 * and to read the playlist page, so a shorter run writes nothing and still costs requests.
 * ponytail: 10 s is an estimate and not a measurement. If real runs write files in less
 * time, or need more, change it here.
 */
const STRICT_DEADLINE_MIN_RUN_MS = 10_000;

/**
 * Queues the caller until a finished run hands it a slot. With a strict deadline, the caller
 * leaves when a slot could no longer start a run. The handoff and the timer cannot both act:
 * the handoff stops the timer, and a timer that fired has already removed the waiter.
 */
function waitForSlot(strictDeadline?: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const waiter = (): void => {
      clearTimeout(timer);
      resolve();
    };
    const timer =
      strictDeadline === undefined
        ? undefined
        : setTimeout(
            () => {
              processWaiters.splice(processWaiters.indexOf(waiter), 1);
              syncProcessGauges();
              reject(new YtDlpError('timeout'));
            },
            strictDeadline - STRICT_DEADLINE_MIN_RUN_MS - Date.now()
          );
    processWaiters.push(waiter);
    syncProcessGauges();
  });
}

/**
 * Every run that fetches from a video platform goes through here, so one cap covers
 * the REST API, MCP over stdio and MCP over HTTP. Above the cap calls queue; above
 * the queue they are refused at once rather than piling up past any client's patience.
 *
 * The cap is not really about memory. Measured on the hosted deployment, a call peaks
 * at about 40 MiB and scales linearly, so sixteen at once cost well under a gigabyte.
 * It is about the video platform, which throttles and then bot-checks a single address
 * that fans out, and about keeping the wait for a queued call bounded.
 *
 * `timeout` and `maxBuffer` are passed through untouched — execFile only starts its
 * timer at spawn, so waiting in the queue never eats into a call's own budget. A
 * `deadline` is the exception, for a call that shares one budget across its processes:
 * the timeout is what is left when the process starts, and with nothing left it never does.
 * A `strictDeadline` also bounds the wait in the queue, for a call whose caller stops
 * listening at that time. It replaces `deadline`, so other callers still have no queue timer.
 *
 * ponytail: one cap shared by both binaries; split per binary only if frame capture
 * ever starves transcripts.
 */
async function execFileAsync(
  file: string,
  args: string[],
  {
    deadline,
    strictDeadline,
    ...options
  }: Omit<ExecFileOptions, 'encoding'> & { deadline?: number; strictDeadline?: number }
): Promise<{ stdout: string; stderr: string }> {
  const max = parseIntEnv('YT_DLP_MAX_CONCURRENCY', 4);
  if (max > 0 && activeProcesses >= max) {
    if (processWaiters.length >= parseIntEnv('YT_DLP_MAX_QUEUE', 8)) {
      throw new ServerBusyError();
    }
    await waitForSlot(strictDeadline);
  } else {
    activeProcesses += 1;
  }
  syncProcessGauges();

  try {
    const end = strictDeadline ?? deadline;
    if (end !== undefined) {
      const left = end - Date.now();
      if (left <= 0 || (strictDeadline !== undefined && left < STRICT_DEADLINE_MIN_RUN_MS)) {
        throw new YtDlpError('timeout');
      }
      options = { ...options, timeout: left };
    }
    return await execFileRaw(file, file === 'yt-dlp' ? await withYtDlpUrl(args) : args, options);
  } finally {
    const next = processWaiters.shift();
    if (next) {
      next();
    } else {
      activeProcesses -= 1;
    }
    syncProcessGauges();
  }
}

/**
 * Every yt-dlp run passes its URL last, so one place changes it for them all (ADR 011). With a
 * Vimeo login in the cookies file, the page works and shows more than the player, so it stays.
 * That also keeps the login off http. yt-dlp looks for the same cookie, `vimeo`.
 */
async function withYtDlpUrl(args: string[]): Promise<string[]> {
  const url = args.at(-1) ?? '';
  const runUrl = toYtDlpUrl(url);
  if (runUrl === url) return args;
  const cookiesAt = args.indexOf('--cookies');
  const cookies = cookiesAt >= 0 ? await readFile(args[cookiesAt + 1], 'utf8') : '';
  const signedIn = /^(?:#HttpOnly_)?\.?(?:www\.)?vimeo\.com\t(?:[^\t\n]*\t){4}vimeo\t/m.test(
    cookies
  );
  return signedIn ? args : [...args.slice(0, -1), runUrl];
}

/**
 * Builds a temp name that no other call can pick. Calls for one video can start in the same
 * millisecond: get_transcript calls with different languages, or frame calls that wait on one
 * stream lookup. With a name from the URL and the millisecond, one call could read the file of
 * another (the wrong language, or the clip of another timestamp) or lose its file to the
 * cleanup of another. The file lookups match on the start of the name, and an id of fixed
 * length means that no name is the start of another.
 */
function uniqueTempName(prefix: string): string {
  return `${prefix}_${randomUUID()}`;
}

function isExecFileException(error: unknown): error is ExecFileException {
  return error instanceof Error && (error as ExecFileException).code !== undefined;
}

/** Fields from a failed yt-dlp exec for logging and MCP error messages. Exported for tests and callers. */
export type ExecFileErrorDetails = {
  message: string;
  /** Failure class derived from stderr/signal by classifyYtDlpFailure. */
  reason?: YtDlpFailureReason;
  exitCode?: number | string;
  signal?: string;
  cmd?: string;
  stdout?: string;
  stderr?: string;
};

/**
 * Ordered stderr patterns, first match wins. yt-dlp writes free-form English to
 * stderr, so this is a heuristic. A miss costs a vaguer message and an `unknown`
 * metric label. A match can end a call: the infra classes and VIDEO_GONE_REASONS
 * stop a transcript call before its fallback (#117). Keep those patterns narrow.
 */
const YT_DLP_FAILURE_PATTERNS: ReadonlyArray<[YtDlpFailureReason, RegExp]> = [
  ['bot_check', /sign in to confirm you.?re not a bot|confirm you.?re not a bot/i],
  // YouTube says "…This content isn't available, try again later" and names the session
  // throttle; without these the message falls through to `unavailable` and reads as deleted.
  // Instagram sends an anonymous client that asks too often to its login page (#128).
  [
    'rate_limited',
    /http error 429|too many requests|rate-limited by youtube|content isn.?t available, try again later|exceeded the rate.?limit for accessing posts/i,
  ],
  ['private', /private video|this video is private/i],
  // Instagram: "This content isn't available to everyone: It can't be seen by certain audiences."
  [
    'age_restricted',
    /sign in to confirm your age|age.?restricted|inappropriate for some users|isn.?t available to everyone/i,
  ],
  [
    'geo_blocked',
    /available in your country|geo.?restricted|blocked it in your country|ip address is blocked/i,
  ],
  // The platform wants a login that this server does not have (#202). Vimeo: the API client, a
  // video that plays only on selected sites, and 401 from the player. Reddit: any post page.
  [
    'login_required',
    /client only works when logged-in|account authentication is required|cannot download embed-only video|\[vimeo\] \d+: unable to download webpage: http error 401/i,
  ],
  // Before `extractor`, which also matches the "Unable to download webpage" of this one.
  ['unavailable', /\[vimeo\] \d+: unable to download webpage: http error 404/i],
  [
    'extractor',
    /nsig extraction failed|unable to extract|requested format is not available|unable to download (?:webpage|api page)|failed to parse json|unexpected response from webpage/i,
  ],
  // "This channel does not have a videos tab": a channel URL with no uploads of that kind.
  // Instagram "There is no video in this post"; TikTok "Video not available, status code <n>" (#128).
  [
    'unavailable',
    /video (?:is )?unavailable|this video is not available|has been removed|does not exist|no longer available|unsupported url|no suitable extractor|does not have an? \w+ tab|there is no video in this post|video not available, status code \d+/i,
  ],
  // Last on purpose: stderr includes warnings, and this one also appears next to
  // failures with a real cause above (a removed video must stay `unavailable`).
  ['extractor', /no impersonate target is available|none of these impersonate targets/i],
];

/** Our own timeout stops a run with one of these signals. */
function killedByTimeout(d: { signal?: string }): boolean {
  return d.signal === 'SIGTERM' || d.signal === 'SIGKILL';
}

/**
 * Classifies a failed yt-dlp/ffmpeg run. stderr is checked before the signal, so a
 * run killed by our own timeout while yt-dlp retried a 429 reports the real cause.
 */
export function classifyYtDlpFailure(d: {
  message: string;
  stderr?: string;
  signal?: string;
}): YtDlpFailureReason {
  const haystack = `${d.stderr ?? ''}\n${d.message}`;
  for (const [reason, pattern] of YT_DLP_FAILURE_PATTERNS) {
    if (pattern.test(haystack)) return reason;
  }
  return killedByTimeout(d) ? 'timeout' : 'unknown';
}

/**
 * Turns an infrastructure-class failure into a typed error so it stops being
 * reported as "no subtitles". Benign classes return, keeping the caller's
 * existing null semantics (auto-discovery's list answer, Whisper leg).
 */
function rethrowInfra(error: unknown): void {
  if (error instanceof HttpError) throw error;
  const { reason } = collectExecFileErrorDetails(error);
  if (reason && YT_DLP_INFRA_REASONS.has(reason)) {
    throw new YtDlpError(reason);
  }
}

/**
 * One place to notice a platform said 429: yt-dlp failed a process with it in stderr, or a
 * refusal was already classified. Returns whether it was one, so the caller can label the
 * request it just spent without classifying twice.
 */
function noteIfRateLimited(url: string, error: unknown): boolean {
  const reason =
    error instanceof YtDlpError ? error.reason : collectExecFileErrorDetails(error).reason;
  if (reason === 'rate_limited') noteSubtitlesRateLimited(url);
  return reason === 'rate_limited';
}

/**
 * `--ignore-no-formats-error` turns a platform's refusal into a warning and exit 0, and
 * yt-dlp still prints a JSON stub (`youtube video #<id>`, no formats). Without this the
 * caller would serve that stub as a video, or report "no subtitles" for a private one.
 * Region and age refusals keep returning metadata — that is what the flag is for.
 */
function rethrowRefusalWarning(data: YtDlpVideoInfo, stderr: string): void {
  if (!stderr || !Array.isArray(data.formats) || data.formats.length > 0) return;
  // A video whose formats failed to extract but whose tracks are listed is still
  // worth answering: subtitles and metadata do not need a format.
  const hasTracks =
    Object.keys(data.subtitles ?? {}).length > 0 ||
    Object.keys(data.automatic_captions ?? {}).length > 0;
  if (hasTracks) return;
  // Both follow every refusal and would classify as `extractor` on their own.
  const own = stderr
    .split('\n')
    .filter((l) => !/no video formats found|requested format is not available/i.test(l))
    .join('\n');
  const reason = classifyYtDlpFailure({ message: '', stderr: own });
  if (VIDEO_GONE_REASONS.has(reason) || YT_DLP_INFRA_REASONS.has(reason)) {
    throw new YtDlpError(reason);
  }
}

/**
 * For callers that read one video and have no fallback: any known class (private,
 * removed…) is a better answer than a bare "not found". Only `unknown` returns.
 */
function rethrowKnown(error: unknown, details: ExecFileErrorDetails): void {
  rethrowInfra(error);
  if (details.reason && details.reason !== 'unknown') throw new YtDlpError(details.reason);
}

export function collectExecFileErrorDetails(error: unknown): ExecFileErrorDetails {
  const err = error instanceof Error ? error : new Error(String(error));
  const execErr = isExecFileException(error) ? error : null;
  const details: ExecFileErrorDetails = { message: err.message };
  if (execErr) {
    if (execErr.code !== undefined && execErr.code !== null) {
      details.exitCode = execErr.code;
    }
    if (execErr.signal) {
      details.signal = execErr.signal;
    }
    if (execErr.cmd) {
      details.cmd = execErr.cmd;
    }
    if (typeof execErr.stdout === 'string' && execErr.stdout.length > 0) {
      details.stdout = execErr.stdout;
    }
    if (typeof execErr.stderr === 'string' && execErr.stderr.length > 0) {
      details.stderr = execErr.stderr;
    }
  }
  details.reason = classifyYtDlpFailure(details);
  return details;
}

type YtDlpChapter = {
  start_time?: number;
  end_time?: number;
  title?: string;
};

/** One comment of a run with --write-comments (see src/comments.ts). */
export type YtDlpComment = {
  id?: string;
  /** The id of the parent comment, or `root`. */
  parent?: string;
  author?: string;
  text?: string;
  like_count?: number | null;
  timestamp?: number | null;
  is_pinned?: boolean;
  author_is_uploader?: boolean;
};

export type YtDlpVideoInfo = {
  id?: string;
  /** Only its emptiness is read: see rethrowRefusalWarning. */
  formats?: unknown[];
  title?: string;
  uploader?: string;
  uploader_id?: string;
  channel?: string;
  channel_id?: string;
  channel_url?: string;
  duration?: number;
  description?: string;
  upload_date?: string;
  webpage_url?: string;
  view_count?: number;
  like_count?: number;
  comment_count?: number;
  tags?: string[];
  categories?: string[];
  live_status?: string;
  is_live?: boolean;
  was_live?: boolean;
  availability?: string;
  /** The audio's language as the platform reports it, when it does. */
  language?: string | null;
  thumbnail?: string;
  thumbnails?: Array<{ url?: string; width?: number; height?: number; id?: string }>;
  chapters?: YtDlpChapter[];
  subtitles?: Record<string, Array<{ ext?: string; url?: string }>>;
  automatic_captions?: Record<string, Array<{ ext?: string; url?: string }>>;
  /** Only with --write-comments. Null when comments are turned off for the video. */
  comments?: YtDlpComment[] | null;
};

export type VideoChapter = {
  startTime: number;
  endTime: number;
  title: string;
};

export type VideoInfo = {
  id: string | null;
  title: string | null;
  uploader: string | null;
  uploaderId: string | null;
  channel: string | null;
  channelId: string | null;
  channelUrl: string | null;
  duration: number | null;
  description: string | null;
  uploadDate: string | null;
  webpageUrl: string | null;
  viewCount: number | null;
  likeCount: number | null;
  commentCount: number | null;
  tags: string[] | null;
  categories: string[] | null;
  liveStatus: string | null;
  isLive: boolean | null;
  wasLive: boolean | null;
  availability: string | null;
  thumbnail: string | null;
  thumbnails: Array<{ url: string; width?: number; height?: number; id?: string }> | null;
};

/**
 * Extracts YouTube video ID from a URL.
 * Used as a fallback for display/logging when yt-dlp does not return an id.
 * Only supports YouTube URLs; returns null for other platforms (TikTok, Vimeo, etc.).
 */
export function extractYouTubeVideoId(url: string): string | null {
  const patterns = [
    /(?:youtube\.com\/watch\?v=|youtu\.be\/|youtube\.com\/embed\/)([^&\n?#]+)/,
    /youtube\.com\/watch\?.*v=([^&\n?#]+)/,
  ];

  for (const pattern of patterns) {
    const match = new RegExp(pattern).exec(url);
    if (match?.[1]) {
      return match[1];
    }
  }

  return null;
}

/** @deprecated Use extractYouTubeVideoId. Kept for backward compatibility. */
export const extractVideoId = extractYouTubeVideoId;

/** Supported subtitle formats for yt-dlp and output. */
export type SubtitleFormat = 'srt' | 'vtt' | 'ass' | 'lrc';

const SUBTITLE_EXTENSIONS = new Set<SubtitleFormat>(['srt', 'vtt', 'ass', 'lrc']);

const SUB_EXTENSIONS = ['.srt', '.vtt', '.ass', '.lrc'] as const;

/** Resolves subtitle format: param/env overrides, default srt. */
export function resolveSubtitleFormat(formatParam?: SubtitleFormat | null): SubtitleFormat {
  const fromParam =
    formatParam ?? (process.env.YT_DLP_SUB_FORMAT?.trim() as SubtitleFormat | undefined);
  if (fromParam && SUBTITLE_EXTENSIONS.has(fromParam)) {
    return fromParam;
  }
  return 'srt';
}

/** Builds --sub-format and optionally --convert-subs args for yt-dlp. */
function buildSubFormatArgs(format: SubtitleFormat): string[] {
  const args: string[] = [];
  args.push('--sub-format', format === 'lrc' ? 'best' : format);
  if (format === 'lrc') {
    args.push('--convert-subs', 'lrc');
  }
  return args;
}

async function readAndReturnSubtitleIfValid(subtitleFile: string | null): Promise<string | null> {
  if (!subtitleFile) return null;
  const content = await readFile(subtitleFile, 'utf-8');
  if (content.trim().length <= 0) return null;
  await unlink(subtitleFile).catch(() => {});
  return content;
}

async function runYtDlpAndExtractSubtitles(
  args: string[],
  outputPath: string,
  tempDir: string,
  subFormat: SubtitleFormat,
  type: 'official' | 'auto',
  lang: string,
  logger?: FastifyBaseLogger
): Promise<string | null> {
  try {
    const timeout = parseIntEnv('YT_DLP_TIMEOUT', 60000);
    const { stdout, stderr } = await execFileAsync('yt-dlp', args, {
      maxBuffer: 10 * 1024 * 1024,
      timeout,
    });
    logger?.debug({ stdout }, 'yt-dlp stdout');
    if (stderr) logger?.debug({ stderr }, 'yt-dlp stderr');

    await new Promise((resolve) => setTimeout(resolve, 100));

    const subtitleFile = await findSubtitleFile(outputPath, tempDir, subFormat, logger);
    // '' is a run that went through and brought no text; a failed run returns null below.
    // Only '' may be remembered as "no text" (#60): a network error must not answer for an hour.
    return (await readAndReturnSubtitleIfValid(subtitleFile)) ?? '';
  } catch (error: unknown) {
    if (error instanceof HttpError) throw error;
    const details = collectExecFileErrorDetails(error);
    logger?.error(
      { ...execDetailsToLogFields(details), type, lang },
      `Error downloading ${type} subtitles`
    );

    logger?.debug('Checking for subtitle file despite error...');
    await new Promise((resolve) => setTimeout(resolve, 100));

    const subtitleFile = await findSubtitleFile(outputPath, tempDir, subFormat, logger);
    logger?.debug({ subtitleFile }, 'subtitleFile found after error');

    if (subtitleFile) {
      try {
        return await readAndReturnSubtitleIfValid(subtitleFile);
      } catch (readError) {
        logger?.error({ error: readError, subtitleFile }, 'Error reading subtitle file');
      }
    }
    // A private or removed video fails the audio and info runs the same way. Before #117, null
    // here started both: 3 runs and 4.3 s (median) per call in a burst of 49 private videos
    // (production logs, measured 2026-11-12).
    const { reason } = details;
    if (reason && (YT_DLP_INFRA_REASONS.has(reason) || VIDEO_GONE_REASONS.has(reason))) {
      throw new YtDlpError(reason);
    }
    return null;
  }
}

/**
 * Downloads subtitles using yt-dlp — only yt-dlp, with the server's cookies and its browser
 * impersonation. Fetching a listed track's own URL from Node (1.4.0–1.5.7, 0.2 s against a
 * 4–7 s run) is what YouTube refused with 429 seven times on 2026-09-24 while the same
 * track kept coming through yt-dlp.
 * @param url - Video URL (any supported platform)
 * @param type - subtitle type: 'official' or 'auto'
 * @param lang - subtitle language (e.g., 'en', 'ru')
 * @param format - subtitle format: srt, vtt, ass, lrc (default from YT_DLP_SUB_FORMAT or srt)
 * @param logger - Fastify logger instance for structured logging
 * @returns the text; '' when the run went through with no text; null when the run failed
 * @throws YtDlpError when the run failed with an infra class, or said that the video is private
 *   or removed (#117)
 */
export async function downloadSubtitles(
  url: string,
  type: 'official' | 'auto' = 'auto',
  lang: string = 'en',
  format?: SubtitleFormat | null,
  logger?: FastifyBaseLogger
): Promise<string | null> {
  const subFormat = resolveSubtitleFormat(format);
  // Asking a platform that just answered 429 spends the quota that keeps it saying 429.
  assertSubtitlesNotRateLimited(url);
  const platform = extractPlatformFromUrl(url);
  // Before the request, not after it: the series have to exist for the increment to read
  // as a step rather than as a series being born.
  primeSubtitleRequests(platform);
  const tempDir = tmpdir();
  const outputPath = join(tempDir, uniqueTempName('subtitles'));
  const { jsRuntimes, remoteComponents, cookiesFilePathFromEnv } = getYtDlpEnv();

  let cookiesPathToUse = cookiesFilePathFromEnv;
  let cookiesCleanup: (() => Promise<void>) | undefined;
  if (cookiesFilePathFromEnv) {
    const resolved = await copyCookiesFile(cookiesFilePathFromEnv);
    cookiesPathToUse = resolved.path;
    cookiesCleanup = resolved.cleanup;
  }

  try {
    await logCookiesFileStatus(logger, cookiesFilePathFromEnv);
    const subFlag = type === 'official' ? '--write-subs' : '--write-auto-subs';
    const baseArgs = [
      subFlag,
      '--skip-download',
      '--sub-lang',
      lang,
      ...buildSubFormatArgs(subFormat),
      '--output',
      `${outputPath}.%(ext)s`,
      '--no-playlist',
    ];
    const optionalArgs: string[] = [];
    appendYtDlpEnvArgs(optionalArgs, {
      jsRuntimes,
      remoteComponents,
      cookiesFilePathFromEnv: cookiesPathToUse,
    });
    appendYtDlpSubtitleArgs(optionalArgs);
    const args = [...baseArgs, ...optionalArgs, url];

    logger?.info(
      { type, lang, format: subFormat, hasCookies: Boolean(cookiesFilePathFromEnv) },
      `Downloading ${type} subtitles in language ${lang}`
    );

    const content = await runYtDlpAndExtractSubtitles(
      args,
      outputPath,
      tempDir,
      subFormat,
      type,
      lang,
      logger
    );
    recordSubtitleRequest(platform, 'ok');
    // Only a track proves the caption endpoint answered: a run that found nothing may
    // never have asked it, and clearing on that would walk the server back into the limit.
    if (content) clearSubtitlesRateLimit(url);
    return content;
  } catch (error) {
    const limited = noteIfRateLimited(url, error);
    // An answer about the video counted as `ok` when the caption run returned null for it. The
    // run now throws it (#117), and the count stays: `error` is a run that the server could not
    // complete.
    const gone = error instanceof YtDlpError && VIDEO_GONE_REASONS.has(error.reason);
    recordSubtitleRequest(platform, limited ? 'rate_limited' : gone ? 'ok' : 'error');
    rethrowInfra(error);
    logger?.error({ error }, 'Error downloading subtitles');
    return null;
  } finally {
    await cookiesCleanup?.();
  }
}

export type PlaylistSubtitlesResult = {
  videoId: string;
  content: string;
};

/** Options for downloadPlaylistSubtitles */
export type DownloadPlaylistSubtitlesOptions = {
  type?: 'official' | 'auto';
  /** Required: one run cannot pick each video's original language (ADR 006). */
  lang: string;
  /** Subtitle format: srt, vtt, ass, lrc (default from YT_DLP_SUB_FORMAT or srt) */
  format?: SubtitleFormat | null;
  /** yt-dlp -I/--playlist-items, e.g. "1:5", "1,3,7", "-1" */
  playlistItems?: string;
  /** yt-dlp --max-downloads */
  maxItems?: number;
};

function buildPlaylistDownloadArgs(opts: {
  type: 'official' | 'auto';
  lang: string;
  subFormat: SubtitleFormat;
  outputTemplate: string;
  playlistItems?: string;
  maxItems?: number;
  url: string;
}): string[] {
  const subFlag = opts.type === 'official' ? '--write-subs' : '--write-auto-subs';
  const args = [
    subFlag,
    '--skip-download',
    '--sub-lang',
    opts.lang,
    ...buildSubFormatArgs(opts.subFormat),
    '--output',
    opts.outputTemplate,
    '--yes-playlist',
  ];
  if (opts.playlistItems) {
    args.push('--playlist-items', opts.playlistItems);
  }
  if (opts.maxItems != null && opts.maxItems > 0) {
    args.push('--max-downloads', String(opts.maxItems));
  }
  const downloadArchive = process.env.YT_DLP_DOWNLOAD_ARCHIVE?.trim();
  if (downloadArchive) {
    args.push('--download-archive', downloadArchive, '--break-on-existing');
  }
  const ignoreErrors = process.env.YT_DLP_PLAYLIST_IGNORE_ERRORS?.trim();
  if (ignoreErrors !== '0') {
    args.push('--ignore-errors');
  }
  return args;
}

function parseSubtitleFilename(file: string): { videoId: string; ext: string } | null {
  const parts = file.split('.');
  if (parts.length < 3) return null;
  const ext = parts.pop()!.toLowerCase();
  parts.pop();
  const videoId = parts.join('.');
  const validExts = SUB_EXTENSIONS.map((e) => e.slice(1));
  if (!videoId || !validExts.includes(ext)) return null;
  return { videoId, ext };
}

async function collectSubtitleResults(
  subtitleFiles: string[],
  tempDir: string,
  logger?: FastifyBaseLogger
): Promise<PlaylistSubtitlesResult[]> {
  const results: PlaylistSubtitlesResult[] = [];
  // A kill can land while yt-dlp converts a track to `lrc`. The source file and the converted
  // file then both exist, and they are one track. The caller lists the asked format first.
  const delivered = new Set<string>();
  for (const file of subtitleFiles) {
    const parsed = parseSubtitleFilename(file);
    const track = file.slice(0, file.lastIndexOf('.'));
    if (!parsed || delivered.has(track)) continue;
    const filePath = join(tempDir, file);
    try {
      const content = await readFile(filePath, 'utf-8');
      if (content.trim().length > 0) {
        results.push({ videoId: parsed.videoId, content });
        delivered.add(track);
      }
    } catch (readErr) {
      logger?.warn({ file, error: readErr }, 'Failed to read subtitle file');
    }
    await unlink(filePath).catch(() => {});
  }
  return results;
}

/**
 * Removes the proxy from text for a log line (#99). The value appears in the command line, and
 * yt-dlp prints it in stderr with -v. The second step catches credentials in any other form of
 * a URL. It stops at / ? and #, so a page URL with @ in its path (TikTok) stays whole: tools
 * read it from cmd.
 */
function maskProxyInLogText(text: string): string {
  const { proxyFromEnv } = getYtDlpEnv();
  const withoutValue = proxyFromEnv ? text.replaceAll(proxyFromEnv, '<proxy>') : text;
  // ponytail: a raw / ? or # in a password that is not the configured value ends the match early.
  // A valid URL encodes them. Passing the proxy outside argv would remove the need for this.
  return withoutValue.replace(/(?<=:\/\/)[^\s/?#]*@/g, '<credentials>@');
}

function execDetailsToLogFields(d: ExecFileErrorDetails): Record<string, unknown> {
  const out: Record<string, unknown> = { error: maskProxyInLogText(d.message) };
  if (d.reason) out.reason = d.reason;
  if (d.exitCode !== undefined) out.exitCode = d.exitCode;
  if (d.signal) out.signal = d.signal;
  if (d.cmd) out.cmd = maskProxyInLogText(d.cmd);
  if (d.stdout) out.stdout = maskProxyInLogText(d.stdout);
  if (d.stderr) out.stderr = maskProxyInLogText(d.stderr);
  return out;
}

/**
 * Masks the proxy as every other log line does (`<proxy>`, #99), then replaces each other URL,
 * and any other value after `-http_proxy`, with `<url>`. Use it only for a log line of an ffmpeg
 * run. Node puts the whole command line into the message and `cmd` of a failed run, and ffmpeg
 * names its input in stderr. A stream URL holds a signature and the IP address of the server, and
 * a proxy URL can hold a password. Do not use it for the `cmd` of a yt-dlp failure: operator
 * tooling reads that field to hash the video address.
 */
function maskFfmpegLogText(text: string): string {
  return maskProxyInLogText(text).replace(
    /(?<=-http_proxy )(?!<proxy>)\S+|[a-z][a-z\d+.-]*:\/\/\S+/gi,
    '<url>'
  );
}

/**
 * Counts one playlist run in `subtitle_requests_total{path="playlist"}` (#105). Each delivered
 * track is one answered request. Pass `failure` for a run that did not exit 0. A 429 is one
 * refused request, whatever the exit code. Any other infra failure is one error. A failure
 * that is not infra counts only when the run delivered no track and did not stop at maxItems
 * (exit 101). In a run that delivered tracks, such a failure is one item, for example a
 * private or removed video, and that item sent no caption request.
 */
function countPlaylistRun(
  platform: string,
  delivered: number,
  failure?: ExecFileErrorDetails
): void {
  recordSubtitleRequest(platform, 'ok', 'playlist', delivered);
  if (!failure) return;
  const { reason, exitCode } = failure;
  if (reason === 'rate_limited') {
    recordSubtitleRequest(platform, 'rate_limited', 'playlist');
  } else if (
    (reason && YT_DLP_INFRA_REASONS.has(reason)) ||
    (delivered === 0 && exitCode !== 101)
  ) {
    recordSubtitleRequest(platform, 'error', 'playlist');
  }
}

async function runPlaylistVerboseReplay(
  url: string,
  platform: string,
  buildFullArgs: (quiet: boolean, verbose: boolean) => string[],
  readResults: () => Promise<PlaylistSubtitlesResult[]>,
  deadline: number,
  logger?: FastifyBaseLogger
): Promise<void> {
  if (process.env.YT_DLP_VERBOSE_ON_ERROR !== '1') {
    return;
  }
  let replayDetails: ExecFileErrorDetails | undefined;
  try {
    // A hold means that the platform just refused. A replay would ask for every item again
    // (ADR 002).
    assertSubtitlesNotRateLimited(url);
    const verboseArgs = buildFullArgs(false, true);
    await execFileAsync('yt-dlp', verboseArgs, {
      maxBuffer: 50 * 1024 * 1024,
      strictDeadline: deadline,
    });
  } catch (replayErr: unknown) {
    // A hold, a full queue and a late slot start no run, so there is no stderr to log.
    if (replayErr instanceof HttpError) return;
    replayDetails = collectExecFileErrorDetails(replayErr);
    logger?.error(execDetailsToLogFields(replayDetails), 'yt-dlp playlist verbose replay stderr');
  }
  // The replay asks for every item again. The call does not return its tracks, but the
  // caption endpoint got the requests (#105).
  const replayed = await readResults().catch(() => []);
  countPlaylistRun(platform, replayed.length, replayDetails);
}

async function handlePlaylistDownloadError(
  url: string,
  platform: string,
  error: unknown,
  readResults: () => Promise<PlaylistSubtitlesResult[]>,
  buildFullArgs: (quiet: boolean, verbose: boolean) => string[],
  deadline: number,
  tempDir: string,
  logger?: FastifyBaseLogger
): Promise<PlaylistSubtitlesResult[]> {
  const details = collectExecFileErrorDetails(error);
  const partial = await readResults().catch(() => []);
  countPlaylistRun(platform, partial.length, details);
  // A track clears the hold, also from a run that did not exit 0 (ADR 002). A 429 in this run
  // has just set the hold, and it stays.
  if (partial.length > 0 && details.reason !== 'rate_limited') clearSubtitlesRateLimit(url);

  // Exit 101 is yt-dlp cancelling the queue on purpose: `--max-downloads` reached, which is
  // what `maxItems` asks for. It says so on stdout only and `--quiet` swallows that, which
  // is why this used to fail a call that had done exactly what was asked. A queue cancelled
  // with nothing written is not proof of that, though: a platform refusing every item ends
  // the same way, and a classified refusal must still be reported as one.
  if (
    details.exitCode === 101 &&
    (partial.length > 0 || !details.reason || !YT_DLP_INFRA_REASONS.has(details.reason))
  ) {
    logger?.info({ count: partial.length, tempDir }, 'yt-dlp cancelled the playlist queue');
    return partial;
  }
  logger?.error(execDetailsToLogFields(details), 'Error downloading playlist subtitles');

  if (partial.length > 0) {
    logger?.warn(
      { count: partial.length, tempDir },
      'Returning partial playlist subtitle results after yt-dlp error'
    );
    return partial;
  }

  await runPlaylistVerboseReplay(url, platform, buildFullArgs, readResults, deadline, logger);
  const reason = details.reason ?? 'unknown';
  // A run that the deadline killed wrote nothing because time ran out (#89). With
  // --ignore-errors, stderr can still name an error on one item, such as a private video, or a
  // warning that yt-dlp recovered from, such as an `extractor` line. Neither is the cause. A
  // refusal by the platform, which is a 429 (ADR 002) or a bot check, stays the answer.
  const refused = reason === 'rate_limited' || reason === 'bot_check';
  throw new YtDlpError(killedByTimeout(details) && !refused ? 'timeout' : reason);
}

/**
 * Downloads subtitles for multiple videos from a playlist using yt-dlp.
 * @param url - Playlist URL or watch URL with list= parameter
 * @param options - Optional type, lang, playlistItems, maxItems
 * @param logger - Fastify logger instance for structured logging
 * @returns The subtitles that were downloaded, possibly a partial set
 * @throws YtDlpError when yt-dlp failed and produced no subtitle files at all
 */
export async function downloadPlaylistSubtitles(
  url: string,
  options: DownloadPlaylistSubtitlesOptions,
  logger?: FastifyBaseLogger
): Promise<PlaylistSubtitlesResult[]> {
  const { type = 'auto', lang, format, playlistItems, maxItems } = options;
  // The whole call has one limit, and the wait for a process slot counts toward it.
  // Common proxies close a response after 100 s with no data. The caller then gets a
  // gateway error, and the result goes to nobody. In the week to 2026-10-29, 8 of 300
  // playlist calls took longer than 100 s (#89). When the deadline stops the run, the call
  // still returns what the run wrote. YT_DLP_TIMEOUT does not change this limit.
  const deadline = Date.now() + 90_000;
  const subFormat = resolveSubtitleFormat(format);
  // One playlist run asks for as many tracks as it has items: the heaviest caller of the
  // caption endpoint must be the first to stop while the platform is refusing.
  assertSubtitlesNotRateLimited(url);
  const platform = extractPlatformFromUrl(url);
  primeSubtitleRequests(platform);
  const tempDir = join(tmpdir(), uniqueTempName('playlist_subs'));
  const outputTemplate = join(tempDir, '%(id)s.%(ext)s');
  const { jsRuntimes, remoteComponents, cookiesFilePathFromEnv } = getYtDlpEnv();

  let cookiesPathToUse = cookiesFilePathFromEnv;
  let cookiesCleanup: (() => Promise<void>) | undefined;
  if (cookiesFilePathFromEnv) {
    const resolved = await copyCookiesFile(cookiesFilePathFromEnv);
    cookiesPathToUse = resolved.path;
    cookiesCleanup = resolved.cleanup;
  }

  const { mkdir, readdir } = await import('node:fs/promises');

  const readPlaylistSubtitleResults = async (): Promise<PlaylistSubtitlesResult[]> => {
    await new Promise((resolve) => setTimeout(resolve, 200));
    const files = await readdir(tempDir);
    const asked = `.${subFormat}`;
    const subtitleFiles = files
      .filter((f) => SUB_EXTENSIONS.some((e) => f.endsWith(e)))
      .sort((a, b) => Number(b.endsWith(asked)) - Number(a.endsWith(asked)));
    return collectSubtitleResults(subtitleFiles, tempDir, logger);
  };

  try {
    await mkdir(tempDir, { recursive: true });
    await logCookiesFileStatus(logger, cookiesFilePathFromEnv);

    const baseArgs = buildPlaylistDownloadArgs({
      type,
      lang,
      subFormat,
      outputTemplate,
      playlistItems,
      maxItems,
      url,
    });

    const buildFullArgs = (quiet: boolean, verbose: boolean): string[] => {
      const optionalArgs: string[] = [];
      appendYtDlpEnvArgs(
        optionalArgs,
        {
          jsRuntimes,
          remoteComponents,
          cookiesFilePathFromEnv: cookiesPathToUse,
        },
        { quiet }
      );
      if (verbose) {
        optionalArgs.push('-v');
      }
      appendYtDlpSubtitleArgs(optionalArgs);
      return [...baseArgs, ...optionalArgs, url];
    };

    try {
      const args = buildFullArgs(true, false);

      logger?.info(
        {
          type,
          lang,
          format: subFormat,
          playlistItems,
          maxItems,
          hasCookies: Boolean(cookiesFilePathFromEnv),
        },
        'Downloading playlist subtitles via yt-dlp'
      );

      await execFileAsync('yt-dlp', args, {
        maxBuffer: 50 * 1024 * 1024,
        strictDeadline: deadline,
      });
      logger?.debug({ tempDir }, 'yt-dlp playlist subtitles completed');
    } catch (error: unknown) {
      if (error instanceof HttpError) throw error;
      noteIfRateLimited(url, error);
      return await handlePlaylistDownloadError(
        url,
        platform,
        error,
        readPlaylistSubtitleResults,
        buildFullArgs,
        deadline,
        tempDir,
        logger
      );
    }

    // Outside the catch above: a read that fails after yt-dlp exited 0 is not a failed run, so
    // it must not count as a failed caption request or start the verbose replay (#105).
    const results = await readPlaylistSubtitleResults();
    countPlaylistRun(platform, results.length);
    if (results.length > 0) clearSubtitlesRateLimit(url);
    return results;
  } catch (outerError: unknown) {
    if (outerError instanceof HttpError) throw outerError;
    const details = collectExecFileErrorDetails(outerError);
    logger?.error(execDetailsToLogFields(details), 'Error preparing or reading playlist subtitles');
    throw new YtDlpError(details.reason ?? 'unknown');
  } finally {
    await cookiesCleanup?.();
    const { rm } = await import('node:fs/promises');
    await rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

export async function fetchVideoInfo(
  url: string,
  logger?: FastifyBaseLogger
): Promise<VideoInfo | null> {
  const data = await fetchYtDlpJson(url, logger);
  return data ? mapVideoInfo(data) : null;
}

/** Shapes one yt-dlp JSON object into the tool's video info. */
export function mapVideoInfo(data: YtDlpVideoInfo): VideoInfo {
  return {
    id: data.id ?? null,
    title: data.title ?? null,
    uploader: data.uploader ?? null,
    uploaderId: data.uploader_id ?? null,
    channel: data.channel ?? null,
    channelId: data.channel_id ?? null,
    channelUrl: data.channel_url ?? null,
    duration: typeof data.duration === 'number' ? data.duration : null,
    description: data.description ?? null,
    uploadDate: data.upload_date ?? null,
    webpageUrl: data.webpage_url ?? null,
    viewCount: typeof data.view_count === 'number' ? data.view_count : null,
    likeCount: typeof data.like_count === 'number' ? data.like_count : null,
    commentCount: typeof data.comment_count === 'number' ? data.comment_count : null,
    tags: Array.isArray(data.tags) ? data.tags : null,
    categories: Array.isArray(data.categories) ? data.categories : null,
    liveStatus: data.live_status ?? null,
    isLive: typeof data.is_live === 'boolean' ? data.is_live : null,
    wasLive: typeof data.was_live === 'boolean' ? data.was_live : null,
    availability: data.availability ?? null,
    thumbnail: data.thumbnail ?? null,
    thumbnails: Array.isArray(data.thumbnails)
      ? data.thumbnails
          .filter(
            (t): t is { url?: string; width?: number; height?: number; id?: string } => t != null
          )
          .map((t) => ({ url: t.url ?? '', width: t.width, height: t.height, id: t.id }))
      : null,
  };
}

/**
 * Fetches chapter markers (start/end time, title) for a video via yt-dlp.
 * When preFetchedData is provided, skips the network call and uses it instead.
 */
export async function fetchVideoChapters(
  url: string,
  logger?: FastifyBaseLogger,
  preFetchedData?: YtDlpVideoInfo | null
): Promise<VideoChapter[] | null> {
  const data = preFetchedData === undefined ? await fetchYtDlpJson(url, logger) : preFetchedData;
  if (!data) return null;
  // yt-dlp reports `chapters: null` for a video without chapters.
  if (!Array.isArray(data.chapters)) return [];
  return data.chapters
    .filter(
      (ch): ch is YtDlpChapter & { title: string } => ch != null && typeof ch.title === 'string'
    )
    .map(
      (ch): VideoChapter => ({
        startTime: typeof ch.start_time === 'number' ? ch.start_time : 0,
        endTime: typeof ch.end_time === 'number' ? ch.end_time : 0,
        title: ch.title,
      })
    );
}

/**
 * Length of a media file in seconds by ffprobe; NaN when it cannot be read.
 *
 * Not under the process cap: it reads a file already on disk and never touches the
 * platform, and a full queue would make the caller call a 13-second video "too long".
 */
async function probeDurationSeconds(file: string, logger?: FastifyBaseLogger): Promise<number> {
  try {
    const { stdout } = await execFileRaw(
      'ffprobe',
      ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file],
      { timeout: 10000 }
    );
    return Number.parseFloat(stdout.trim());
  } catch (error: unknown) {
    logger?.warn(
      { error: error instanceof Error ? error.message : String(error) },
      'ffprobe could not read the downloaded audio'
    );
    return Number.NaN;
  }
}

/** The speech-to-text length ceiling in seconds. 0 means no ceiling. */
export function whisperMaxDurationSeconds(): number {
  return parseIntEnv('WHISPER_MAX_DURATION_SECONDS', 0);
}

/**
 * Lengths over the ceiling that only the audio run could measure (Instagram and TikTok often
 * give none before it), keyed by URL. A repeat call then answers too_long without a new audio
 * run (#107). From 2026-11-06 to 2026-11-09, about 20 such calls asked for each video twice.
 */
const measuredOverCeiling = new Map<string, number>();

export function noteMeasuredAudioSeconds(url: string, seconds: number): void {
  // Delete first, so a repeat moves the key to the end of the insertion order.
  measuredOverCeiling.delete(url);
  measuredOverCeiling.set(url, seconds);
  // ponytail: process-local, at most 1000 URLs, oldest dropped, lost on restart. Move it to the
  // cache if repeats after a restart or across replicas start to cost audio runs.
  if (measuredOverCeiling.size > 1000) {
    measuredOverCeiling.delete(measuredOverCeiling.keys().next().value as string);
  }
}

export function measuredAudioSeconds(url: string): number | undefined {
  return measuredOverCeiling.get(url);
}

export function resetMeasuredAudioSecondsForTests(): void {
  measuredOverCeiling.clear();
}

/**
 * Downloads audio only for a video (for Whisper transcription).
 * Caller must unlink the returned file path when done.
 * @param url - Video URL (any supported platform)
 * @param logger - Fastify logger instance for structured logging
 * @returns path to the temporary audio file (e.g. .m4a), or null on failure
 */
export async function downloadAudio(
  url: string,
  logger?: FastifyBaseLogger
): Promise<string | null> {
  const tempDir = tmpdir();
  const outputBase = join(tempDir, uniqueTempName('audio'));
  const outputTemplate = `${outputBase}.%(ext)s`;
  const { jsRuntimes, remoteComponents, cookiesFilePathFromEnv, proxyFromEnv } = getYtDlpEnv();

  let cookiesPathToUse = cookiesFilePathFromEnv;
  let cookiesCleanup: (() => Promise<void>) | undefined;
  if (cookiesFilePathFromEnv) {
    const resolved = await copyCookiesFile(cookiesFilePathFromEnv);
    cookiesPathToUse = resolved.path;
    cookiesCleanup = resolved.cleanup;
  }

  // TikTok has no audio-only format: every format holds video and sound, so without the
  // last fallback yt-dlp stops with "Requested format is not available" (#63).
  // Facebook's plain sd/hd formats carry no codec fields, so bestaudio (needs vcodec none)
  // and [acodec!=none] (drops an unknown acodec) match nothing and yt-dlp stops with the same
  // error. Plain best keeps a format with unknown codecs, and yt-dlp reaches it only when the
  // earlier alternatives match nothing, so YouTube and TikTok keep their choice (#108).
  const audioFormat =
    (process.env.YT_DLP_AUDIO_FORMAT ?? '').trim() ||
    'bestaudio[abr<=192]/bestaudio/best*[acodec!=none]/best';
  const audioQualityNum = parseIntEnv('YT_DLP_AUDIO_QUALITY', 5);
  const audioQuality = audioQualityNum < 0 || audioQualityNum > 9 ? '5' : String(audioQualityNum);

  const baseArgs = [
    '-f',
    audioFormat,
    '--extract-audio',
    '--audio-format',
    'm4a',
    '--audio-quality',
    audioQuality,
    '--output',
    outputTemplate,
    '--no-playlist',
  ];
  const optionalArgs: string[] = [];
  const maxFilesize = process.env.YT_DLP_MAX_FILESIZE?.trim();
  if (maxFilesize) {
    optionalArgs.push('--max-filesize', maxFilesize);
  }
  const maxDuration = whisperMaxDurationSeconds();
  if (maxDuration > 0) {
    // yt-dlp skips a live stream or a longer video with exit code 0 and no file. `<=?`
    // lets a video of unknown length through (Instagram reels have no duration in the
    // JSON); its real length is measured on the downloaded audio below.
    // overWhisperCeiling in src/validation.ts makes the same test before this run (#88).
    // Change both together.
    optionalArgs.push('--match-filter', `!is_live & duration <=? ${maxDuration}`);
  }
  appendYtDlpEnvArgs(optionalArgs, {
    jsRuntimes,
    remoteComponents,
    cookiesFilePathFromEnv: cookiesPathToUse,
    proxyFromEnv,
  });
  appendYtDlpAudioArgs(optionalArgs);
  const args = [...baseArgs, ...optionalArgs, url];
  const baseName = outputBase.split(/[/\\]/).pop() ?? '';

  try {
    await logCookiesFileStatus(logger, cookiesFilePathFromEnv);
    const timeout = parseIntEnv('YT_DLP_AUDIO_TIMEOUT', parseIntEnv('YT_DLP_TIMEOUT', 60000));
    logger?.info('Downloading audio for Whisper');
    await execFileAsync('yt-dlp', args, {
      maxBuffer: 10 * 1024 * 1024,
      timeout,
    });
    await new Promise((resolve) => setTimeout(resolve, 100));

    const files = await readdir(tempDir);
    const audioFile = files.find(
      (f) =>
        f.startsWith(baseName) && (f.endsWith('.m4a') || f.endsWith('.webm') || f.endsWith('.mp3'))
    );
    if (audioFile) {
      // Off YouTube a rate limit covers the whole page (Instagram sends the client to its login
      // page, #128), so audio from the platform proves that it answers this server again. Most
      // Instagram posts have no caption track, and without this the hold would never clear and
      // would grow to an hour. YouTube limits its caption endpoint alone (ADR 002), so audio
      // proves nothing there.
      // ponytail: "every platform but YouTube" is a guess; add a platform when its caption
      // limit is shown to be separate from its pages.
      if (extractPlatformFromUrl(url) !== 'youtube') clearSubtitlesRateLimit(url);
      const audioPath = join(tempDir, audioFile);
      if (maxDuration > 0) {
        const duration = await probeDurationSeconds(audioPath, logger);
        if (!(Math.floor(duration) <= maxDuration)) {
          await unlink(audioPath).catch(() => {});
          // NaN (ffprobe failed) is not a length, so that answer stays stt_failed.
          if (Number.isFinite(duration)) noteMeasuredAudioSeconds(url, duration);
          logger?.info(
            { maxDuration, duration },
            'No audio for Whisper: video too long or of unknown length'
          );
          return null;
        }
      }
      return audioPath;
    }
    if (maxDuration > 0) {
      logger?.info({ maxDuration }, 'No audio for Whisper: video too long or of unknown length');
    } else {
      logger?.error({ tempDir }, 'Audio file not found after yt-dlp');
    }
    return null;
  } catch (error: unknown) {
    if (error instanceof HttpError) throw error;
    const err = error instanceof Error ? error : new Error(String(error));
    const execErr = isExecFileException(error) ? error : null;
    logger?.error(
      {
        error: maskProxyInLogText(err.message),
        ...(execErr && {
          stdout: execErr.stdout && maskProxyInLogText(String(execErr.stdout)),
          stderr: execErr.stderr && maskProxyInLogText(String(execErr.stderr)),
        }),
      },
      'Error downloading audio via yt-dlp'
    );
    // The last fallback downloads a whole video. When the video has no sound, the extraction
    // fails and yt-dlp leaves the video in the temp dir (#108).
    const leftovers = await readdir(tempDir).catch(() => [] as string[]);
    for (const f of leftovers) {
      if (f.startsWith(`${baseName}.`)) await unlink(join(tempDir, f)).catch(() => {});
    }
    // A platform or server failure is not "no subtitles" (#104). A 429 here does not start the
    // caption hold: ADR 002 covers caption downloads only. "Requested format is not available"
    // means that this video has no format the audio chain takes (#63, #108), not a broken
    // platform, so it does not count as `extractor` here. Node puts stderr in the message too.
    const ownLines = (text?: string) =>
      text
        ?.split('\n')
        .filter((l) => !/requested format is not available/i.test(l))
        .join('\n');
    const { message, stderr, signal } = collectExecFileErrorDetails(error);
    const reason = classifyYtDlpFailure({
      message: ownLines(message) ?? '',
      stderr: ownLines(stderr),
      signal,
    });
    if (YT_DLP_INFRA_REASONS.has(reason)) throw new YtDlpError(reason);
    return null;
  } finally {
    await cookiesCleanup?.();
  }
}

/** Supported output image formats for video frame capture. */
export type VideoFrameFormat = 'png' | 'jpeg';

export type CaptureVideoFrameOptions = {
  /** Output image format (default: jpeg) */
  format?: VideoFrameFormat;
  /** Max output width in pixels; the frame is never upscaled (default: 1280) */
  width?: number;
  /** JPEG quality for ffmpeg -q:v, 2 (best) to 31 (worst); ignored for png (default: 4) */
  quality?: number;
};

export type CaptureVideoFrameOutcome =
  | { ok: true; videoId: string; data: Buffer; mimeType: 'image/jpeg' | 'image/png' }
  | {
      ok: false;
      reason: 'timestamp_beyond_duration';
      videoId: string;
      durationSeconds: number;
    }
  | { ok: false; reason: 'capture_failed'; videoId: string; details: ExecFileErrorDetails };

type VideoStreamInfo = {
  videoId: string | null;
  durationSeconds: number | null;
  /** format_id, protocol, ext and vcodec of the chosen format, for a log line only (#90). */
  streamFormat: Record<string, unknown> | null;
  streamUrls: string[];
};

/**
 * Prefers an H.264 video stream no wider than the requested frame. The next choices take a
 * stream that is not HLS: first mp4, then any. The last choices are the old ones.
 *
 * yt-dlp ranks VP9 and AV1 above H.264, and YouTube marks its HLS VP9 formats (602 to 628)
 * as mp4. So the old first choice, mp4 alone, took format 605 over the H.264 format 230 of
 * the same size. The ffmpeg of the image (5.1.9) has the VP9 and AV1 decoders, but it finds
 * no video stream in HLS VP9: the direct read fails, and the clip of the section download is
 * a 262-byte mp4 without a stream (run in the image, 2026-11-12). H.264 over HLS gave a frame
 * in the same run. In the first 11.5 hours of 1.5.32, 7 of 13 failed captures were HLS VP9
 * on YouTube, and none was H.264 (#116).
 *
 * Four more failures were AV1 on Bilibili. Their cause is not known: no run reproduced them.
 */
function buildFrameFormatSelector(width: number): string {
  const fits = `bv*[width<=?${width}]`;
  const notHls = `${fits}[protocol!*=m3u8]`;
  return `${fits}[vcodec~='^(avc|h264)']/${notHls}[ext=mp4]/${notHls}/${fits}/bv*/b`;
}

/** ffmpeg scale filter: cap width without upscaling, keep height even (comma escaped for filtergraph). */
function buildFrameScaleFilter(width: number): string {
  return `scale=min(iw\\,${width}):-2`;
}

function getFrameCaptureTimeout(): number {
  return parseIntEnv('YT_DLP_FRAME_TIMEOUT', parseIntEnv('YT_DLP_TIMEOUT', 60000));
}

/**
 * Reads the format line of the stream lookup (#90). A line that does not parse gives null
 * and never fails the lookup. yt-dlp prints NA when it knows none of the four fields.
 */
function parseStreamFormat(line: string | undefined): Record<string, unknown> | null {
  try {
    const { format_id, protocol, ext, vcodec } = JSON.parse(line ?? '') as Record<string, unknown>;
    return { format_id, protocol, ext, vcodec };
  } catch {
    return null;
  }
}

/**
 * Fetches the video id, the duration, the chosen format and the direct stream URLs in one
 * yt-dlp call (one --print each, in that order).
 */
async function fetchVideoStreamInfo(
  url: string,
  formatSelector: string,
  envArgs: string[],
  deadline: number | undefined,
  logger?: FastifyBaseLogger
): Promise<VideoStreamInfo | null> {
  const args = [
    '-f',
    formatSelector,
    '--skip-download',
    '--no-playlist',
    '--print',
    'id',
    '--print',
    'duration',
    // The chosen format as one JSON line (#90). JSON quotes each value, so no value can break
    // the line. Keep the braces free of spaces: with a space, yt-dlp 2026.03.13 printed NA
    // (offline run on a local info file, 2026-10-30).
    '--print',
    '%(.{format_id,protocol,ext,vcodec})j',
    '--print',
    'urls',
    ...envArgs,
    url,
  ];
  try {
    const { stdout, stderr } = await execFileAsync('yt-dlp', args, {
      maxBuffer: 10 * 1024 * 1024,
      deadline,
    });
    if (stderr) logger?.debug({ stderr }, 'yt-dlp stderr');

    const lines = stdout
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l.length > 0);
    if (lines.length < 2) {
      return null;
    }
    const [idLine, durationLine, ...rest] = lines;
    const duration = Number.parseFloat(durationLine);
    return {
      videoId: idLine && idLine !== 'NA' ? idLine : null,
      durationSeconds: Number.isFinite(duration) ? duration : null,
      // A JSON line never passes the URL filter, and a URL never parses as JSON. So a missing
      // format line costs only the format, never a stream URL.
      streamFormat: parseStreamFormat(rest[0]),
      streamUrls: rest.filter((l) => /^https?:\/\//i.test(l)),
    };
  } catch (error: unknown) {
    const details = collectExecFileErrorDetails(error);
    logger?.warn(execDetailsToLogFields(details), 'Failed to fetch stream info for frame capture');
    rethrowKnown(error, details);
    return null;
  }
}

// In the week to 2026-10-29, 87% of about 7,800 frame calls were for a video that the server
// looked up in the previous 10 minutes. Eight videos got 42% of the frame calls. For seven of
// them, the median gap between two frames was 0.4 to 0.7 s. A lookup is one yt-dlp run of
// about 2.9 s, and its stream URLs stay valid for hours. See ADR 007.
const STREAM_LOOKUP_TTL_MS = 5 * 60_000;

/**
 * Stream lookups by format selector and URL. Calls that come while a lookup runs share it.
 * They live in process memory only: the stream URLs are signed for the address of this
 * server, so they never go to Redis.
 *
 * ponytail: the map has no size cap and no timer. An expired entry leaves at the next miss.
 * The ceiling is the lookups of the last 5 minutes. With the default cap of 4 processes and
 * about 2.9 s for each lookup, that is at most about 400 entries. If memory use shows a
 * need, add a size cap.
 */
const streamLookups = new Map<string, { expires: number; info: Promise<VideoStreamInfo | null> }>();

/** Drops a lookup only while the map still holds it, so a late failure never drops a newer one. */
function dropStreamLookup(key: string, info: Promise<VideoStreamInfo | null>): void {
  if (streamLookups.get(key)?.info === info) streamLookups.delete(key);
}

/**
 * Gives the lookup of the key from the last 5 minutes, or runs a new one.
 *
 * ponytail: a waiting call has no timer of its own. The budget of the call that started the
 * lookup bounds the wait. With a budget of 0, a stalled lookup holds its waiters until it
 * ends, and new calls join it for the full 5 minutes. If stalls show up with a budget of 0,
 * give each waiter its own timer.
 */
function lookupStreamInfo(
  key: string,
  run: () => Promise<VideoStreamInfo | null>
): Promise<VideoStreamInfo | null> {
  const now = Date.now();
  const kept = streamLookups.get(key);
  if (kept && now < kept.expires) {
    recordCacheHit('stream');
    return kept.info;
  }
  recordCacheMiss('stream');
  for (const [k, entry] of streamLookups) {
    if (entry.expires <= now) streamLookups.delete(k);
  }
  const info = run();
  streamLookups.set(key, { expires: now + STREAM_LOOKUP_TTL_MS, info });
  // The map keeps no failed lookup. captureVideoFrame drops a lookup that gave no frame.
  void info.catch(() => dropStreamLookup(key, info));
  return info;
}

/** Empties the stream lookups. Exported for tests. */
export function resetStreamLookupsForTests(): void {
  streamLookups.clear();
}

/** The number of stream lookups in the map. Exported for tests. */
export function streamLookupCountForTests(): number {
  return streamLookups.size;
}

async function runFfmpegFrameCapture(opts: {
  input: string;
  /** Seek position in the input; omit to take the first frame */
  seekSeconds?: number;
  width: number;
  format: VideoFrameFormat;
  quality: number;
  outputPath: string;
  proxy?: string;
  deadline: number | undefined;
}): Promise<void> {
  // A stalled read of the stream gives up after 15 s instead of holding the process.
  const args: string[] = ['-hide_banner', '-loglevel', 'error', '-rw_timeout', '15000000'];
  if (opts.proxy) {
    args.push('-http_proxy', opts.proxy);
  }
  if (opts.seekSeconds !== undefined) {
    args.push('-ss', String(opts.seekSeconds));
  }
  args.push('-i', opts.input, '-frames:v', '1', '-vf', buildFrameScaleFilter(opts.width));
  if (opts.format === 'jpeg') {
    args.push('-q:v', String(opts.quality));
  }
  args.push('-y', opts.outputPath);
  await execFileAsync('ffmpeg', args, {
    maxBuffer: 10 * 1024 * 1024,
    deadline: opts.deadline,
    // ffmpeg acts on SIGTERM between packets, so one blocked in a network read ignored
    // the timeout for 4–20 minutes (prod, 2026-09-24).
    killSignal: 'SIGKILL',
  });
}

/** Reads a captured frame file and removes it; null when missing or empty. */
async function readFrameFile(path: string): Promise<Buffer | null> {
  try {
    const data = await readFile(path);
    await unlink(path).catch(() => {});
    return data.length > 0 ? data : null;
  } catch {
    return null;
  }
}

/**
 * Fallback: downloads a short re-encoded section starting exactly at the timestamp
 * (--force-keyframes-at-cuts), so the first frame of the clip is the requested frame.
 * Returns the clip path; caller must unlink it.
 */
async function downloadVideoSection(
  url: string,
  timestampSeconds: number,
  formatSelector: string,
  envArgs: string[],
  deadline: number | undefined,
  logger?: FastifyBaseLogger
): Promise<string | null> {
  const tempDir = tmpdir();
  // Calls that wait on one stream lookup resume together. If their direct reads fail, they can
  // start this download in the same millisecond. On TikTok and Bilibili, each direct read fails
  // with 403 (605 frame calls in the week to 2026-10-29).
  const outputBase = join(tempDir, uniqueTempName('frame_clip'));
  const args = [
    '-f',
    formatSelector,
    '--download-sections',
    `*${timestampSeconds}-${timestampSeconds + 2}`,
    '--force-keyframes-at-cuts',
    // yt-dlp cuts the section with its own ffmpeg, which outlives a yt-dlp killed by the
    // timeout; this ends that ffmpeg's stalled read too.
    '--downloader-args',
    'ffmpeg_i:-rw_timeout 15000000',
    '--output',
    `${outputBase}.%(ext)s`,
    '--no-playlist',
    ...envArgs,
    url,
  ];
  let refusal: YtDlpError | undefined;
  try {
    await execFileAsync('yt-dlp', args, {
      maxBuffer: 10 * 1024 * 1024,
      deadline,
    });
  } catch (error: unknown) {
    const details = collectExecFileErrorDetails(error);
    logger?.error(execDetailsToLogFields(details), 'Error downloading video section for frame');
    rethrowInfra(error);
    // A call that reuses a stream lookup runs no lookup of its own. So only this run can say
    // that the video became private, was removed or is blocked.
    if (details.reason && details.reason !== 'unknown') refusal = new YtDlpError(details.reason);
    // The clip may still exist despite the error; fall through to the file search.
  }

  const { readdir } = await import('node:fs/promises');
  const baseName = outputBase.split(/[/\\]/).pop() ?? '';
  let clip: string | undefined;
  try {
    clip = (await readdir(tempDir)).find((f) => f.startsWith(baseName));
  } catch {
    // A failed search is the same as no clip.
  }
  if (clip) return join(tempDir, clip);
  if (refusal) throw refusal;
  return null;
}

/**
 * Captures a single frame from a video at the given timestamp.
 * Fast path: yt-dlp resolves a direct stream URL and ffmpeg seeks over HTTP.
 * Fallback: yt-dlp downloads a ~2s section and ffmpeg takes its first frame.
 * A call reuses the lookup of the same URL and width for 5 minutes (lookupStreamInfo).
 * @param url - Video URL (any supported platform)
 * @param timestampSeconds - Frame position from the start of the video
 */
export async function captureVideoFrame(
  url: string,
  timestampSeconds: number,
  options: CaptureVideoFrameOptions = {},
  logger?: FastifyBaseLogger
): Promise<CaptureVideoFrameOutcome> {
  const format: VideoFrameFormat = options.format ?? 'jpeg';
  const width = options.width ?? 1280;
  const quality = options.quality ?? 4;
  const mimeType = format === 'png' ? 'image/png' : 'image/jpeg';
  const outputPath = join(
    tmpdir(),
    `${uniqueTempName('frame')}.${format === 'png' ? 'png' : 'jpg'}`
  );
  const formatSelector = buildFrameFormatSelector(width);
  const lookupKey = JSON.stringify([formatSelector, url]);
  // One budget for the whole call, not one per process: the lookup, the direct reads, the
  // section download and the clip read each used to get all of it. 0 means no limit.
  const budget = getFrameCaptureTimeout();
  const deadline = budget > 0 ? Date.now() + budget : undefined;

  const { jsRuntimes, remoteComponents, cookiesFilePathFromEnv, proxyFromEnv } = getYtDlpEnv();
  // A lookup hit whose direct read gives a frame runs no yt-dlp, so it makes no cookies copy.
  // Any other call makes one copy for its yt-dlp runs, and `finally` deletes it (ADR 004).
  let cookiesCleanup: (() => Promise<void>) | undefined;
  let envArgsReady: Promise<string[]> | undefined;
  const getEnvArgs = () =>
    (envArgsReady ??= (async () => {
      let cookiesPathToUse = cookiesFilePathFromEnv;
      if (cookiesFilePathFromEnv) {
        const resolved = await copyCookiesFile(cookiesFilePathFromEnv);
        cookiesPathToUse = resolved.path;
        cookiesCleanup = resolved.cleanup;
      }
      const envArgs: string[] = [];
      appendYtDlpEnvArgs(envArgs, {
        jsRuntimes,
        remoteComponents,
        cookiesFilePathFromEnv: cookiesPathToUse,
        proxyFromEnv,
      });
      return envArgs;
    })());

  let clipPath: string | null = null;
  try {
    await logCookiesFileStatus(logger, cookiesFilePathFromEnv);
    logger?.info({ timestampSeconds, format, width }, 'Capturing video frame');

    const lookup = lookupStreamInfo(lookupKey, async () =>
      fetchVideoStreamInfo(url, formatSelector, await getEnvArgs(), deadline, logger)
    );
    const streamInfo = await lookup;
    const videoId = streamInfo?.videoId ?? extractYouTubeVideoId(url) ?? 'unknown';

    if (
      streamInfo?.durationSeconds != null &&
      streamInfo.durationSeconds > 0 &&
      timestampSeconds > streamInfo.durationSeconds
    ) {
      return {
        ok: false,
        reason: 'timestamp_beyond_duration',
        videoId,
        durationSeconds: streamInfo.durationSeconds,
      };
    }

    let lastError: unknown = null;

    for (const streamUrl of streamInfo?.streamUrls.slice(0, 2) ?? []) {
      try {
        await runFfmpegFrameCapture({
          input: streamUrl,
          seekSeconds: timestampSeconds,
          width,
          format,
          quality,
          outputPath,
          proxy: proxyFromEnv,
          deadline,
        });
        const data = await readFrameFile(outputPath);
        if (data) {
          return { ok: true, videoId, data, mimeType };
        }
      } catch (error: unknown) {
        // A read refused before ffmpeg starts (busy, or no budget left) says nothing about the
        // stream URLs, so the lookup stays. The answer "beyond the duration" above keeps it too.
        if (error instanceof HttpError) throw error;
        lastError = error;
        logger?.warn(
          { error: maskFfmpegLogText(error instanceof Error ? error.message : String(error)) },
          'Direct stream frame capture failed, trying section download fallback'
        );
      }
    }

    // No stream of this lookup gave a frame, or it had none. A reused lookup can hold URLs
    // that stopped working, so the next call looks the video up again. This call takes the
    // section download as before and runs no second lookup.
    dropStreamLookup(lookupKey, lookup);
    clipPath = await downloadVideoSection(
      url,
      timestampSeconds,
      formatSelector,
      await getEnvArgs(),
      deadline,
      logger
    );
    if (clipPath) {
      try {
        await runFfmpegFrameCapture({
          input: clipPath,
          width,
          format,
          quality,
          outputPath,
          deadline,
        });
        const data = await readFrameFile(outputPath);
        if (data) {
          return { ok: true, videoId, data, mimeType };
        }
      } catch (error: unknown) {
        if (error instanceof HttpError) throw error;
        lastError = error;
      }
    }

    // The clip read has no next stage to notice that the budget ran out while it ran.
    if (deadline !== undefined && Date.now() >= deadline) throw new YtDlpError('timeout');
    // In the week to 2026-10-29, 240 frame calls on YouTube ended with "Output file #0 does
    // not contain any stream". No line said which format the server chose (#90).
    // Never log a stream URL. Log only the number of URLs. A stream URL holds a signature and
    // the IP address of the server.
    const clip = clipPath
      ? {
          ext: extname(clipPath).slice(1),
          bytes: (await stat(clipPath).catch(() => null))?.size ?? null,
        }
      : null;
    logger?.warn(
      {
        streamFormat: streamInfo?.streamFormat ?? null,
        streamUrlCount: streamInfo?.streamUrls.length ?? 0,
        clip,
      },
      'Frame capture produced no image'
    );
    const details = collectExecFileErrorDetails(
      lastError ??
        new Error(
          'No frame produced (timestamp may be beyond the end of the video or the stream is not seekable).'
        )
    );
    logger?.error(
      Object.fromEntries(
        Object.entries(execDetailsToLogFields(details)).map(([key, value]) => [
          key,
          typeof value === 'string' ? maskFfmpegLogText(value) : value,
        ])
      ),
      'Error capturing video frame'
    );
    return { ok: false, reason: 'capture_failed', videoId, details };
  } finally {
    await cookiesCleanup?.();
    await unlink(outputPath).catch(() => {});
    if (clipPath) {
      await unlink(clipPath).catch(() => {});
    }
  }
}

/**
 * Reads image width from PNG IHDR or JPEG SOF header bytes.
 * Returns null when the buffer is not a recognizable PNG/JPEG.
 */
export function getImageWidth(data: Buffer): number | null {
  // PNG: 8-byte signature, then IHDR chunk: length(4) "IHDR"(4) width(4) height(4)
  if (data.length >= 24 && data.readUInt32BE(0) === 0x89504e47) {
    if (data.readUInt32BE(12) !== 0x49484452) {
      return null;
    }
    return data.readUInt32BE(16);
  }
  // JPEG: scan segments for SOF0-SOF15 (0xC4 DHT, 0xC8 JPG, 0xCC DAC are not frame headers)
  if (data.length >= 4 && data[0] === 0xff && data[1] === 0xd8) {
    let offset = 2;
    while (offset + 9 <= data.length) {
      if (data[offset] !== 0xff) {
        return null;
      }
      const marker = data[offset + 1];
      if (
        marker >= 0xc0 &&
        marker <= 0xcf &&
        marker !== 0xc4 &&
        marker !== 0xc8 &&
        marker !== 0xcc
      ) {
        // SOF segment: length(2) precision(1) height(2) width(2)
        return data.readUInt16BE(offset + 7);
      }
      const segmentLength = data.readUInt16BE(offset + 2);
      if (segmentLength < 2) {
        return null;
      }
      offset += 2 + segmentLength;
    }
  }
  return null;
}

function hasSubtitleExtension(file: string): boolean {
  return SUB_EXTENSIONS.some((ext) => file.endsWith(ext));
}

/**
 * Finds subtitle file in the specified directory
 * yt-dlp creates files in format: baseName.language.ext (e.g. baseName.auto.en.srt)
 * @param format - preferred format; when set, looks for that extension first
 * @param logger - Fastify logger instance for structured logging
 *
 * Exported for testing.
 */
export async function findSubtitleFile(
  basePath: string,
  searchDir?: string,
  format?: SubtitleFormat,
  logger?: FastifyBaseLogger
): Promise<string | null> {
  const { readdir } = await import('node:fs/promises');
  const { dirname, basename } = await import('node:path');

  try {
    const dir = searchDir || dirname(basePath);
    const baseName = basename(basePath);
    const files = await readdir(dir);
    const extOrder = format
      ? [`.${format}`, ...SUB_EXTENSIONS.filter((e) => e !== `.${format}`)]
      : SUB_EXTENSIONS;

    logger?.debug(
      {
        dir,
        baseName,
        subtitleFiles: files.filter(hasSubtitleExtension),
      },
      'Searching for subtitle file'
    );

    const candidateFiles = files.filter(
      (file) => file.startsWith(baseName) && hasSubtitleExtension(file)
    );
    const subtitleFile =
      candidateFiles.find((file) => extOrder.some((ext) => file.endsWith(ext))) ??
      candidateFiles[0];

    let resultPath: string | null = subtitleFile ? join(dir, subtitleFile) : null;
    if (!resultPath) {
      const alternativeFile = files.find(
        (file) => hasSubtitleExtension(file) && file.includes(baseName)
      );
      if (alternativeFile) {
        resultPath = join(dir, alternativeFile);
      }
    }

    logger?.debug({ baseName, dir, found: resultPath }, 'Subtitle file search result');

    return resultPath;
  } catch (error) {
    logger?.error({ error, basePath }, 'Error finding subtitle file');
    return null;
  }
}

// Exported for testing.
export function getYtDlpEnv() {
  return {
    jsRuntimes: process.env.YT_DLP_JS_RUNTIMES?.trim(),
    remoteComponents: process.env.YT_DLP_REMOTE_COMPONENTS?.trim() || 'ejs:github',
    cookiesFilePathFromEnv: process.env.COOKIES_FILE_PATH?.trim(),
    proxyFromEnv: process.env.YT_DLP_PROXY?.trim() || undefined,
  };
}

async function logCookiesFileStatus(
  logger: FastifyBaseLogger | undefined,
  cookiesFilePathFromEnv: string | undefined
) {
  if (!logger || !cookiesFilePathFromEnv) return;

  try {
    const stats = await stat(cookiesFilePathFromEnv);
    logger.info(
      {
        cookiesFilePath: cookiesFilePathFromEnv,
        cookiesFileExists: true,
        cookiesFileSize: stats.size,
      },
      'yt-dlp cookies file status'
    );
  } catch (error) {
    logger.warn(
      {
        cookiesFilePath: cookiesFilePathFromEnv,
        error: error instanceof Error ? error.message : String(error),
      },
      'yt-dlp cookies file not accessible'
    );
  }
}

/**
 * Gives one yt-dlp run its own copy of the cookies file. yt-dlp rewrites the file it is
 * given when it exits, truncating it first, so a run killed during that write left the
 * shared file empty and every later run refused it (prod, 2026-09-24). A copy also works
 * when the original is mounted read-only. Exported for testing.
 */
export async function copyCookiesFile(
  originalPath: string
): Promise<{ path: string; cleanup: () => Promise<void> }> {
  const tempPath = join(tmpdir(), `${uniqueTempName('cookies')}.txt`);
  // 0600: a cookies file is a signed-in session, and tmpdir may be shared.
  await writeFile(tempPath, await readFile(originalPath), { mode: 0o600 });
  return {
    path: tempPath,
    cleanup: async () => {
      await unlink(tempPath).catch(() => {});
    },
  };
}

/**
 * Appends yt-dlp env/options args to the given array.
 * Callers should build final args as: [...baseArgs, ...optionalArgs, url].
 *
 * @param out - Array to push options into (inserted before URL in final args)
 */
export type AppendYtDlpEnvArgsOptions = {
  /** When false, omit --no-progress and --quiet (e.g. verbose diagnostic replay). Default true. */
  quiet?: boolean;
  /** When true, ignore YT_DLP_NO_WARNINGS: the metadata run reads the warnings (rethrowRefusalWarning). */
  keepWarnings?: boolean;
};

/**
 * The yt-dlp extractors that a run may load: the families of the 11 supported platforms
 * (`--use-extractors`, ADR 009). yt-dlp matches each
 * comma-separated regex against the whole extractor name, without case. `vm.tiktok` is the
 * TikTok short-link extractor, whose name does not start with its family.
 */
export const SUPPORTED_EXTRACTORS =
  '(?:youtube|twitter|instagram|tiktok|twitch|vimeo|facebook|bilibili|vk|dailymotion|reddit).*,vm\\.tiktok';

// Exported for testing.
export function appendYtDlpEnvArgs(
  out: string[],
  env: {
    jsRuntimes?: string;
    remoteComponents?: string;
    cookiesFilePathFromEnv?: string;
    proxyFromEnv?: string;
  },
  opts?: AppendYtDlpEnvArgsOptions
) {
  if (opts?.quiet !== false) {
    out.push('--no-progress', '--quiet');
  }

  if (process.env.YT_DLP_NO_WARNINGS === '1' && !opts?.keepWarnings) {
    out.push('--no-warnings');
  }

  if (env.cookiesFilePathFromEnv) {
    out.push('--cookies', env.cookiesFilePathFromEnv);
  }

  if (env.proxyFromEnv) {
    out.push('--proxy', env.proxyFromEnv);
  }

  if (env.jsRuntimes) {
    out.push('--js-runtimes', env.jsRuntimes);
  }

  if (env.remoteComponents) {
    out.push('--remote-components', env.remoteComponents);
  }

  const retries = process.env.YT_DLP_RETRIES?.trim();
  if (retries) {
    out.push('-R', retries);
  }

  const retrySleep = process.env.YT_DLP_RETRY_SLEEP?.trim();
  if (retrySleep) {
    out.push('--retry-sleep', retrySleep);
  }

  const sleepRequests = process.env.YT_DLP_SLEEP_REQUESTS?.trim();
  if (sleepRequests) {
    out.push('--sleep-requests', sleepRequests);
  }

  const sleepInterval = process.env.YT_DLP_SLEEP_INTERVAL?.trim();
  if (sleepInterval) {
    out.push('--sleep-interval', sleepInterval);
  }

  const maxSleepInterval = process.env.YT_DLP_MAX_SLEEP_INTERVAL?.trim();
  if (maxSleepInterval) {
    out.push('--max-sleep-interval', maxSleepInterval);
  }

  const sleepSubtitles = process.env.YT_DLP_SLEEP_SUBTITLES?.trim();
  if (sleepSubtitles) {
    out.push('--sleep-subtitles', sleepSubtitles);
  }

  const extraArgs = process.env.YT_DLP_EXTRA_ARGS?.trim();
  if (extraArgs) {
    const parts = extraArgs.split(/\s+/).filter((p) => p.length > 0);
    out.push(...parts);
  }

  // Last on purpose: yt-dlp takes the last --use-extractors, so YT_DLP_EXTRA_ARGS cannot widen it.
  out.push('--use-extractors', SUPPORTED_EXTRACTORS);
}

/**
 * Appends audio-specific yt-dlp args from env (for Whisper fallback).
 * Callers should build final args as: [...baseArgs, ...optionalArgs, url].
 * Exported for testing.
 */
export function appendYtDlpAudioArgs(out: string[]) {
  const frags = process.env.YT_DLP_AUDIO_CONCURRENT_FRAGMENTS?.trim();
  if (frags) {
    out.push('-N', frags);
  }
  const limitRate = process.env.YT_DLP_AUDIO_LIMIT_RATE?.trim();
  if (limitRate) {
    out.push('-r', limitRate);
  }
  const throttledRate = process.env.YT_DLP_AUDIO_THROTTLED_RATE?.trim();
  if (throttledRate) {
    out.push('--throttled-rate', throttledRate);
  }
  const retries = process.env.YT_DLP_AUDIO_RETRIES?.trim();
  if (retries) {
    out.push('-R', retries);
  }
  const fragmentRetries = process.env.YT_DLP_AUDIO_FRAGMENT_RETRIES?.trim();
  if (fragmentRetries) {
    out.push('--fragment-retries', fragmentRetries);
  }
  const retrySleep = process.env.YT_DLP_AUDIO_RETRY_SLEEP?.trim();
  if (retrySleep) {
    out.push('--retry-sleep', retrySleep);
  }
  const bufferSize = process.env.YT_DLP_AUDIO_BUFFER_SIZE?.trim();
  if (bufferSize) {
    out.push('--buffer-size', bufferSize);
  }
  const httpChunkSize = process.env.YT_DLP_AUDIO_HTTP_CHUNK_SIZE?.trim();
  if (httpChunkSize) {
    out.push('--http-chunk-size', httpChunkSize);
  }
  const downloader = process.env.YT_DLP_AUDIO_DOWNLOADER?.trim();
  if (downloader) {
    out.push('--downloader', downloader);
  }
  const downloaderArgs = process.env.YT_DLP_AUDIO_DOWNLOADER_ARGS?.trim();
  if (downloaderArgs) {
    out.push('--downloader-args', downloaderArgs);
  }
}

/**
 * Appends subtitle-specific yt-dlp args from env (encoding).
 * Callers should build final args as: [...baseArgs, ...optionalArgs, url].
 */
export function appendYtDlpSubtitleArgs(out: string[]) {
  const encoding = process.env.YT_DLP_ENCODING?.trim();
  if (encoding) {
    out.push('--encoding', encoding);
  }
}

export type SearchVideoResult = {
  videoId: string;
  title: string | null;
  url: string | null;
  duration: number | null;
  uploader: string | null;
  viewCount: number | null;
  thumbnail: string | null;
};

type YtDlpSearchEntry = {
  id?: string;
  title?: string;
  url?: string;
  webpage_url?: string;
  duration?: number;
  uploader?: string;
  view_count?: number;
  thumbnail?: string;
};

type YtDlpSearchResponse = {
  entries?: YtDlpSearchEntry[];
};

/** Options for searchVideos: offset for pagination, date filters, match filter. */
export type SearchVideosOptions = {
  offset?: number;
  /** yt-dlp --dateafter, e.g. "now-1week" or "20231201" */
  dateAfter?: string;
  /** yt-dlp --datebefore, e.g. "now-1year" or "20241201" */
  dateBefore?: string;
  /** yt-dlp --date, exact date e.g. "20231215" or "today-2weeks" */
  date?: string;
  /** yt-dlp --match-filter, e.g. "!is_live" or "duration < 3600 & like_count > 100" */
  matchFilter?: string;
};

function appendSearchOptionsArgs(args: string[], options?: SearchVideosOptions): void {
  if (options?.dateAfter) args.push('--dateafter', options.dateAfter);
  if (options?.dateBefore) args.push('--datebefore', options.dateBefore);
  if (options?.date) args.push('--date', options.date);
  if (options?.matchFilter) args.push('--match-filter', options.matchFilter);
  const ageLimit = process.env.YT_DLP_AGE_LIMIT?.trim();
  if (ageLimit) args.push('--age-limit', ageLimit);
}

function parseSearchResponse(
  trimmed: string,
  logger?: FastifyBaseLogger
): YtDlpSearchResponse | null {
  try {
    return JSON.parse(trimmed) as YtDlpSearchResponse;
  } catch (parseError) {
    logger?.error(
      {
        error: parseError instanceof Error ? parseError.message : String(parseError),
        stdoutPreview: trimmed.slice(0, 200),
      },
      'Error parsing yt-dlp search JSON output'
    );
    return null;
  }
}

function mapSearchEntryToResult(e: YtDlpSearchEntry): SearchVideoResult {
  return {
    videoId: e.id ?? '',
    title: e.title ?? null,
    url: e.webpage_url ?? e.url ?? null,
    duration: typeof e.duration === 'number' ? e.duration : null,
    uploader: e.uploader ?? null,
    viewCount: typeof e.view_count === 'number' ? e.view_count : null,
    thumbnail: e.thumbnail ?? (e.id ? `https://i.ytimg.com/vi/${e.id}/hqdefault.jpg` : null),
  };
}

/**
 * Searches for videos on YouTube using yt-dlp (ytsearch).
 * @param query - Search query
 * @param limit - Max number of results to return (1-50, default 10)
 * @param logger - Fastify logger instance for structured logging
 * @param options - Optional offset (pagination), dateAfter, dateBefore, date, matchFilter
 * @returns Array of search results or null on error
 */
export async function searchVideos(
  query: string,
  limit: number = 10,
  logger?: FastifyBaseLogger,
  options?: SearchVideosOptions
): Promise<SearchVideoResult[] | null> {
  const sanitizedLimit = Math.min(Math.max(limit, 1), 50);
  const offset = Math.max(0, options?.offset ?? 0);
  const requestCount = Math.min(50, sanitizedLimit + offset);
  const searchUrl = `ytsearch${requestCount}:${query}`;
  const { jsRuntimes, remoteComponents, cookiesFilePathFromEnv, proxyFromEnv } = getYtDlpEnv();

  let cookiesPathToUse = cookiesFilePathFromEnv;
  let cookiesCleanup: (() => Promise<void>) | undefined;
  if (cookiesFilePathFromEnv) {
    const resolved = await copyCookiesFile(cookiesFilePathFromEnv);
    cookiesPathToUse = resolved.path;
    cookiesCleanup = resolved.cleanup;
  }

  const baseArgs = ['--flat-playlist', '--dump-single-json', '--skip-download'];
  const optionalArgs: string[] = [];
  appendSearchOptionsArgs(optionalArgs, options);
  appendYtDlpEnvArgs(optionalArgs, {
    jsRuntimes,
    remoteComponents,
    cookiesFilePathFromEnv: cookiesPathToUse,
    proxyFromEnv,
  });
  const args = [...baseArgs, ...optionalArgs, searchUrl];

  try {
    await logCookiesFileStatus(logger, cookiesFilePathFromEnv);
    const timeout = parseIntEnv('YT_DLP_TIMEOUT', 60000);
    logger?.info(
      {
        query,
        limit: sanitizedLimit,
        offset,
        dateAfter: options?.dateAfter,
        dateBefore: options?.dateBefore,
        date: options?.date,
        matchFilter: options?.matchFilter,
      },
      'Searching videos via yt-dlp'
    );
    const { stdout, stderr } = await execFileAsync('yt-dlp', args, {
      maxBuffer: 10 * 1024 * 1024,
      timeout,
    });
    if (stderr) {
      logger?.debug({ stderr }, 'yt-dlp stderr');
    }

    const trimmed = stdout.trim();
    if (!trimmed) return [];

    const data = parseSearchResponse(trimmed, logger);
    if (!data) return null;

    const entries = Array.isArray(data.entries) ? data.entries : [];
    const all = entries.filter((e): e is YtDlpSearchEntry => e != null).map(mapSearchEntryToResult);
    return all.slice(offset, offset + sanitizedLimit);
  } catch (error: unknown) {
    logger?.error(
      execDetailsToLogFields(collectExecFileErrorDetails(error)),
      'Error searching videos via yt-dlp'
    );
    rethrowInfra(error);
    return null;
  } finally {
    await cookiesCleanup?.();
  }
}

/** One metadata run. `extraArgs` go after the env args, so yt-dlp takes them over those. */
export async function fetchYtDlpJson(
  url: string,
  logger?: FastifyBaseLogger,
  extraArgs: string[] = []
): Promise<YtDlpVideoInfo | null> {
  const { jsRuntimes, remoteComponents, cookiesFilePathFromEnv } = getYtDlpEnv();

  let cookiesPathToUse = cookiesFilePathFromEnv;
  let cookiesCleanup: (() => Promise<void>) | undefined;
  if (cookiesFilePathFromEnv) {
    const resolved = await copyCookiesFile(cookiesFilePathFromEnv);
    cookiesPathToUse = resolved.path;
    cookiesCleanup = resolved.cleanup;
  }

  const baseArgs = ['--dump-single-json', '--skip-download', '--no-playlist'];
  const optionalArgs: string[] = [];
  if (process.env.YT_DLP_IGNORE_NO_FORMATS !== '0') {
    optionalArgs.push('--ignore-no-formats-error');
  }
  // With --ignore-no-formats-error a refusal is only a warning, so --no-warnings would hide it.
  appendYtDlpEnvArgs(
    optionalArgs,
    { jsRuntimes, remoteComponents, cookiesFilePathFromEnv: cookiesPathToUse },
    { keepWarnings: true }
  );
  const args = [...baseArgs, ...optionalArgs, ...extraArgs, url];

  try {
    await logCookiesFileStatus(logger, cookiesFilePathFromEnv);
    const timeout = parseIntEnv('YT_DLP_TIMEOUT', 60000);
    const { stdout, stderr } = await execFileAsync('yt-dlp', args, {
      // A dubbed video lists every auto-caption language once per audio track: 21 tracks
      // made 11.7 MB of JSON for one 17-minute video, past the 10 MB this used to allow.
      maxBuffer: 50 * 1024 * 1024,
      timeout,
    });
    if (stderr) {
      logger?.debug({ stderr }, 'yt-dlp stderr');
    }
    if (stdout.length > 10 * 1024 * 1024) {
      logger?.info({ length: stdout.length }, 'Large yt-dlp JSON');
    }

    const trimmed = stdout.trim();
    if (!trimmed) {
      return null;
    }

    try {
      const data = JSON.parse(trimmed) as YtDlpVideoInfo;
      rethrowRefusalWarning(data, stderr);
      // yt-dlp names the player here. The caller gets the page that it asked for (ADR 011).
      if (toYtDlpUrl(url) !== url) data.webpage_url = url;
      return data;
    } catch (parseError) {
      if (parseError instanceof HttpError) throw parseError;
      logger?.error(
        {
          error: parseError instanceof Error ? parseError.message : String(parseError),
          stdoutPreview: trimmed.slice(0, 200),
        },
        'Error parsing yt-dlp JSON output'
      );
      return null;
    }
  } catch (error: unknown) {
    const details = collectExecFileErrorDetails(error);
    logger?.error(execDetailsToLogFields(details), 'Error fetching video info via yt-dlp');
    rethrowKnown(error, details);
    return null;
  } finally {
    await cookiesCleanup?.();
  }
}

/**
 * Detects subtitle format by content
 * @param content - subtitle file content
 * @returns detected format: srt, vtt, ass, or lrc
 */
export function detectSubtitleFormat(content: string): SubtitleFormat {
  const trimmed = content.trim();
  if (trimmed.startsWith('WEBVTT')) return 'vtt';
  if (/^\[Script Info\]|^\[V4\+ Styles\]|^\[Events\]/m.test(trimmed)) return 'ass';
  if (/^\[\d{1,2}:\d{2}(?:\.\d{2,3})?\]/m.test(trimmed)) return 'lrc';
  return 'srt';
}

/**
 * Parses subtitles (SRT, VTT, ASS, or LRC) and returns plain text without timestamps
 * @param content - subtitle content
 * @param logger - Fastify logger instance for structured logging
 */
export function parseSubtitles(content: string, logger?: FastifyBaseLogger): string {
  const format = detectSubtitleFormat(content);

  switch (format) {
    case 'vtt':
      return parseVTT(content, logger);
    case 'srt':
      return parseSRT(content, logger);
    case 'ass':
      return parseASS(content, logger);
    case 'lrc':
      return parseLRC(content, logger);
    default:
      throw new Error(`Unsupported subtitle format: ${format}`);
  }
}

/**
 * Cleans subtitle line from formatting and service elements
 */
function cleanSubtitleLine(line: string): string {
  let cleanLine = line;

  // Remove HTML tags
  cleanLine = cleanLine.replaceAll(/<[^>]+>/g, '');

  // Remove speaker markers (>>)
  cleanLine = cleanLine.replaceAll(/^>>\s*/g, '').replaceAll(/\s*>>\s*/g, ' ');

  // Remove sound labels in square brackets: [music], [applause], [laughter], etc.
  cleanLine = cleanLine.replaceAll(/\[[^\]]+\]/g, '');

  // Remove VTT cue settings
  cleanLine = cleanLine.replaceAll(/::cue\([^)]+\)\s*\{[^}]*\}/g, '');

  // Remove multiple spaces
  cleanLine = cleanLine.replaceAll(/\s+/g, ' ').trim();

  return cleanLine;
}

/**
 * Parses SRT format
 * @param content - SRT subtitle content
 * @param logger - Fastify logger instance for structured logging
 */
function parseSRT(content: string, logger?: FastifyBaseLogger): string {
  logger?.debug('Parsing SRT content');
  const lines = content.split('\n');
  const textLines: string[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i].trim();

    // Skip empty lines and numbers
    if (line === '' || /^\d+$/.test(line)) {
      i++;
      continue;
    }

    // Skip timestamps (format: 00:00:00,000 --> 00:00:00,000)
    if (CUE_TIMESTAMP_RE.test(line)) {
      i++;
      continue;
    }

    // This is subtitle text
    if (line.length > 0) {
      let cleanLine = cleanSubtitleLine(line);

      // Final space cleanup
      cleanLine = cleanLine.replaceAll(/\s+/g, ' ').trim();

      if (cleanLine.length > 0) {
        textLines.push(cleanLine);
      }
    }

    i++;
  }

  return textLines.join(' ');
}

/** A cue line of SRT or VTT; `/m` so it also answers "does this file have any cue at all". */
const CUE_TIMESTAMP_RE = /^\d{2}:\d{2}:\d{2}[,.]\d{3}\s*-->\s*\d{2}:\d{2}:\d{2}[,.]\d{3}/m;

function isVTTSkipLine(line: string): boolean {
  const t = line.trim();
  return t.startsWith('STYLE') || t.startsWith('::cue') || t.startsWith('NOTE');
}

function skipVTTHeader(lines: string[], start: number): number {
  let i = start;
  while (
    i < lines.length &&
    (lines[i].startsWith('WEBVTT') || lines[i].startsWith('NOTE') || lines[i].trim() === '')
  ) {
    i++;
  }
  return i;
}

function parseCueBlock(
  lines: string[],
  startIndex: number
): { cueText: string; nextIndex: number } {
  const cueLines: string[] = [];
  let i = startIndex + 1;
  while (i < lines.length) {
    const l = lines[i].trim();
    if (l === '') {
      i++;
      continue;
    }
    if (CUE_TIMESTAMP_RE.test(l)) break;
    if (isVTTSkipLine(l)) {
      i++;
      continue;
    }
    const clean = cleanSubtitleLine(l);
    if (clean) cueLines.push(clean);
    i++;
  }
  const cueText = cueLines.join(' ').trim();
  return { cueText, nextIndex: i };
}

/**
 * Parses VTT format. Groups text by cue (timestamp block) and deduplicates
 * consecutive cues with identical text (word-by-word VTT format).
 * @param content - VTT subtitle content
 * @param logger - Fastify logger instance for structured logging
 */
function parseVTT(content: string, logger?: FastifyBaseLogger): string {
  logger?.debug('Parsing VTT content');
  const lines = content.split('\n');
  const textLines: string[] = [];
  let prevCueText = '';
  let i = skipVTTHeader(lines, 0);

  while (i < lines.length) {
    const trimmed = lines[i].trim();
    if (trimmed === '') {
      i++;
      continue;
    }
    if (CUE_TIMESTAMP_RE.test(trimmed)) {
      const { cueText, nextIndex } = parseCueBlock(lines, i);
      if (cueText && cueText !== prevCueText) {
        textLines.push(cueText);
        prevCueText = cueText;
      }
      i = nextIndex;
      continue;
    }
    if (isVTTSkipLine(lines[i])) {
      i++;
      continue;
    }
    const clean = cleanSubtitleLine(trimmed);
    if (clean && clean !== prevCueText) {
      textLines.push(clean);
      prevCueText = clean;
    }
    i++;
  }

  return textLines.join(' ');
}

/** Extracts text from ASS Dialogue line (format: Dialogue: Layer,Start,End,...,Text) */
function extractDialogueText(dialogueLine: string): string {
  const afterPrefix = dialogueLine.slice('Dialogue:'.length);
  const parts = afterPrefix.split(',');
  const text = parts.slice(9).join(',');
  return text
    .replaceAll(String.raw`\N`, ' ')
    .replaceAll(String.raw`\n`, ' ')
    .trim();
}

/**
 * Parses ASS (Advanced SubStation Alpha) format - extracts Dialogue text
 */
function parseASS(content: string, logger?: FastifyBaseLogger): string {
  logger?.debug('Parsing ASS content');
  const lines = content.split('\n');
  const textLines: string[] = [];
  let inEvents = false;

  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith('[Events]')) {
      inEvents = true;
      continue;
    }
    if (!inEvents || !trimmed.startsWith('Dialogue:')) continue;

    const text = extractDialogueText(trimmed);
    const cleaned = cleanSubtitleLine(text);
    if (cleaned.length > 0) textLines.push(cleaned);
  }

  return textLines.join(' ');
}

/**
 * Parses LRC (lyrics) format - [mm:ss.xx] or [mm:ss] followed by text
 */
function parseLRC(content: string, logger?: FastifyBaseLogger): string {
  logger?.debug('Parsing LRC content');
  const lines = content.split('\n');
  const textLines: string[] = [];

  for (const line of lines) {
    const match = new RegExp(/^\[\d{1,2}:\d{2}(?:\.\d{2,3})?\]\s*(.+)$/).exec(line);
    if (match?.[1]) {
      const cleaned = cleanSubtitleLine(match[1]);
      if (cleaned.length > 0) textLines.push(cleaned);
    }
  }

  return textLines.join(' ');
}
