import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';

import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

import { parseIntFromString } from '../env.js';
import {
  buildDockerImage,
  checkRunsAsUid1000,
  getDockerBuildContext,
  getDockerfileRelativePath,
  getShouldBuildDockerImages,
  runCommand,
  runCommandWithStdin,
} from './docker-utils.js';
import { getEnvVar, isFlagSet } from './smoke-env.js';

const DEFAULT_MCP_IMAGE_NAME = 'artsamsonov/transcriptor-mcp';
const DEFAULT_MCP_PORT = 4200;
const DEFAULT_VIDEO_URL = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ';

const MCP_INITIALIZE_BODY = {
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'smoke', version: '1.0' },
  },
};

/** Every tool registered in mcp-core.ts; the transport swap must not drop any of them. */
const EXPECTED_TOOLS = [
  'get_transcript',
  'get_raw_subtitles',
  'get_available_subtitles',
  'get_video_info',
  'get_video_chapters',
  'get_video_frame',
  'get_playlist_transcripts',
  'search_videos',
  'get_comments',
  // App only: ChatGPT desktop opens a local .srt or .vtt file in it (#76).
  'open_subtitle_file',
];

export function buildMcpImageRef(): string {
  const imageFromEnv = process.env.SMOKE_MCP_IMAGE;
  if (imageFromEnv && imageFromEnv.length > 0) {
    return imageFromEnv;
  }
  const imageName = getEnvVar('DOCKER_MCP_IMAGE', DEFAULT_MCP_IMAGE_NAME);
  const imageTag = getEnvVar('TAG', 'latest');
  return `${imageName}:${imageTag}`;
}

async function waitForMcpReady(baseUrl: string, timeoutMs: number): Promise<void> {
  const fetchImpl: any = (globalThis as any).fetch;
  if (!fetchImpl) {
    throw new Error('Global fetch is not available in this Node.js runtime');
  }

  const start = Date.now();
  const delays = [500, 1000, 1500, 2000, 2000, 3000, 3000];

  for (const delay of delays) {
    const elapsed = Date.now() - start;
    if (elapsed > timeoutMs) {
      throw new Error(`MCP server did not become ready within ${timeoutMs}ms`);
    }

    try {
      const response = await fetchImpl(`${baseUrl}/health`, { method: 'GET' });
      if (response?.ok) {
        return;
      }
    } catch {
      // Connection failures expected while container is starting
    }

    await sleep(delay);
  }

  throw new Error(`MCP server did not become ready within ${timeoutMs}ms`);
}

/**
 * Reads a JSON-RPC payload from an MCP response. The transport answers a POST with either
 * `application/json` or a single `text/event-stream` frame, so both are accepted.
 */
async function readMcpBody(response: any, label: string): Promise<Record<string, unknown>> {
  const contentType = response.headers.get('Content-Type') ?? '';
  const bodyText = await response.text();

  let data: unknown;
  if (contentType.includes('application/json')) {
    try {
      data = JSON.parse(bodyText) as unknown;
    } catch {
      throw new Error(`MCP ${label} response is not valid JSON: ${bodyText.slice(0, 200)}`);
    }
  } else if (contentType.includes('text/event-stream')) {
    const dataLine = bodyText.split('\n').find((line: string) => line.startsWith('data: '));
    if (!dataLine) {
      throw new Error(`MCP ${label} SSE response has no data line: ${bodyText.slice(0, 300)}`);
    }
    try {
      data = JSON.parse(dataLine.slice(6).trim()) as unknown;
    } catch {
      throw new Error(`MCP ${label} SSE data is not valid JSON: ${dataLine.slice(0, 200)}`);
    }
  } else {
    throw new Error(`MCP ${label} unexpected Content-Type: ${contentType}`);
  }

  if (typeof data !== 'object' || data === null) {
    throw new Error(`MCP ${label} response is not an object: ${JSON.stringify(data)}`);
  }

  return data as Record<string, unknown>;
}

/** Optional Bearer for smoke tests run against a gateway that requires auth. */
function getMcpAuthHeaders(): Record<string, string> {
  const token = process.env.SMOKE_MCP_AUTH_TOKEN?.trim();
  if (!token) return {};
  return { Authorization: `Bearer ${token}` };
}

async function checkMcpStreamable(baseUrl: string): Promise<void> {
  const fetchImpl: any = (globalThis as any).fetch;
  if (!fetchImpl) {
    throw new Error('Global fetch is not available in this Node.js runtime');
  }

  const headers: Record<string, string> = {
    'content-type': 'application/json',
    Accept: 'application/json, text/event-stream',
    ...getMcpAuthHeaders(),
  };

  const response = await fetchImpl(`${baseUrl}/mcp`, {
    method: 'POST',
    headers,
    body: JSON.stringify(MCP_INITIALIZE_BODY),
  });

  if (!response.ok) {
    const text = await response.text();
    throw new Error(`MCP streamable POST /mcp failed with HTTP ${response.status}: ${text}`);
  }

  // Stateless mode issues no session: the absence of this header is the contract.
  const sessionId =
    response.headers.get('mcp-session-id') ?? response.headers.get('Mcp-Session-Id');
  if (sessionId) {
    throw new Error(
      `MCP /mcp returned an unexpected mcp-session-id (${sessionId}); the server should be stateless`
    );
  }

  const data = await readMcpBody(response, '/mcp');

  const result = (data as { result?: unknown }).result;
  if (typeof result !== 'object' || result === null) {
    throw new Error(`MCP /mcp response missing result: ${JSON.stringify(data)}`);
  }

  const r = result as { serverInfo?: unknown; capabilities?: unknown };
  if (r.serverInfo === undefined && r.capabilities === undefined) {
    throw new Error(`MCP /mcp result missing serverInfo/capabilities: ${JSON.stringify(result)}`);
  }

  // eslint-disable-next-line no-console
  console.log('[smoke] MCP streamable /mcp OK (initialize response valid, no session id)');
}

/** Every tool must be listed on a bare request, with no prior initialize on that connection. */
async function checkMcpToolsList(baseUrl: string): Promise<void> {
  const fetchImpl: any = (globalThis as any).fetch;
  if (!fetchImpl) {
    throw new Error('Global fetch is not available in this Node.js runtime');
  }

  const response = await fetchImpl(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...getMcpAuthHeaders(),
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/list' }),
  });

  if (!response.ok) {
    const text = await response.text();
    throw new Error(`MCP tools/list failed with HTTP ${response.status}: ${text}`);
  }

  const data = await readMcpBody(response, 'tools/list');
  const result = (data as { result?: { tools?: unknown } }).result;
  const tools = result?.tools;
  if (!Array.isArray(tools) || tools.length === 0) {
    throw new Error(`MCP tools/list returned no tools: ${JSON.stringify(data).slice(0, 300)}`);
  }

  const names = tools.map((tool: { name?: unknown }) => tool?.name);
  const missing = EXPECTED_TOOLS.filter((tool) => !names.includes(tool));
  if (missing.length > 0) {
    throw new Error(`MCP tools/list missing tools: ${missing.join(', ')}`);
  }

  // eslint-disable-next-line no-console
  console.log(`[smoke] MCP tools/list OK (${tools.length} tools)`);
}

/** A 2026-07-28 client starts with this probe (#85). The 2025 steps above stay as they are. */
async function checkMcpDiscover(baseUrl: string): Promise<void> {
  const fetchImpl: any = (globalThis as any).fetch;
  const response = await fetchImpl(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      Accept: 'application/json, text/event-stream',
      'MCP-Protocol-Version': '2026-07-28',
      'Mcp-Method': 'server/discover',
      ...getMcpAuthHeaders(),
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 4,
      method: 'server/discover',
      params: {
        _meta: {
          'io.modelcontextprotocol/protocolVersion': '2026-07-28',
          'io.modelcontextprotocol/clientCapabilities': {},
          'io.modelcontextprotocol/clientInfo': { name: 'mcp-smoke', version: '1.0.0' },
        },
      },
    }),
  });

  if (!response.ok) {
    const text = await response.text();
    throw new Error(`MCP server/discover failed with HTTP ${response.status}: ${text}`);
  }

  const data = await readMcpBody(response, 'server/discover');
  const versions = (data as { result?: { supportedVersions?: unknown } }).result?.supportedVersions;
  if (!Array.isArray(versions) || !versions.includes('2026-07-28')) {
    throw new Error(
      `MCP server/discover does not offer 2026-07-28: ${JSON.stringify(data).slice(0, 300)}`
    );
  }

  // eslint-disable-next-line no-console
  console.log(`[smoke] MCP server/discover OK (${versions.join(', ')})`);
}

async function checkMcpStreamableGetTranscript(baseUrl: string): Promise<void> {
  const fetchImpl: any = (globalThis as any).fetch;
  if (!fetchImpl) {
    throw new Error('Global fetch is not available in this Node.js runtime');
  }

  const videoUrl = getEnvVar('SMOKE_VIDEO_URL', DEFAULT_VIDEO_URL);
  const requestTimeoutMs = 60000;

  const initHeaders: Record<string, string> = {
    'content-type': 'application/json',
    Accept: 'application/json, text/event-stream',
    ...getMcpAuthHeaders(),
  };

  const initResponse = await fetchImpl(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: initHeaders,
    body: JSON.stringify(MCP_INITIALIZE_BODY),
  });

  if (!initResponse.ok) {
    const text = await initResponse.text();
    throw new Error(`MCP streamable initialize failed with HTTP ${initResponse.status}: ${text}`);
  }
  await initResponse.text();

  const toolsCallBody = {
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: {
      name: 'get_transcript',
      arguments: { url: videoUrl },
    },
  };

  const hasAbortController = (globalThis as any).AbortController !== undefined;
  const controller = hasAbortController ? new (globalThis as any).AbortController() : null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  if (controller) {
    timer = setTimeout(() => {
      controller.abort();
    }, requestTimeoutMs);
  }

  // The transport answers with SSE, so fetch() resolves at header time and the result arrives
  // while the body is read. The abort must stay armed until the body is fully drained.
  let callData: Record<string, unknown>;
  try {
    // No session header: each POST stands on its own.
    const callResponse = await fetchImpl(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: initHeaders,
      body: JSON.stringify(toolsCallBody),
      signal: controller?.signal,
    });

    if (!callResponse.ok) {
      const text = await callResponse.text();
      throw new Error(
        `MCP tools/call get_transcript failed with HTTP ${callResponse.status}: ${text}`
      );
    }

    callData = await readMcpBody(callResponse, 'tools/call');
  } finally {
    if (timer) clearTimeout(timer);
  }

  const result = (callData as { result?: unknown }).result;
  if (typeof result !== 'object' || result === null) {
    const err = (callData as { error?: unknown }).error;
    throw new Error(`MCP get_transcript failed: ${JSON.stringify(err ?? callData).slice(0, 400)}`);
  }

  // Tool failures come back as a normal 200 with isError, so they must be rejected explicitly.
  if ((result as { isError?: unknown }).isError === true) {
    throw new Error(
      `MCP get_transcript returned an error result: ${JSON.stringify(result).slice(0, 400)}`
    );
  }

  const structured = (result as { structuredContent?: unknown }).structuredContent;
  const transcript =
    typeof structured === 'object' && structured !== null
      ? (structured as { text?: unknown }).text
      : undefined;

  if (typeof transcript !== 'string' || transcript.length === 0) {
    throw new Error(
      `MCP get_transcript result missing structuredContent.text: ${JSON.stringify(result).slice(0, 400)}`
    );
  }

  // eslint-disable-next-line no-console
  console.log('[smoke] MCP streamable get_transcript OK');
}

/**
 * A stateless server must not open a standalone stream: GET is answered with 405 by the
 * app layer. Without that, the SDK transport would hold the connection open indefinitely.
 */
async function checkMcpGetRejected(baseUrl: string): Promise<void> {
  const fetchImpl: any = (globalThis as any).fetch;
  if (!fetchImpl) {
    throw new Error('Global fetch is not available in this Node.js runtime');
  }

  const hasAbortController = (globalThis as any).AbortController !== undefined;
  const controller = hasAbortController ? new (globalThis as any).AbortController() : null;
  const timeoutMs = 5000;
  let timer: NodeJS.Timeout | null = null;
  if (controller) {
    timer = setTimeout(() => {
      controller.abort();
    }, timeoutMs);
  }

  try {
    const response = await fetchImpl(`${baseUrl}/mcp`, {
      method: 'GET',
      headers: { Accept: 'text/event-stream', ...getMcpAuthHeaders() },
      signal: controller?.signal,
    });

    if (response.status !== 405) {
      throw new Error(`MCP GET /mcp expected HTTP 405, got ${response.status}`);
    }
    await response.text();
  } finally {
    if (timer !== null) clearTimeout(timer);
  }

  // eslint-disable-next-line no-console
  console.log('[smoke] MCP GET /mcp OK (405, no stream opened)');
}

async function checkMcpStdio(imageRef: string): Promise<void> {
  const inputLine = JSON.stringify(MCP_INITIALIZE_BODY) + '\n';
  const timeoutMs = 15000;

  // The image defaults to HTTP, so stdio has to be requested explicitly.
  const data = await runCommandWithStdin(
    'docker',
    ['run', '--rm', '-i', imageRef, 'npm', 'run', 'start:mcp'],
    inputLine,
    timeoutMs
  );

  if (typeof data !== 'object' || data === null) {
    throw new Error(`MCP stdio response is not an object: ${JSON.stringify(data)}`);
  }

  const result = (data as { result?: unknown }).result;
  if (typeof result !== 'object' || result === null) {
    throw new Error(`MCP stdio response missing result: ${JSON.stringify(data)}`);
  }

  const r = result as { serverInfo?: unknown; capabilities?: unknown };
  if (r.serverInfo === undefined && r.capabilities === undefined) {
    throw new Error(`MCP stdio result missing serverInfo/capabilities: ${JSON.stringify(result)}`);
  }

  // eslint-disable-next-line no-console
  console.log('[smoke] MCP stdio OK (the first stdout line is the initialize response)');
}

/** A client that speaks both eras over stdio gets 2026-07-28 from the image (#86). */
async function checkMcpStdioModern(imageRef: string): Promise<void> {
  const client = new Client(
    { name: 'transcriptor-smoke', version: '1.0.0' },
    { versionNegotiation: { mode: 'auto' } }
  );
  // The SDK probes on a short-lived second container, then starts this one.
  const transport = new StdioClientTransport({
    command: 'docker',
    args: ['run', '--rm', '-i', imageRef, 'npm', 'run', '--silent', 'start:mcp'],
    stderr: 'ignore',
  });
  try {
    await client.connect(transport);
    const version = client.getNegotiatedProtocolVersion();
    if (version !== '2026-07-28') {
      throw new Error(`MCP stdio auto client negotiated ${String(version)}, not 2026-07-28`);
    }
    const { tools } = await client.listTools();
    if (tools.length === 0) throw new Error('MCP stdio 2026-07-28 tools/list is empty');
  } finally {
    // An error of close() must not hide the error of connect().
    await client.close().catch(() => {});
  }

  // eslint-disable-next-line no-console
  console.log('[smoke] MCP stdio OK (an auto client negotiated 2026-07-28)');
}

/**
 * Runs MCP E2E smoke against a Docker image: native Streamable HTTP on port 4200 (the image
 * default command), then a stdio check via an explicit command override.
 * Expects the image built from Dockerfile --target mcp.
 */
export async function runMcpSmokeTest(mcpImage: string): Promise<void> {
  const mcpPort = parseIntFromString(
    getEnvVar('SMOKE_MCP_PORT', String(DEFAULT_MCP_PORT)),
    DEFAULT_MCP_PORT
  );
  if (mcpPort <= 0 || mcpPort > 65535) {
    throw new Error(`Invalid SMOKE_MCP_PORT value: ${mcpPort}`);
  }
  const mcpBaseUrl = getEnvVar('SMOKE_MCP_URL', `http://127.0.0.1:${mcpPort}`);
  const mcpContainerName =
    getEnvVar('SMOKE_MCP_CONTAINER_NAME', 'transcriptor-mcp-smoke') + `-${Date.now()}`;

  await checkRunsAsUid1000('docker', ['run', '--rm', mcpImage, 'id', '-u']);

  // eslint-disable-next-line no-console
  console.log(
    `[smoke] Starting MCP container from image ${mcpImage} on ${mcpBaseUrl} (container: ${mcpContainerName})`
  );

  // No command override: the image serves Streamable HTTP on 4200 by default.
  const mcpRunArgs = [
    'run',
    '--rm',
    '-d',
    '--name',
    mcpContainerName,
    '-p',
    `${mcpPort}:4200`,
    // The smoke decides for itself when it talks to YouTube; the background canary
    // would otherwise fetch a transcript the moment the container boots.
    '-e',
    'CANARY_INTERVAL_MS=0',
    mcpImage,
  ];

  const mcpRunResult = await runCommand('docker', mcpRunArgs);
  if (mcpRunResult.code !== 0) {
    throw new Error(
      `Failed to start MCP Docker container (exit code ${mcpRunResult.code}, signal ${mcpRunResult.signal})`
    );
  }

  try {
    await waitForMcpReady(mcpBaseUrl, 60000);
    await checkMcpStreamable(mcpBaseUrl);
    await checkMcpToolsList(mcpBaseUrl);
    await checkMcpDiscover(mcpBaseUrl);
    if (!isFlagSet('SMOKE_SKIP_TRANSCRIPT')) await checkMcpStreamableGetTranscript(mcpBaseUrl);
    await checkMcpGetRejected(mcpBaseUrl);
    await checkMcpStdio(mcpImage);
    await checkMcpStdioModern(mcpImage);
  } finally {
    // eslint-disable-next-line no-console
    console.log(`[smoke] Stopping MCP container ${mcpContainerName}`);
    await runCommand('docker', ['stop', mcpContainerName], { stdio: 'ignore' });
  }
}

export async function buildMcpImageIfNeeded(mcpImage: string): Promise<void> {
  if (!getShouldBuildDockerImages()) {
    return;
  }
  const contextDir = getDockerBuildContext();
  const dockerfileRel = getDockerfileRelativePath();
  await buildDockerImage(contextDir, dockerfileRel, 'mcp', mcpImage);
}

async function main(): Promise<void> {
  const mcpImage = buildMcpImageRef();
  await buildMcpImageIfNeeded(mcpImage);
  await runMcpSmokeTest(mcpImage);
}

const isMain =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
  await main();
  // eslint-disable-next-line no-console
  console.log('[smoke] MCP smoke test succeeded');
}
