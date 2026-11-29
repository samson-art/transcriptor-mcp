// ext-apps ships ESM only, which ts-jest cannot load. Shim it onto the real McpServer
// registration methods so the tool and resource surface stays intact.
jest.mock('@modelcontextprotocol/ext-apps/server', () => ({
  registerAppTool: (
    server: { registerTool: (name: string, def: unknown, handler: unknown) => unknown },
    name: string,
    def: unknown,
    handler: unknown
  ) => server.registerTool(name, def, handler),
  registerAppResource: (
    server: {
      registerResource: (name: string, uri: string, def: unknown, handler: unknown) => unknown;
    },
    name: string,
    uri: string,
    def: unknown,
    handler: unknown
  ) => server.registerResource(name, uri, def, handler),
  RESOURCE_MIME_TYPE: 'text/html;profile=mcp-app',
}));

// No test starts the real yt-dlp.
jest.mock('node:child_process', () => ({
  ...jest.requireActual<typeof import('node:child_process')>('node:child_process'),
  execFile: jest.fn(),
}));

import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { SUPPORTED_PROTOCOL_VERSIONS } from '@modelcontextprotocol/server';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import type { FastifyBaseLogger } from 'fastify';
import pino from 'pino';
import { NotFoundError } from './errors.js';
import { createMcpServer } from './mcp-core.js';
import { buildMcpHttpApp } from './mcp-http.js';
import { startStdio } from './mcp-stdio.js';
import * as validation from './validation.js';

const MODERN = '2026-07-28';
const LEGACY_VERSIONS = SUPPORTED_PROTOCOL_VERSIONS.filter((v) => v < MODERN);

type Line = {
  id?: number;
  result?: Record<string, any>;
  error?: { code?: number; message?: string; data?: unknown };
};

const execFileMock = execFile as unknown as jest.Mock;
const realFetch = global.fetch;
let fetchMock: jest.Mock;
// The signal of each GitHub release lookup, to see when the server aborts it.
let lookupSignals: AbortSignal[];

/** yt-dlp answers `--version`, and every other run prints nothing. */
function ytDlpInstalled() {
  execFileMock.mockImplementation(
    (_file: string, args: string[], _options: unknown, callback: (e: null, r: object) => void) =>
      callback(null, { stdout: args[0] === '--version' ? '2026.11.01\n' : '', stderr: '' })
  );
}

function ytDlpMissing() {
  execFileMock.mockImplementation(
    (_file: string, _args: string[], _options: unknown, callback: (e: Error) => void) =>
      callback(Object.assign(new Error('spawn yt-dlp ENOENT'), { code: 'ENOENT' }))
  );
}

beforeEach(() => {
  lookupSignals = [];
  // A GitHub release lookup that ends only when its signal aborts.
  fetchMock = jest.fn(
    (_url: string, init: { signal: AbortSignal }) =>
      new Promise((_resolve, reject) => {
        lookupSignals.push(init.signal);
        init.signal.addEventListener('abort', () => reject(new Error('aborted')));
      })
  );
  global.fetch = fetchMock as unknown as typeof fetch;
  ytDlpInstalled();
  delete process.env.YT_DLP_REQUIRED;
  delete process.env.YT_DLP_SKIP_VERSION_CHECK;
});

afterEach(() => {
  global.fetch = realFetch;
  jest.restoreAllMocks();
  delete process.env.YT_DLP_REQUIRED;
});

/** One stdio connection over in-memory streams. */
function pipes() {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const lines: Line[] = [];
  const waiters: Array<() => void> = [];
  let buffer = '';
  stdout.on('data', (chunk: Buffer) => {
    buffer += chunk.toString('utf8');
    let end: number;
    while ((end = buffer.indexOf('\n')) >= 0) {
      lines.push(JSON.parse(buffer.slice(0, end)) as Line);
      buffer = buffer.slice(end + 1);
      waiters.splice(0).forEach((wake) => wake());
    }
  });
  const answer = (id: number): Promise<Line> =>
    new Promise((resolve) => {
      const check = () => {
        const line = lines.find((l) => l.id === id);
        if (line) resolve(line);
        else waiters.push(check);
      };
      check();
    });
  const send = (message: object) => stdin.write(JSON.stringify(message) + '\n');
  const request = (message: { id: number; [key: string]: unknown }) => {
    send(message);
    return answer(message.id);
  };
  return { stdin, stdout, lines, send, request };
}

function logLines() {
  const lines: Array<Record<string, unknown>> = [];
  const logger = pino(
    { level: 'info' },
    { write: (line: string) => lines.push(JSON.parse(line)) }
  ) as unknown as FastifyBaseLogger;
  return { logger, lines };
}

const silent = pino({ level: 'silent' }) as unknown as FastifyBaseLogger;

function modern(id: number, method: string, params: Record<string, unknown> = {}) {
  return {
    jsonrpc: '2.0',
    id,
    method,
    params: {
      ...params,
      _meta: {
        'io.modelcontextprotocol/protocolVersion': MODERN,
        'io.modelcontextprotocol/clientCapabilities': {},
        'io.modelcontextprotocol/clientInfo': { name: 'mcp-stdio-test', version: '1.0.0' },
      },
    },
  };
}

function initialize(id: number, protocolVersion: string) {
  return {
    jsonrpc: '2.0',
    id,
    method: 'initialize',
    params: {
      protocolVersion,
      capabilities: {},
      clientInfo: { name: 'mcp-stdio-test', version: '1.0.0' },
    },
  };
}

function contract(): unknown {
  return JSON.parse(readFileSync(join(process.cwd(), 'src', 'mcp-tools-contract.json'), 'utf8'));
}

const badCall = { name: 'get_transcript', arguments: { url: 'not a video link' } };

describe('MCP over stdio, 2025 protocol', () => {
  let io: ReturnType<typeof pipes>;
  let init: Line;

  beforeEach(async () => {
    io = pipes();
    await startStdio({ stdin: io.stdin, stdout: io.stdout, logger: silent });
    init = await io.request(initialize(1, '2025-11-25'));
    io.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  });

  afterEach(() => {
    io.stdin.end();
  });

  it('answers initialize with the 2025 protocol and the capabilities of #84', () => {
    expect(init.result?.protocolVersion).toBe('2025-11-25');
    expect(init.result?.serverInfo?.name).toBe('transcriptor-mcp');
    expect(init.result?.capabilities).toEqual({
      tools: { listChanged: false },
      resources: { listChanged: false },
      prompts: { listChanged: false },
      extensions: { 'io.modelcontextprotocol/ui': {} },
    });
  });

  it('answers a transcript read for a missing video with -32602 and the text of the cause', async () => {
    jest
      .spyOn(validation, 'validateAndDownloadSubtitles')
      .mockRejectedValue(new NotFoundError('No subtitles.'));

    const answer = await io.request({
      jsonrpc: '2.0',
      id: 2,
      method: 'resources/read',
      params: { uri: 'transcriptor://transcript/abc' },
    });

    expect(answer.error).toEqual({
      code: -32602,
      message: 'No subtitles.',
      data: { uri: 'transcriptor://transcript/abc' },
    });
  });

  it('lists the same tools as over HTTP, as stored in src/mcp-tools-contract.json', async () => {
    const answer = await io.request({ jsonrpc: '2.0', id: 2, method: 'tools/list' });

    expect(answer.result?.tools).toEqual(contract());
  });
});

describe('MCP over stdio, both eras (#86)', () => {
  it('answers server/discover at once while the GitHub release lookup still runs', async () => {
    const io = pipes();
    await startStdio({ stdin: io.stdin, stdout: io.stdout, logger: silent });
    const started = Date.now();
    const answer = await io.request(modern(1, 'server/discover'));

    expect(Date.now() - started).toBeLessThan(1000);
    expect(answer.result?.supportedVersions).toEqual([MODERN]);
    // The lookup started and has not ended.
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(lookupSignals[0].aborted).toBe(false);
    io.stdin.end();
  });

  it('serves discover, then initialize, on one connection, and logs era legacy', async () => {
    const io = pipes();
    const { logger, lines } = logLines();
    await startStdio({ stdin: io.stdin, stdout: io.stdout, logger });

    const discover = await io.request(modern(1, 'server/discover'));
    const init = await io.request(initialize(2, '2025-11-25'));
    io.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    const call = await io.request({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: badCall });

    expect(discover.result?.supportedVersions).toEqual([MODERN]);
    expect(init.result?.protocolVersion).toBe('2025-11-25');
    expect(call.result?.isError).toBe(true);
    expect(lines.filter((l) => l.msg === 'MCP tool call').map((l) => l.era)).toEqual(['legacy']);
    io.stdin.end();
  });

  it('serves 2026-07-28 tools/list and tools/call, and logs era modern', async () => {
    const io = pipes();
    const { logger, lines } = logLines();
    await startStdio({ stdin: io.stdin, stdout: io.stdout, logger });

    const list = await io.request(modern(1, 'tools/list'));
    const call = await io.request(
      modern(2, 'tools/call', {
        name: 'get_transcript',
        arguments: { url: 'https://www.facebook.com/watch?v=1', lang: 'en_US' },
      })
    );

    expect(list.result?.tools).toEqual(contract());
    expect(call.result?.resultType).toBe('complete');
    expect(lines.filter((l) => l.msg === 'MCP tool call').map((l) => l.era)).toEqual(['modern']);
    io.stdin.end();
  });

  it.each(LEGACY_VERSIONS)(
    'answers initialize %s as a plain stdio connect of the same server does',
    async (version) => {
      const viaEntry = pipes();
      await startStdio({ stdin: viaEntry.stdin, stdout: viaEntry.stdout, logger: silent });
      const plain = pipes();
      await createMcpServer({ logger: silent }).connect(
        new StdioServerTransport(plain.stdin, plain.stdout)
      );

      const [entryAnswer, plainAnswer] = await Promise.all([
        viaEntry.request(initialize(1, version)),
        plain.request(initialize(1, version)),
      ]);

      expect(entryAnswer.result?.protocolVersion).toBe(version);
      expect(entryAnswer).toEqual(plainAnswer);
      viaEntry.stdin.end();
      plain.stdin.end();
    }
  );

  it('answers server/discover with the same versions and capabilities as HTTP', async () => {
    const io = pipes();
    await startStdio({ stdin: io.stdin, stdout: io.stdout, logger: silent });
    const app = buildMcpHttpApp({ loggerInstance: silent });
    try {
      const overStdio = await io.request(modern(1, 'server/discover'));
      const response = await app.inject({
        method: 'POST',
        url: '/mcp',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'mcp-protocol-version': MODERN,
          'mcp-method': 'server/discover',
        },
        payload: modern(1, 'server/discover'),
      });
      const dataLine = response.body.split('\n').find((l) => l.startsWith('data:'));
      const overHttp = JSON.parse(dataLine?.slice('data:'.length) ?? response.body) as Line;

      expect(overStdio.result?.supportedVersions).toEqual(overHttp.result?.supportedVersions);
      expect(overStdio.result?.capabilities).toEqual(overHttp.result?.capabilities);
    } finally {
      await app.close();
      io.stdin.end();
    }
  });

  it('aborts the GitHub release lookup within 1 s after the client closes stdin', async () => {
    const io = pipes();
    await startStdio({ stdin: io.stdin, stdout: io.stdout, logger: silent });
    await io.request(modern(1, 'server/discover'));
    expect(lookupSignals).toHaveLength(1);

    io.stdin.end();
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('lookup not aborted in 1 s')), 1000);
      const done = () => {
        clearTimeout(timer);
        resolve();
      };
      if (lookupSignals[0].aborted) done();
      else lookupSignals[0].addEventListener('abort', done);
    });
  });

  it('exits with code 1 and writes nothing to stdout when yt-dlp is missing', async () => {
    ytDlpMissing();
    const exit = jest.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const io = pipes();

    await startStdio({ stdin: io.stdin, stdout: io.stdout, logger: silent });
    io.send(modern(1, 'server/discover'));
    await new Promise((resolve) => setImmediate(resolve));

    expect(exit).toHaveBeenCalledWith(1);
    expect(io.lines).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
    io.stdin.end();
  });

  it('serves without yt-dlp when YT_DLP_REQUIRED=0', async () => {
    ytDlpMissing();
    process.env.YT_DLP_REQUIRED = '0';
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const exit = jest.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    const io = pipes();

    await startStdio({ stdin: io.stdin, stdout: io.stdout, logger: silent });
    const discover = await io.request(modern(1, 'server/discover'));
    const init = await io.request(initialize(2, '2025-11-25'));

    expect(discover.result?.supportedVersions).toEqual([MODERN]);
    expect(init.result?.protocolVersion).toBe('2025-11-25');
    expect(exit).not.toHaveBeenCalled();
    io.stdin.end();
  });
});
