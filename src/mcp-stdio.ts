import type { Readable, Writable } from 'node:stream';
import { serveStdio, StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import type { FastifyBaseLogger } from 'fastify';
import { createDefaultLogger, createMcpServer } from './mcp-core.js';
import { checkYtDlpOutdated, readInstalledYtDlpVersion } from './yt-dlp-check.js';

/**
 * Serves MCP over stdio in both protocol eras (#86, ADR 001).
 *
 * Only the local `yt-dlp --version` runs before the first answer, so that a missing yt-dlp still
 * stops the process before it writes to stdout. The GitHub release lookup runs after the server
 * listens. A client that speaks both eras sends `server/discover` first and falls back to
 * `initialize` when no answer comes in time. Probe timeouts on 2026-10-07: Claude Code about 3 s
 * (read from the code of 2.1.292), Python SDK 2.x 10 s, TypeScript SDK 2.x 60 s (auto mode only).
 * Before #86 the lookup alone was able to take up to 10 s.
 */
export async function startStdio(
  opts: { stdin?: Readable; stdout?: Writable; logger?: FastifyBaseLogger } = {}
): Promise<void> {
  const installed = await readInstalledYtDlpVersion();
  if (installed === null && process.env.YT_DLP_REQUIRED !== '0') {
    process.exit(1);
    return;
  }

  const log = opts.logger ?? createDefaultLogger();
  const transport = new StdioServerTransport(opts.stdin, opts.stdout);
  serveStdio(({ era }) => createMcpServer({ logger: log.child({ era }) }), {
    transport,
    // Errors outside a request, such as a failed server build, reach only this callback.
    onerror: (error) => log.error({ err: error }, 'MCP stdio error'),
  });
  if (installed === null) return;

  // serveStdio owns transport.onclose; chain onto it so that a closed stdin stops the lookup.
  const lookup = new AbortController();
  const onclose = transport.onclose;
  transport.onclose = () => {
    lookup.abort();
    onclose?.();
  };
  void checkYtDlpOutdated(installed, undefined, lookup.signal);
}
