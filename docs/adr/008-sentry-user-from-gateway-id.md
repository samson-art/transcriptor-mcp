# 008. Sentry counts users from one log per tool call, with an HMAC of the gateway user id

- Status: Accepted
- Date: 2026-11-12
- Sources: #118, #124, #189, CHANGELOG [Unreleased]

## Context

The metrics and the log lines of the server count calls, not people. One person who repeats a failing call looks like many failures. To count users, someone had to export the per-call records of the gateway and join them with the container logs by request id. That worked only while the logs of the current container existed.

The gateway in front of the hosted server sends the id of its signed-in user on each `tools/call`, in `x-mcpal-user-id`. Sentry Explore counts the distinct values of a log attribute with `count_unique`, and it filters on the other attributes.

## Decision

- `src/mcp-core.ts`, `sentryUserId`: the id is the first 16 hex characters of HMAC-SHA256 of the header value, with the secret in `SENTRY_USER_HASH_SECRET`. The header comes from the request headers that the MCP SDK gives each tool call. Without the secret or the header, there is no id.
- `src/mcp-core.ts`, `withToolErrorHandling`: a call with an id sends one Sentry log, "MCP tool call". Its attributes are `user.id`, `tool`, `outcome`, `source` and `explicit`, and also `reason`, `answer`, `platform`, `cancelled` and `vid` when they exist. It holds no address and no video id.
- `vid` is the video key of the stdout line (#189, 2026-11-29): 12 hex characters of a sha256 of the YouTube video id, or of the normalized address for a call without a video id, such as a playlist or a video on another platform. A playlist call has the key of the playlist, not of a video. A call without a valid address has no `vid`. `explicit` is true when the call passed `type` or `lang`. Both come from `toolCallLogFields`, so a Sentry row and a stdout row of one call share the key. With them, Sentry shows the calls of one user on one video: how many transcript calls a video gets, what follows a "no subtitles" answer, and whether a repeated call is pagination. The hash is not keyed: anyone with access to Sentry who knows a video can compute its key and check whether a user called it. The privacy policy says so.
- The log starts its own trace (`Sentry.startNewTrace`). With the trace id of the call, Sentry links the log to the error event and the sampled trace of that call, and their breadcrumbs hold the requested address.
- A call whose transport closed before the answer gets `outcome: error` and `cancelled: true`. A proxy cut the call, or the client left. The call keeps its own `reason`: a slow call that the edge cut and that then timed out still counts as a timeout. A cut call that worked on the server has no `reason`.
- `src/instrument.ts`: `enableLogs: true`. Nothing else calls `Sentry.logger`.
- `src/lifecycle.ts`: shutdown waits up to 2 s for Sentry, because `process.exit` skips the flush of the SDK. A shutdown that reaches `SHUTDOWN_TIMEOUT` also waits.
- The server trusts the header for the same reason as `x-request-id` in ADR 001: only the gateway reaches the listener.

Queries in Sentry Explore, Logs, with `message:"MCP tool call"`:

- All users: `count_unique(user.id)`.
- Users with any failure: the same query with `outcome:error`.
- Users with a failure that the server can fix: `reason:[busy,timeout,rate_limited,bot_check,extractor,unknown]`, plus `reason:not_found` without `answer`. The second part covers the failures where the server cannot tell the cause.
- Users whose call was cut but worked on the server: `cancelled:true` without `reason`. Most of these are slow calls that the edge cut. The server can make them faster, but it cannot tell them apart from a client that left, so the query above does not count them.

## Alternatives

- `Sentry.setUser` on the request scope. Issues then show "Users affected". The review of #124 rejected it for three reasons:
  - Error events carry breadcrumbs from the log lines of the request, with the requested addresses and search queries. A user id on the event links a person to what they asked for.
  - The request scope shares the Release Health session of the process, so the first user becomes the user of that session.
  - Without an enabled Sentry client, the scope is the same for the whole process, so the user stays on later requests.
- Count distinct users in the server, with a Redis HyperLogLog, and send only the counts as Sentry metrics. Application Metrics cannot count unique values. This keeps the id in the server, but it is custom code, and Sentry cannot slice the counts by tool or reason.
- A hashed id on every tool-call span. Exact counts need every tool call traced, at the cost of many spans per call. A log per call costs less, and Sentry does not sample logs.
- The raw id as the user id. It is a stable identifier of a person in another company's system. A keyed hash keeps the counts and does not show the id.

## Consequences

- With the secret set, Sentry holds a pseudonymous id per user in its logs. The privacy policy of the hosted Service must say so before the operator sets the secret there.
- Each tool call of a known user costs one Sentry log.
- Some failures send no log:
  - The gateway rejects some calls before they reach the server, for example with 502 or 530 during an outage.
  - The MCP SDK rejects unknown tools and bad arguments before the tool runs.
  - The SDK checks the output after the tool returns, so a call that fails that check gets an `ok` log.

  The stdout line and the Prometheus metrics have the same gaps.

- A new secret gives every user a new id. A count across the change sees each user twice.
- A short secret is easy to guess for anyone who knows one id and its hash. Use a long random secret, the same on every instance.

## Do not

- Do not send the raw header value. `src/instrument.test.ts` checks every log, event and transaction.
- Do not add the address, `addr` or `host` to the Sentry log. `src/instrument.test.ts` checks this. `vid` is the only key of a video, and it is a hash.
- Do not send the log in the trace of the call. The error-event test in `src/instrument.test.ts` then fails.
- Do not put the user on a Sentry scope. The error-event test in `src/instrument.test.ts` then fails.
- Do not turn on the request headers or the request body of `requestDataIntegration`, and keep `beforeSendSpan` in `src/instrument.ts`. `src/instrument.test.ts` guards both.
