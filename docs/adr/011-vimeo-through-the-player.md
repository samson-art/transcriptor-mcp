# 011. yt-dlp opens a Vimeo video through the embedded player, over http

- Status: Accepted
- Date: 2026-12-24
- Sources: #202, CHANGELOG (Unreleased)

## Context

yt-dlp reads a Vimeo page (`vimeo.com/<id>`) through the Vimeo API, and its API client needs a login. This server has no Vimeo login, so each call for such a page failed.

The embedded player (`player.vimeo.com/video/<id>`) needs no login. Calls to the hosted server on 2026-12-24 (yt-dlp 2026.12.12) gave these results for one public video:

| Address | Result |
|---|---|
| `https://vimeo.com/<id>` | "The web client only works when logged-in" |
| `https://player.vimeo.com/video/<id>` | HTTP 403 |
| `http://player.vimeo.com/video/<id>` | metadata and 4 subtitle languages |

A second public video also gave its metadata through the third address. The difference between the last two is in yt-dlp: for `https` it imitates a browser (`impersonate=is_secure` in its Vimeo extractor), and for `http` it does not.

## Decision

- `toYtDlpUrl` in `src/platform.ts` changes the URL of one Vimeo video to `http://player.vimeo.com/video/<id>`. It does not change any other URL. A link with the hash of an unlisted video also stays as it is: the hash is enough to open the video, so it must not travel without encryption.
- `execFileAsync` in `src/youtube.ts` applies it to the last argument of each yt-dlp run. It does not apply it when the cookies file has a Vimeo login (the cookie `vimeo`): the page then works, and it shows more than the player. Cache keys, the caption hold, the log line and the `url` of a result keep the URL of the caller.
- `fetchYtDlpJson` puts the URL of the caller back into `webpage_url`, so no result names the player.
- The class `login_required` covers the videos that still need a login, on Vimeo and on Reddit. It is in `VIDEO_GONE_REASONS`, so no fallback run follows.

## Alternatives

- Only report the login. Rejected by the maintainer: the player works.
- Give the server a Vimeo login. Rejected: it needs an account, and Vimeo can block it.
- Change the URL in `normalizeVideoInput`. Rejected: users and widgets would then see the address of the player.
- Turn off the browser imitation for `https`. We found no yt-dlp option for this.

## Consequences

- The player gives no description, upload date or view count.
- Some Vimeo videos have DRM (copy protection). One of the two test videos has it. The server reads the metadata and subtitles of such a video, but gives no frame and no speech-to-text. yt-dlp refuses these streams, and the server does not work around that.
- The request to the player has no encryption. A person on the network path can see the video id, and can change the answer. The changed answer can hold wrong text or another stream address.
- An unlisted Vimeo video still needs a login.
- A video whose owner does not allow the player on other sites still fails.
- `ondemand`, `event` and `review` pages do not change, and they can need a login.

## Do not

- Do not change `http` to `https` as a cleanup. First test it on a host that has `curl-cffi`: without that package yt-dlp cannot imitate a browser, and `https` works.
- Do not start a yt-dlp run without `execFileAsync`, and keep the URL as its last argument.
- Guarded by `src/platform.test.ts` and by `src/youtube.test.ts` ("Vimeo through the player (ADR 011)").
- If yt-dlp can read `vimeo.com/<id>` without a login again, remove `toYtDlpUrl`.
