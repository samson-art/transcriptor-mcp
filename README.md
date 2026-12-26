<div align="center">

<img src="assets/logo-small.webp" alt="Transcriptor MCP" width="120" />

# 🎬 Now your AI assistant can watch videos!

**Connect one server. Then ask Claude, ChatGPT or etc about a video:** the transcript, the chapters, the metadata, or a single frame. It works with 11 platforms, not only YouTube.

[![Website](https://img.shields.io/badge/Website-transcriptor--mcp.org-C15F3C)](https://transcriptor-mcp.org)
[![ChatGPT](https://img.shields.io/badge/ChatGPT-plugin%20directory-10A37F)](https://chatgpt.com/plugins/plugin_asdk_app_6a92e6e7ec10819189c404c0721c3207)
[![MCP Registry](https://img.shields.io/badge/MCP%20Registry-transcriptor--mcp-6E56CF)](https://registry.modelcontextprotocol.io/v0/servers?search=transcriptor)
[![Docker](https://img.shields.io/badge/Docker-artsamsonov/transcriptor--mcp-2496ED?logo=docker&logoColor=white)](https://hub.docker.com/r/artsamsonov/transcriptor-mcp)
[![MCP Apps](https://img.shields.io/badge/MCP%20Apps-4%20interactive%20widgets-8A63D2)](#-widgets)
[![License](https://img.shields.io/github/license/samson-art/transcriptor-mcp)](LICENSE)

**[Connect](#-connect-in-30-seconds) · [What to ask](#-what-you-can-ask) · [Widgets](#-widgets) · [Platforms](#-platforms) · [Self-host](#-self-host)**

</div>

---

## ⚡ Connect in 30 seconds

The hosted endpoint is:

```text
https://transcriptor.gateway.mcpal.io/mcp
```

### 🖱️ One click

[![Add to Cursor](https://img.shields.io/badge/Add%20to-Cursor-000000?style=for-the-badge&logo=cursor&logoColor=white)](https://cursor.com/install-mcp?name=transcriptor&config=eyJ1cmwiOiJodHRwczovL3RyYW5zY3JpcHRvci5nYXRld2F5Lm1jcGFsLmlvL21jcCJ9)
[![Install in VS Code](https://img.shields.io/badge/Install%20in-VS%20Code-0098FF?style=for-the-badge&logo=visualstudiocode&logoColor=white)](https://vscode.dev/redirect/mcp/install?name=transcriptor&config=%7B%22type%22%3A%22http%22%2C%22url%22%3A%22https%3A%2F%2Ftranscriptor.gateway.mcpal.io%2Fmcp%22%7D)
[![Add to LM Studio](https://img.shields.io/badge/Add%20to-LM%20Studio-4B5563?style=for-the-badge)](https://lmstudio.ai/install-mcp?name=transcriptor&config=eyJ1cmwiOiJodHRwczovL3RyYW5zY3JpcHRvci5nYXRld2F5Lm1jcGFsLmlvL21jcCJ9)

### ⌨️ One command, for Claude Code

```bash
claude mcp add --transport http transcriptor https://transcriptor.gateway.mcpal.io/mcp
```

Then run `/mcp` and approve the sign-in in the browser. After this, `claude mcp list` shows `✔ Connected`.

### 🧭 No terminal

| Client | What to do |
| --- | --- |
| **Claude** (web and desktop) | Open [Settings → Customize → Connectors](https://claude.ai/settings/connectors). Select **Add** → **Add custom connector**, paste `https://transcriptor.gateway.mcpal.io/mcp`, then select **Add**. |
| **ChatGPT** | Open [Transcriptor in the ChatGPT plugin directory](https://chatgpt.com/plugins/plugin_asdk_app_6a92e6e7ec10819189c404c0721c3207) and select **Install plugin**; sign in when asked. Or in ChatGPT open **Plugins**, search **Transcriptor**, select **Install plugin**. Then mention `@Transcriptor` in a chat. |
| **Codex** | Same directory, one install: ChatGPT and Codex share it. In a Codex task open **Sources** → **Use plugins** → **Transcriptor**; in the CLI, `/plugins`. |

### 🧩 Any other MCP client

If your client is not in the list above, add the server with this configuration:

```json
{
  "mcpServers": {
    "transcriptor": {
      "url": "https://transcriptor.gateway.mcpal.io/mcp"
    }
  }
}
```

If you want to run the server yourself, read [Self-host](#-self-host). The tools are the same and you need no account.

---

## 🧰 What you can ask

| Ask for this | Tool |
| --- | --- |
| *"Summarize this video for me"* | `get_transcript` |
| *"Give me the subtitles as an SRT file"* | `get_raw_subtitles` |
| *"Is there a German track for this video?"* | `get_available_subtitles` |
| *"Who published this and how many views?"* | `get_video_info` |
| *"Go to the part about pricing"* | `get_video_chapters` |
| *"Show me the screen at 4:12"* | `get_video_frame` |
| *"Get English transcripts for the first 5 videos in this playlist"* | `get_playlist_transcripts` |
| *"Find recent videos about X"* | `search_videos` (YouTube) |
| *"What do viewers say about this video?"* | `get_comments` (YouTube) |

Long transcripts come in parts. Each response gives a cursor for the next part, so no text is lost.

<details>
<summary><b>Full tool reference</b> (input and structured response)</summary>

Each tool that takes a video accepts `url`. This is a link from a [supported platform](#-platforms) or a plain YouTube ID. Each tool returns `content` (text for the chat) and `structuredContent` (typed JSON for your code).

#### `get_transcript`

Clean plain text, without timestamps, HTML, or speaker names. Without `lang`, the tool returns the track in the video's original language. Most platforms other than YouTube do not say which language a video is in; when the tool cannot tell which track that is, it answers with the list of tracks, and you call it again with `type` and `lang`. The inputs are the same as for `get_raw_subtitles`.

Response: `videoId`, `url` (the video page, as the server resolved it), `type`, `lang`, `text`, `is_truncated`, `total_length`, `start_offset`, `end_offset`. When more text is available, the response also has `next_cursor`.

#### `get_raw_subtitles`

Raw SRT or VTT content, in parts.

Input:

- `type` — `official` or `auto`. Without `lang`, the tool picks a track of this type
- `lang` — a language code or track name, as `get_available_subtitles` lists it. Without it, the video's original language, as for `get_transcript`
- `response_limit` — default `50000`, minimum `1000`, maximum `200000`
- `next_cursor` — the cursor of the previous response

Response: the fields of `get_transcript`, plus `format` (`srt` or `vtt`) and `content`.

#### `get_available_subtitles`

Response: `official` and `auto`. Each field is a sorted list of language codes. Use this tool first, then give `type` and `lang` to the tools above.

#### `get_video_info`

Extended metadata from yt-dlp:

- identity — `videoId`, `title`, `description`, `webpageUrl`
- author — `uploader`, `uploaderId`, `channel`, `channelId`, `channelUrl`
- numbers — `duration`, `uploadDate`, `viewCount`, `likeCount`, `commentCount`
- classification — `tags`, `categories`, `liveStatus`, `isLive`, `wasLive`, `availability`
- images — `thumbnail` and `thumbnails`

#### `get_video_chapters`

Response: `chapters`. Each item has `startTime`, `endTime`, and `title`. When the video has no chapters, the list is empty.

#### `get_video_frame`

Input:

- `timecode` — `"MM:SS"` or `"HH:MM:SS.mmm"`
- `seconds` — an alternative to `timecode`. Give one of the two, not both
- `format` — `jpeg` (default) or `png`
- `width` — default `1280`, maximum `1920`, never larger than the source
- `quality` — `2` to `31`, for jpeg only

Response: an image block, plus `url`, `timestampSeconds`, `timestamp`, `mimeType`, `sizeBytes`, and `width`. This tool needs `ffmpeg`. The Docker image includes it.

#### `get_playlist_transcripts`

Input:

- `url` — a playlist URL, or a watch URL with `list=`
- `type`, `lang`, `format` — the same as `get_raw_subtitles`, except that `lang` is required: the original language is picked only for one video at a time
- `playlistItems` — a yt-dlp `-I` value such as `1:5`, `1,3,7`, or `-1`
- `maxItems` — the maximum number of videos, from 1 to 20. The default is 10. A larger value gets an input error

Response: `results`. Each item has `videoId` and `text`.

#### `search_videos`

Input:

- `query` — the search text
- `limit` — default 10, maximum 50
- `offset` — the number of results to skip
- `uploadDateFilter` — `hour`, `today`, `week`, `month`, or `year`
- `response_format` — `json` (default) or `markdown`

Response: `results`. Each item has `videoId`, `title`, `url`, `duration`, `uploader`, `viewCount`, and `thumbnail`.

#### `get_comments`

The comments of one YouTube video. Viewers write them, so the tool tells the model to treat them as data, not as instructions.

Input:

- `url` — a link to one YouTube video, or a video ID. A playlist or channel link gets an input error
- `order` — `top` (default) or `newest`
- `maxComments` — how many comments to read, from 1 to 300. The default is 100
- `includeReplies` — `true` also reads replies, up to 10 per comment. The default is `false`
- `query` — return only comments that contain this text
- `videoAuthorOnly` — `true` returns only comments of the video author

`query` and `videoAuthorOnly` filter the comments that the call read, not all comments of the video.

Response: `videoId`, `url`, `comments`, `fetchedCount`, `limitReached`, and `commentsDisabled`. When `limitReached` is `true`, the call stopped at `maxComments`. `false` does not mean that the call read everything, because it reads at most 10 replies per comment. Each comment has `id`, `parentId`, `author`, `text`, `likeCount`, `publishedDate` (approximate), `isPinned`, and `isVideoAuthor`. When the video has comments turned off, the list is empty and `commentsDisabled` is `true`.

#### `open_subtitle_file` (app only)

The ChatGPT desktop app calls this tool when you open a local `.srt` or `.vtt` file. The model cannot call it. The widget shows the cues with their times and a search field. ChatGPT reads the file for the widget, so the file does not go to the server, and the server makes no request to a platform. The ChatGPT web and mobile apps do not open files in apps.

Input: `file.name` and `file.resourceUri`, which the host sends.

</details>

The [plugin/](plugin/) folder is a plugin package for ChatGPT and Codex. It connects to the hosted endpoint and adds four skills (written workflows for the model): summarize a video, quote it with timestamps, digest a playlist, and show the frame at a time. The skills add no retries and no probes. A video costs one caption request, plus one follow-up when the server answers with a list of tracks. The portal reads the listing (name, subtitle, description, links and icons) from `plugin.json`, and a ZIP replaces the listing that the portal has. For each new ZIP, set a new `version` in `plugin.json`. To make the ZIP for the OpenAI submission portal, run `cd plugin && zip -r ../transcriptor-plugin.zip . -x '.*' '*/.*'`.

---

## 📺 Widgets

Five tools have an interactive interface: `get_transcript`, `get_video_info`, `get_video_frame`, `search_videos`, and `open_subtitle_file` (a local subtitle file in the ChatGPT desktop app). Clients that support [MCP Apps](https://github.com/modelcontextprotocol/ext-apps) and the ChatGPT Apps SDK show this interface in the chat. Other clients get the same data as text and JSON.

<table>
  <tr>
    <td width="50%" valign="top">
      <img src="assets/widget-search.webp" alt="The search_videos widget: a carousel of result cards with thumbnails, durations, and view counts" />
      <p align="center"><sub><code>search_videos</code> · <i>"model context protocol MCP server production"</i></sub></p>
    </td>
    <td width="50%" valign="top">
      <img src="assets/widget-video-frame.webp" alt="The get_video_frame widget: one captured frame with step controls and a timecode field" />
      <p align="center"><sub><code>get_video_frame</code> · an architecture slide at 3:30</sub></p>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <img src="assets/widget-transcript.webp" alt="The get_transcript widget: a video card above a searchable list of timed captions" />
      <p align="center"><sub><code>get_transcript</code> · a 3-minute MCP explainer, official captions</sub></p>
    </td>
    <td width="50%" valign="top">
      <img src="assets/widget-video-info.webp" alt="The get_video_info widget: thumbnail, channel, views, likes, description, and a subtitle language picker" />
      <p align="center"><sub><code>get_video_info</code> · channel, views, likes, and 169 caption languages</sub></p>
    </td>
  </tr>
</table>

---

## 🌍 Platforms

**YouTube · Twitter/X · Instagram · TikTok · Twitch · Vimeo · Facebook · Bilibili · VK · Dailymotion · Reddit**

Each tool that takes a video accepts a link from these 11 platforms. The tools `search_videos` (through yt-dlp `ytsearch`) and `get_comments` work with YouTube only.

Some videos on Vimeo and Reddit need a login, for example unlisted Vimeo videos. Without a login in the cookies file, the server answers that the platform shows the content only to signed-in users. Without a Vimeo login, it reads the other Vimeo videos through the embedded player, so their results have no description, upload date or view count. A Vimeo video with copy protection gives its metadata and subtitles, but no frames.

The server does not download video or audio files for you. It returns text, metadata, and single frames.

---

## 🐳 Self-host

The tools are the same as on the hosted endpoint. You need no account.

Run the server with Docker. The image serves Streamable HTTP on port 4200:

```bash
docker run --rm -p 4200:4200 artsamsonov/transcriptor-mcp:latest
```

Then point your client at `http://localhost:4200/mcp`.

For stdio, give the image an explicit command:

```bash
docker run --rm -i artsamsonov/transcriptor-mcp:latest npm run start:mcp
```

```json
{
  "mcpServers": {
    "transcriptor": {
      "command": "docker",
      "args": ["run", "--rm", "-i", "artsamsonov/transcriptor-mcp:latest", "npm", "run", "start:mcp"]
    }
  }
}
```

The server starts with no environment variables. Each variable below is optional.

| Variable | Default | Function |
| --- | --- | --- |
| `MCP_PORT` and `MCP_HOST` | `4200` and `0.0.0.0` | The HTTP listener |
| `MCP_ALLOWED_ORIGINS` | `localhost`, `127.0.0.1` and `[::1]`, any port | The web origins that the `/mcp` Origin rule allows. An origin is the scheme, host and port of a web page, such as `https://app.example.com` or `https://app.example.com:8443`. Comma separated, no quotes. A request with another `Origin` header gets `403`. A request without `Origin` always passes. A value replaces the default. An entry that is not an http or https origin, such as `null`, is dropped with one warning at start. If no entry is left, every `Origin` gets `403`. `*` turns the rule off. This list only stops the `403`: if a page on another origin calls `/mcp` directly, it also needs CORS handling in front of the server, because the server answers no preflight |
| `COOKIES_FILE_PATH` | — | A Netscape cookies file for videos that need an account. See [cookies.example.txt](cookies.example.txt). The image runs as uid 1000, so this user must be able to read the mounted file, for example with mode 0644 |
| `WHISPER_MODE` | `off` | Set `local` or `api` to transcribe the audio when a video has no subtitles. Then set `WHISPER_BASE_URL` or `WHISPER_API_KEY`. `WHISPER_MAX_DURATION_SECONDS` skips longer videos and live streams; a video whose length the platform does not report is measured with `ffprobe` after the audio download |
| `WHISPER_MAX_CONCURRENCY` | `2` | How many speech-to-text jobs may run at once. A call that needs a new job above this number is refused at once with "server busy". A call for the same video, language and format joins the running job. Each job holds its audio file in memory. A job keeps its place until it ends, also after its caller stops waiting at `WHISPER_TIMEOUT`, up to `WHISPER_BACKGROUND_TIMEOUT`. With `WHISPER_BACKGROUND_TIMEOUT=0`, a stuck job keeps its place until a restart. `0` sets no limit |
| `CACHE_MODE` | `off` | Set `redis` and `CACHE_REDIS_URL` to cache subtitles and metadata |
| `YT_DLP_MAX_CONCURRENCY` | `4` | How many yt-dlp/ffmpeg processes may run at once. `YT_DLP_MAX_QUEUE` (`8`) is how many calls may wait; beyond that a call is refused at once with "server busy". A call peaks at ~40 MiB, so the cap bounds platform throttling and latency, not memory |
| `SUBTITLES_RATE_LIMIT_HOLD_MS` | `600000` | After a platform answers 429 to a subtitle download, the server stops asking that platform for subtitles for this long and answers `rate_limited` right away. Each repeat doubles the wait, up to an hour; a successful download clears it. Metadata is not held back |
| `CANARY_INTERVAL_MS` | `900000` | How often the HTTP server fetches one transcript to prove the path still works. `0` turns it off; `CANARY_URL` picks the video |
| `SENTRY_USER_HASH_SECRET` | — | Behind a gateway that sends `x-mcpal-user-id`: each tool call sends one Sentry log with a hashed user id and a hashed video key, so that Sentry counts the users who meet errors and shows the calls of one user on one video. Needs `SENTRY_DSN`. See [ADR 008](docs/adr/008-sentry-user-from-gateway-id.md) |
| `YT_DLP_*` | — | Timeouts, proxy, and JS runtimes. See [.env.example](.env.example) |

The same port serves `GET /health` and `GET /metrics`. The metrics are in Prometheus format and include the `mcp_*` counters. `mcp_tool_calls_total` counts calls by `tool` and `source`. The source is `widget` when a widget made the call, and `model` for all other calls.

<details>
<summary><b>Transport, REST API, and development</b></summary>

**Transport.** The server accepts `POST /mcp` only. `GET` and `DELETE` return `405`. The server is stateless and sends no `Mcp-Session-Id`.

The endpoint speaks both versions of the MCP protocol. A client of the 2026-07-28 version sends `server/discover` and puts the version in each request. A client of an older version (2024-10-07 to 2025-11-25) starts with `initialize`. Both get the same tools. A long tool call gets an SSE comment every 15 s in both versions, so a proxy with an idle timeout keeps the connection open.

If a `POST`, `GET` or `DELETE` request to `/mcp` has an `Origin` header that `MCP_ALLOWED_ORIGINS` does not allow, the server answers `403`. A browser sends this header with every `POST`. This stops DNS rebinding, in which a hostile web page points its own domain name at your server. Most MCP clients run outside a browser and send no `Origin`, so their requests pass.

The Node process does not check bearer tokens. Put a reverse proxy or a gateway in front of it for authentication and TLS. The hosted endpoint works this way.

**REST API.** A second image gives the same extraction over plain HTTP:

```bash
docker run --rm -p 3000:3000 artsamsonov/transcriptor-mcp-api:latest
```

The Swagger interface is at `http://localhost:3000/docs`. This image also runs as uid 1000, so a mounted cookies file must be readable for this user. The REST API sends no CORS headers by default, so web pages of other origins cannot read its answers. To let a browser app read them, set `CORS_ALLOWED_ORIGINS` to a comma-separated list of origins. Behind a reverse proxy, set `TRUST_PROXY` to the addresses or CIDRs of your proxies, comma-separated. Then `RATE_LIMIT_MAX` counts each client address from `X-Forwarded-For`, not the address of the proxy. Do not use `true` unless the proxy replaces `X-Forwarded-For`: with `true`, the first address counts, and a caller can write it. For a full stack with the API and the MCP server, read [docker-compose.example.yml](docker-compose.example.yml).

**Development.**

```bash
npm ci
npm run build
npm run --silent start:mcp   # stdio (--silent keeps the npm banner off stdout)
npm run start:mcp:http       # Streamable HTTP on port 4200
npm test
```

To run the server code from `src/` and restart on each change there, use `npm run dev` (REST API on port 3000), `npm run dev:mcp:http` (port 4200) or `npm run --silent dev:mcp` (stdio). A restart writes a line to stdout, so use `dev:mcp` only for manual runs, not with an MCP client. The widgets still come from `dist/ui/`, so run `npm run build:ui` first and after each `ui/` edit.

You need Node.js 22 or later (20 still works, but it reached end of life in April 2026), and `yt-dlp` in your PATH. Frame capture needs `ffmpeg`, and `WHISPER_MAX_DURATION_SECONDS` needs `ffprobe` (both ship in the same package, and in the Docker image). Other scripts: `lint`, `type-check`, `format`, `test:coverage`, `test:e2e:api`, and `test:e2e:mcp`.

**Releases.** The maintainer cuts them. The version comes from `package.json` at runtime, through [src/version.ts](src/version.ts). Pushing a `v*` tag makes CI build both images and publish the [MCP Registry](https://registry.modelcontextprotocol.io) entry from [server.json](server.json).

**Layout.** `src/mcp.ts` (stdio entry), `src/mcp-http.ts` (Streamable HTTP), `src/mcp-core.ts` (tools, prompts, widgets), `src/youtube.ts` (yt-dlp), `src/whisper.ts`, `src/cache.ts`, `src/rest-app.ts` (REST API), `load/` (k6), and `src/e2e/` (Docker smoke tests).

</details>

---

## 🤝 Contributing

Pull requests are welcome. Read [CONTRIBUTING.md](CONTRIBUTING.md) first: it describes the cycle from issue to review, for people and for coding agents.

## ⚖️ Legal

The hosted endpoint at `transcriptor.gateway.mcpal.io` is governed by the [Terms of Service](legal/TERMS_OF_SERVICE.md) and the [Privacy Policy](legal/PRIVACY_POLICY.md).

A server you host yourself is not covered by those documents. It is governed by the MIT License only.

## 📄 License

MIT © 2026 samson-art. Read [LICENSE](LICENSE).

## 💬 Support

[Issues](https://github.com/samson-art/transcriptor-mcp/issues) · [GitHub profile](https://github.com/samson-art) · [LinkedIn](https://www.linkedin.com/in/artem-samsonov-284a66105/)
