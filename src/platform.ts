/** Platform identity of a video URL, shared by callers that must not import each other. */

/** Extracts platform identifier from input URL hostname (youtube, reddit, vimeo, etc.). */
export function extractPlatformFromUrl(url: string): string {
  try {
    const hostname = new URL(url).hostname.toLowerCase();
    if (hostname.includes('youtube') || hostname.includes('youtu.be')) return 'youtube';
    if (hostname.includes('reddit') || hostname.includes('v.redd.it')) return 'reddit';
    if (hostname.includes('vimeo')) return 'vimeo';
    if (hostname.includes('tiktok')) return 'tiktok';
    if (hostname.includes('twitch')) return 'twitch';
    if (hostname.includes('twitter') || hostname === 'x.com' || hostname.endsWith('.x.com'))
      return 'twitter';
    if (hostname.includes('instagram')) return 'instagram';
    if (hostname.includes('facebook') || hostname.includes('fb.')) return 'facebook';
    if (hostname.includes('bilibili')) return 'bilibili';
    if (
      hostname === 'vk.com' ||
      hostname.endsWith('.vk.com') ||
      hostname === 'vk.ru' ||
      hostname.endsWith('.vk.ru') ||
      hostname === 'vkvideo.ru' ||
      hostname.endsWith('.vkvideo.ru')
    )
      return 'vk';
    if (hostname.includes('dailymotion')) return 'dailymotion';
    return 'unknown';
  } catch {
    return 'unknown';
  }
}

/** One Vimeo video: its page (also inside a channel, group or showcase) or its player. */
const VIMEO_VIDEO_PATH =
  /^\/(?:channels\/[^/]+\/|groups\/[^/]+\/videos\/|(?:album|showcase)\/[^/]+\/video\/|video\/)?(\d+)(?:\/([\da-f]{10}))?\/?$/;
const VIMEO_HOSTS = new Set(['vimeo.com', 'www.vimeo.com', 'player.vimeo.com']);

/**
 * The address that yt-dlp opens for a caller's URL. It differs only for a Vimeo video: the
 * page needs a login in yt-dlp, and the embedded player does not (ADR 011). `http` is on
 * purpose: for `https` yt-dlp imitates a browser, and the player answers that with 403
 * (measured 2026-12-24, yt-dlp 2026.12.12).
 */
export function toYtDlpUrl(url: string): string {
  if (!URL.canParse(url)) return url;
  const { hostname, pathname, searchParams } = new URL(url);
  const match = VIMEO_HOSTS.has(hostname) ? VIMEO_VIDEO_PATH.exec(pathname) : null;
  if (!match) return url;
  // The hash of an unlisted video: without it the player refuses.
  const hash = match[2] ?? searchParams.get('h');
  const query = hash ? `?h=${encodeURIComponent(hash)}` : '';
  return `http://player.vimeo.com/video/${match[1]}${query}`;
}
