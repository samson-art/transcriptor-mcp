/**
 * Production mix against the MCP endpoint (POST /mcp, stateless).
 *
 * Run the server with load/stub first in PATH. Do not point this script at a server that
 * reaches real platforms: caption requests use a quota per outbound IP (ADR 002).
 *
 * A "session" is one thing that a user does. Sessions start at a fixed rate (RATE per minute),
 * whatever the server does, so a slow server gets a longer queue and not a lower load.
 * The weights below give the tool mix of production, 2026-11-21 to 2026-11-28 (12,797 calls):
 * info 36%, track list 27%, transcript 14%, frame 10%, search 6%, raw 4%, chapters 2%,
 * playlist 0.4%. One session is 1.9 calls on average. The busiest production hour had 189 calls,
 * which is about RATE=1.7.
 *
 *   k6 run -e BASE_URL=http://127.0.0.1:4200 -e RATE=30 -e DURATION=5m load/mcp-mix.js
 */
import http from 'k6/http';
import { Counter, Rate, Trend } from 'k6/metrics';

const BASE_URL = (__ENV.BASE_URL || 'http://127.0.0.1:4200').replace(/\/+$/, '');
const RATE = Number(__ENV.RATE || 10);

const TOOLS = [
  'get_video_info',
  'get_available_subtitles',
  'get_transcript',
  'get_raw_subtitles',
  'get_video_frame',
  'get_video_chapters',
  'get_playlist_transcripts',
  'search_videos',
];

const toolDuration = new Trend('tool_duration', true);
const busy = new Rate('busy');
const failed = new Rate('failed');
const calls = new Counter('tool_calls');

export const options = {
  scenarios: {
    mix: {
      executor: 'constant-arrival-rate',
      rate: RATE,
      timeUnit: '1m',
      duration: __ENV.DURATION || '5m',
      preAllocatedVUs: Math.ceil(RATE * 2),
      maxVUs: Math.ceil(RATE * 10) + 50,
      gracefulStop: '150s',
    },
  },
  thresholds: {
    // "The server is busy" answers: the process cap and its queue were full.
    busy: ['rate<0.01'],
    failed: ['rate<0.01'],
    dropped_iterations: ['count==0'],
    // One line per tool in the summary. k6 prints a tagged series only if it has a threshold.
    ...Object.fromEntries(TOOLS.map((t) => [`tool_duration{tool:${t}}`, ['p(95)<120000']])),
  },
};

const ID_CHARS = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
const watch = (id) => `https://www.youtube.com/watch?v=${id}`;
const freshUrl = () =>
  watch(Array.from({ length: 11 }, () => ID_CHARS[Math.floor(Math.random() * 62)]).join(''));
// 50 videos that everybody asks for: the cache answers them after the first call.
const hotUrl = () => watch(`hot${String(Math.floor(Math.random() * 50)).padStart(8, '0')}`);
// Production cache hits: tracks 14%, info and track list 56-58% (most of them from widgets).
const trackUrl = () => (Math.random() < 0.14 ? hotUrl() : freshUrl());

function request(name, args) {
  return {
    method: 'POST',
    url: `${BASE_URL}/mcp`,
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    params: {
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
      timeout: '150s',
      tags: { tool: name },
    },
  };
}

/** Sends the calls at the same time, as a widget does, and records each answer. */
function send(...reqs) {
  const responses = http.batch(reqs);
  responses.forEach((res, i) => {
    const tool = reqs[i].params.tags.tool;
    const body = typeof res.body === 'string' ? res.body : '';
    const isBusy = body.includes('The server is busy');
    const isFailed = !isBusy && (res.status !== 200 || body.includes('"isError":true'));
    toolDuration.add(res.timings.duration, { tool });
    busy.add(isBusy);
    failed.add(isFailed);
    calls.add(1, { tool, outcome: isBusy ? 'busy' : isFailed ? 'failed' : 'ok' });
  });
}

const widget = (url) => [
  request('get_video_info', { url }),
  request('get_available_subtitles', { url }),
];

// [weight, session]. The weights are sessions per week that give the production call counts.
const SESSIONS = [
  // The model asks for a transcript, then the widget loads the video card and the track list.
  [1840, () => { const url = trackUrl(); send(request('get_transcript', { url })); send(...widget(url)); }],
  // A user opens a chat again, and the widget asks again.
  [1640, () => send(...widget(hotUrl()))],
  [1070, () => send(request('get_video_info', { url: freshUrl() }))],
  // Frames come in groups for one video: 3 calls per video in production.
  [430, () => { const url = freshUrl(); send(...[30, 120, 300].map((seconds) => request('get_video_frame', { url, seconds }))); }],
  [820, () => send(request('search_videos', { query: `load test ${Math.random()}` }))],
  [560, () => send(request('get_raw_subtitles', { url: trackUrl(), lang: 'en' }))],
  [210, () => send(request('get_video_chapters', { url: freshUrl() }))],
  [54, () => send(request('get_playlist_transcripts', { url: `https://www.youtube.com/playlist?list=PL${Math.random().toString(36).slice(2)}`, lang: 'en', maxItems: 5 }))],
];
const TOTAL_WEIGHT = SESSIONS.reduce((sum, [weight]) => sum + weight, 0);

export default function () {
  let pick = Math.random() * TOTAL_WEIGHT;
  for (const [weight, session] of SESSIONS) {
    pick -= weight;
    if (pick < 0) return session();
  }
}
