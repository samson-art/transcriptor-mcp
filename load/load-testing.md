# Load testing

The load test sends the production mix of MCP tool calls to `POST /mcp` with [k6](https://k6.io). The server runs its real code. Only `yt-dlp`, `ffmpeg` and `ffprobe` are stand-ins, so no platform gets a request.

Do not run a load test against real platforms. Caption requests use a quota per outbound IP, and a limit lasts from hours to a day ([ADR 002](../docs/adr/002-caption-rate-limit-hold.md)).

## Parts

- `load/stub/yt-dlp` is the stand-in. `ffmpeg` and `ffprobe` in the same directory are links to it. Each run waits as long as a run in production, uses the CPU time of a real run, and writes the output that the server reads. The comment at the top of the file gives the delay curves and their source.
- `load/mcp-mix.js` is the k6 scenario. It starts sessions at a fixed rate. A session is one thing that a user does: a transcript and then the two widget calls, a group of three frames, a search. The session weights give the tool mix of production.

## Run

1. Start Redis. Production uses the cache, and about half of the calls are cache hits.
2. Build and start the server with the stand-ins:

   ```bash
   npm run build
   CACHE_MODE=redis CACHE_REDIS_URL=redis://127.0.0.1:6379 make load-server
   ```

3. In a second terminal, start the load:

   ```bash
   make load-test LOAD_RATE=20 LOAD_DURATION=5m
   ```

   `LOAD_RATE` is sessions per minute. One session is 1.9 tool calls on average. With k6 on your machine, you can also run `k6 run -e BASE_URL=http://127.0.0.1:4200 -e RATE=20 load/mcp-mix.js`.

4. To find the limit, run step 3 again with a higher `LOAD_RATE` until a threshold fails. Empty Redis between runs (`redis-cli flushall`).

The server limits come from the environment of `make load-server`: `YT_DLP_MAX_CONCURRENCY` (default 4) and `YT_DLP_MAX_QUEUE` (default 8). Set them to the values of the deployment that you size.

## Read the result

- `busy` is the part of the calls that got "The server is busy". The process cap and its queue were full. The run fails at 1%.
- `failed` is the part of the calls with any other error. With the stand-ins, the only expected error is a frame call that runs past `YT_DLP_FRAME_TIMEOUT`.
- `tool_duration{tool:...}` is the time of each tool. Compare it with the same tool at a low rate: the difference is the wait for a process slot.
- `dropped_iterations` above 0 means that k6 had no free virtual user to start a session. Raise `maxVUs` in the script.

To send the k6 metrics to InfluxDB 1.x for Grafana, set `LOAD_INFLUXDB_URL` (for example `http://127.0.0.1:8086/k6`).

## What the test does not measure

- The caption quota of the platform for the outbound IP. This quota is the first limit that production reaches, and no test can measure it without the risk of a limit on that IP.
- Memory. A real yt-dlp run holds about 300 MB, and the stand-in holds almost none. Multiply 300 MB by `YT_DLP_MAX_CONCURRENCY`.
- Speech-to-text. The stand-in has no audio download, and `make load-server` turns that path off.

## Results

Run of 2026-11-29 on main after 1.5.40. The machine was an Apple M3 Pro with 11 cores. The server had `YT_DLP_MAX_CONCURRENCY=8` and `YT_DLP_MAX_QUEUE=8`, the values of the hosted deployment, and a Redis cache. Each step ran for 5 minutes.

| Sessions per minute | Tool calls | busy | p95 of all calls | Process slots in use (mean of 8) | Time with a queue |
|---:|---:|---:|---:|---:|---:|
| 5 | 46 | 0% | 26.5 s | 0.9 | 0% |
| 10 | 92 | 0% | 13.7 s | 1.4 | 0% |
| 20 | 203 | 0% | 17.3 s | 2.6 | 0% |
| 30 | 292 | 0% | 20.4 s | 4.5 | 3% |
| 40 | 387 | 0% | 17.0 s | 4.8 | 1% |
| 50 | 490 | 0% | 22.1 s | 6.2 | 25% |
| 65 | 595 | 9.6% | 21.6 s | 6.3 | 36% |
| 80 | 768 | 20.8% | 25.2 s | 6.8 | 77% |
| 100 | 944 | 24.9% | 22.5 s | 7.3 | 83% |

The limit of 8 slots with a queue of 8 is about 50 sessions per minute. That is about 95 tool calls per minute, or 30 times the busiest production hour. Above it, the server refuses calls and the time of the accepted calls stays the same.

The Node process of the server used 13 seconds of CPU for the first 1,500 calls. The child processes use almost all of the CPU.

A machine with fewer cores reaches the CPU limit before the slot limit. At 50 sessions per minute, the child processes need about 3 cores. The steps at 5 and 10 sessions have few calls, so their p95 is not stable.
