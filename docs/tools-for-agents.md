# Tools for agents

`graft mcp` is a stdio MCP server over the user's own Chrome. Mapped sites and saved abilities are tools with typed inputs. A routine can POST a webhook when its check passes.

## Catalog

Besides `browser_code`, `browser_tabs`, `crawl` and `site_mapper`, the server lists each mapped operation and each saved ability as its own tool.

A name looks like `site__amazon_in__searchProducts`: the site, then the operation or ability. The input schema is that call's parameters. The description says what it returns.

Each tool has an effect, `read`, `write` or `irreversible`:

- GET is read. POST, PUT and DELETE are write.
- Payment, checkout, delete-account, send and submit are irreversible.
- An override on the operation, ability or routine replaces that guess.

Annotations follow the effect. `readOnlyHint` is true for a read. `destructiveHint` is true only for an irreversible call.

## Restrictions

The API pause after a bot check, the human volume cap, API pacing and the 10-minute `429` slowdown are protections, not permissions. A call answer may carry `restrictionNotices`: `{code, restriction, reason, overridable, howToOverride, plainEnglish}`. Relay the plain sentence, then lift the restriction when the user asks.

- `site_restrictions` shows what is in force and lifts it: `{site, unpauseApi?, volumeCap?, pace?, clear429?, persist?}`. `volumeCap` is `off`, `reset` or `{readsPerMinute, writesPerSecond, lanes}`; `pace` is `reset` or `{perSecond, burst}`.
- The same object can ride on one call as `restrictions` (for example `call_operation`), applied to that call only.
- In Graft and its tool: `site_mapper action=restrictions` and `graft restrictions <site>` with the same fields.

A write runs in the site's visible page tab, not a hidden API: the tool says why in plain English and does not wait for a second confirmation. The `irreversible` confirmation above is unchanged.

`catalog_search` takes `{query}` and returns the matching tools. When the catalog changes, the server sends `notifications/tools/list_changed`.

Any tool call may carry an optional `intent` string (your purpose, in your words; capped at 200 chars). It is stripped before the call runs, never sent to a site or page, and never logged. To report a bug or friction, call `send_feedback {kind, summary, tool?, repro?}` (on the default and full surfaces): it appends one masked record to `mcp-feedback.jsonl` in Graft's data directory and sends nothing anywhere.

`graft mcp <site>` is that one site, with short tool names.

## Watchers

`graft automation create "<instruction>"` schedules a routine.

- `--browser <name>` pins the connected Chrome profile the check and the run use.
- `--webhook <url>` POSTs `{id, routineId, title, value, firedAt}` as JSON when the check passes, with `X-Graft-Delivery: <id>` so a receiver can drop a repeat. `--webhook-secret` adds `X-Graft-Signature: t=<unix>,v1=<hex>`, where `<hex>` is HMAC-SHA256 of the string `<t>.<body>` keyed by the secret (reject an old `t` and a seen `id`). A first try is immediate, then 10 s, 1 m, 5 m, 30 m and 2 h later before it gives up; a 3xx is not followed. The run records delivered or failed.
- `--webhook-only` delivers the webhook and does not start the agent.
- `--effect read|write|irreversible` overrides the inferred effect.

The webhook fires when the check passes. A routine with no check runs the agent on its schedule and does not POST. The same fields exist on `create_routine` and `update_routine`.

Every check, pass or fail, also records its values in a SQLite time series (`watcher_history` in the daemon's `graft.sqlite`, indexed by watcher and time). Each scalar field of a check value is a point under its field name, so `{price: 2499}` answers `field: "price"` long after the pin on home moved on.

- `watcher_history {routineId, field?, since?, until?, lastN?, bucketMs?}` (the chat's own routines only): raw points oldest first by default (100 points, the store caps any reply at 1000), the newest N with `lastN`, or `count`/`min`/`max`/`mean` per `bucketMs` bucket. `since` is inclusive and `until` exclusive, both ISO times.
- Retention: points are kept until pruned explicitly; deleting a routine (soft delete) retains its history, like its runs. There is no automatic background prune.

## MCP Events

`graft mcp` advertises the `io.modelcontextprotocol/events` extension. Every routine whose check passes is written to a durable event log (`mcp-events.jsonl` in the data directory) and served as events.

| Stream                 | Fires when                                            |
| ---------------------- | ----------------------------------------------------- |
| `graft/routine.fired`  | any of the below                                      |
| `graft/watcher.fired`  | a scheduled watcher's check passed                    |
| `graft/listener.fired` | a response-listener routine heard a match             |
| `graft/webhook.fired`  | a routine with a webhook fired (the POST is sent too) |

- `events/list` returns the streams and their payload schema.
- `events/subscribe {name, filter?: {routineId?, site?}, cursor?}` returns `{subscriptionId, cursor}`. Without a cursor it starts at the newest event. While connected, each new match is pushed as `notifications/events/emitted`.
- `events/poll {subscriptionId}` or `{name, filter?, cursor, limit?}` returns `{events, cursor, hasMore}`. Cursors are monotonic integers (as strings). Pass the returned cursor back to resume, across restarts of either side.
- `events/unsubscribe {subscriptionId}`.

Each event's `data` is `{routineId, site, title, value, firedAt, cursor}`. Payloads are scrubbed when written and again when served: secret-named keys (password, token, otp, cookie, cvv, …), bearer tokens, JWTs, API keys, card numbers and one-time codes become `<redacted>`.

## MCP Tasks

`graft mcp` advertises `io.modelcontextprotocol/tasks`. A task is a tool call or a watch that runs in the background.

- Start one with `tasks/create {name, arguments}`, or add `task: {ttl?}` to a `tools/call` to get `{task}` back instead of the result.
- `name: "graft_watch"` with `{name?, filter?, cursor?}` completes on the next matching event.
- `tasks/get {taskId}`, `tasks/list`, `tasks/cancel {taskId}`. `tasks/result {taskId}` waits for the end and returns the tool result, or an error if it failed or was cancelled.
- Status is `working`, `input_required`, `completed`, `failed` or `cancelled`. Every change is pushed as `notifications/tasks/status`.
- `input_required` carries `inputRequest {kind, message, requestedSchema?}`. `kind: "confirm"` is the cliff edge before an irreversible call, shown as a confirmation card: the action, its site, and a masked payload summary (token shapes and secret-named values redacted; the raw arguments are not echoed). Answer `tasks/input {taskId, response: {confirm: true}}` to run it once; anything else — cancel, a failed ask channel, or no answer within the card timeout (5 minutes, `GRAFT_CONFIRM_TIMEOUT_MS` overrides) — fails the task with a `USER_CANCELLED` error and does not run it. The timeout defaults to Cancel: no confirm, no execution. Reversible (`read`/`write`) calls never get a card. A payload carrying a sealed-secret handle or a raw credential stays prohibited outright — the card is not a way to confirm it away — and the other standing gates (blocked sites, restrictions) are unchanged: the card only ever adds this question. `kind: "sign_in"` means the call came back unauthorised: sign in, then answer to retry once.
- Tasks are saved in `mcp-tasks.json`. A task that was running when the server stopped reads as `failed` afterwards. Results are scrubbed like events.

## Tool discovery

The catalog is re-read every five seconds (`GRAFT_CATALOG_POLL_MS`). A new or re-saved site operation, ability or replay, or a changed schema or effect, sends `notifications/tools/list_changed`, so a connected agent sees it without restarting.
