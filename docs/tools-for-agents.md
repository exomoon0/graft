# Tools for agents

`graft mcp` is a stdio MCP server over the user's own Chrome. The default surface is strictly two tools: `browser_code` and `catalog_search`. `graft mcp --help` prints the surface and tool list generated from the registry. A watcher can POST a webhook when its check passes.

Your personal agent owns planning, models, memory, and orchestration; Graft owns browser execution only (no embedded agent or model — do not put an LLM planner or long-term memory inside Graft).

## One lookup, several uses

Start with the user's outcome. Keep a one-time lookup simple. If a verified read already exists, use it directly. An operation is a reusable call, a Patch changes a surface and a Watcher runs a check over time. None requires buying, submitting or sending anything.

1. **Control.** Confirm the browser, account and allowed sites. For a repeated inventory question, begin mapping before the first search. Identify the SKU, warehouse, units and cutoff. Distinguish physical stock from available stock.
2. **Program.** Find a supported read with `catalog_search`. Inspect its schema. Change the SKU and compare the returned warehouse rows with the normal interface. Reject a stale, partial or mismatched response. Fall back to the browser if needed. From the shell use `graft call <site> <operation> @inputs.json` with the actual names. Inside browser code use `siteMapper.call(site, operation, inputs)`. Never assume the operation is named after the button.
3. **Modify.** For a local cross-site view, use the Patch page read interface below. Join the authorized order and stock rows on a stable SKU and warehouse key. Keep unmatched rows visible. For an inline stock column use a scoped Boost with an approved read path. A site's page scripts should never receive another site's credentials. Reload and then disable the Patch to verify the original UI returns.
4. **Observe.** For an alert, schedule a read for the same account, SKU and warehouse. Compare available units against the requested threshold. Test an unrelated warehouse, a crossing and an unchanged repeat. Treat expired sessions and missing rows as unknown. A response listener sees matching traffic while browsing. A scheduled check can look again later while the browser and daemon are available.

A local Patch page can display Watcher data. A Watcher can also report to an MCP client or webhook without any Patch. An alert can prompt the personal agent to open a tab for review. It grants no new authority. Use a handoff when the human must take control. Keep machine and account selection explicit across remote hosts and Spaces.

## Live Joins, Teach by Doing, Watcher vs listener, and explicit limits

- **Live Joins (`browser.join.live` / `site.pipe` liveJoin):** Join rows across separate authenticated contexts using **stable ID keys** — customer-name-only joins are refused. Always preserve `freshness` / `maxAgeMs`, `sourceFields`, `missing`, `ambiguous`, `unavailable`, and mismatched rows (never silently drop unmatched, stale, or mismatched rows).
- **Teach by Doing (demonstration capture):** Bounded to the chosen tab and origin for up to **5 minutes** (`TEACH_CAPTURE_MAX_DURATION_MS = 300_000` ms), visible and cancellable. Passwords and secrets are masked/redacted and never stored as literals. Perform **changed-input verification** before saving or reusing. **Implicit write replay is refused** (`write_replay_refused`).
- **One-shot check vs Watcher vs listener:** `siteMapper.watch` is a **one-shot single delta check** (not a monitor). Ongoing background checks use a **scheduled model-free Watcher** (`graft watchers create "<instruction>" --check "<browser code>"` or `graft_routine` on full MCP; never a `while`/`sleep` loop). Reacting in the current session while a page stays open uses a **foreground listener** (`"use listen"` + `page.waitForChange` / `page.waitForResponse`).
- **Scoped handoff TTL & carryover policy:** `browser.handoff(tab, opts)` / `graft handoff <tabId>` opens an interactive single-tab viewer (`ttlSeconds`: **5 s min, 300 s / 5 min default, 3600 s / 60 min max**). `browser.liveView` / `graft live` is read-only. Signed-in local paired Chrome uses scoped `carryover` (only with human approval on the card; never copy cookies directly); fresh login/2FA/DBSC/CAPTCHA uses `handoff`; a datacenter anti-bot loop during remote `handoff` falls back to local sign-in + scoped `carryover`.
- **Explicit non-guarantees:**
  - **No guaranteed checkout dry-run:** `page.network.start({dryRun})` and `page.dryRun.start()` only block mutations during capture; checkout stops at `page.checkout.detect()` for `bu.handoff`.
  - **CAPTCHA solving is local-only:** `captcha.solve({timeoutMs = 45000, maxStages = 3})` uses no external/third-party solver API and clamps `maxStages` to 1..3; on failure it returns `handoffRequired: true`.
  - **`readOnly: true` is intent-only:** it records intent for the agent and does **not** refuse or block writes in the engine.
- **Unified Media Lifecycle:** `UnifiedMediaLifecycle` standardizes `discover` → `select` → `inspect` → `save` → `download` over `MediaHandleRegistry` handles scoped to `{owner, sessionId, tabId, origin}` plus `epoch`. Unavailable or refused items report explicit `MediaUnavailableReason` codes (`drm_protected`, `protected_media`, `blob_unavailable`, `cross_origin_restricted`, `signed_url_expired`, `stale_handle`, `scope_mismatch`, etc.). DRM/protected media is refused (no bypass) and secret/signed URLs are redacted (`redactMediaUrl`, `redactMediaHeaders`, `redactMediaText`). Existing `page.media()`, `media.inspect()`, `saveMedia()`, and `page.downloads` stay backward-compatible.

## Catalog

`--tools full` (alias `all`) lists every browser tool (`browser_code`, `browser_tabs`, `browser_context`, `browser_identity`, `browser_handoff`, `crawl`, `site_mapper`), `browser_action`, `graft_routine`, `graft_timeline`, `graft_remote_readiness`, `graft_remote_carryover`, `send_feedback`, and each mapped operation and saved ability as its own tool. `--tools legacy` (alias `five`) keeps the older `browser_code`, `graft_find`, `graft_call` surface. `--tools data` (alias `memory`) is read-only over browser data / history.

A name looks like `site__amazon_in__searchProducts`: the site, then the operation or ability. The input schema is that call's parameters. The description says what it returns.

Each tool has an effect, `read`, `write` or `irreversible`:

- GET is read. POST, PUT and DELETE are write.
- Payment, checkout, delete-account, send and submit are irreversible.
- An override on the operation, ability or routine replaces that guess.

Annotations follow the effect. `readOnlyHint` is true for a read. `destructiveHint` is true only for an irreversible call.

## Restrictions

Browser-driven runs apply Graft's local ads-and-tracking filter (network blocking, exceptions, cosmetic hiding, local replacement resources) by default; opt out for a run with `--no-ad-block` or `GRAFT_AD_BLOCK=0`, or persistently with `graft settings set adBlock=false` / SDK `adBlock: false`. Blocked counts appear in cell receipts (`adBlock`) and site health counters.

The API pause after a bot check, the human volume cap, API pacing and the 10-minute `429` slowdown are protections, not permissions. A call answer may carry `restrictionNotices`: `{code, restriction, reason, overridable, howToOverride, plainEnglish}`. Relay the plain sentence, then lift the restriction when the user asks.

- `site_restrictions` shows what is in force and lifts it: `{site, unpauseApi?, volumeCap?, pace?, clear429?, persist?}`. `volumeCap` is `off`, `reset` or `{readsPerMinute, writesPerSecond, lanes}`; `pace` is `reset` or `{perSecond, burst}`.
- The same object can ride on one call as `restrictions` (for example `call_operation`), applied to that call only.
- In Graft and its tool: `site_mapper action=restrictions` and `graft restrictions <site>` with the same fields.

A write runs in the site's visible page tab, not a hidden API: the tool says why in plain English and does not wait for a second confirmation. The `irreversible` confirmation above is unchanged.

`catalog_search` takes `{query}` and returns the matching tools. When the catalog changes, the server sends `notifications/tools/list_changed`.

Any tool call may carry an optional `intent` string (your purpose, in your words; capped at 200 chars). It is stripped before the call runs, never sent to a site or page, and never logged. To report a bug or friction, call `send_feedback {kind, summary, tool?, repro?}` (on the full surface only): it appends one masked record to `mcp-feedback.jsonl` in Graft's data directory and sends nothing anywhere.

`graft mcp --site <domain>` (also the positional `graft mcp <site>` form) is a focused integration server for that one mapped site only: its operations and saved abilities as short, deterministic, typed tools (no `browser_code`, no `catalog_search`, no other site's operations, abilities or skill resource), failing cleanly if the site is unmapped or has no operations/abilities. It works over stdio and with `--http`, `--tunnel` and `--funnel` plus the same bearer/OAuth, remote-profile, blocked-site, confirmation/task, receipt and redaction paths; `graft mcp --http --site <domain> --tunnel` is a one-site remote MCP URL. Mapped operation tools accept the optional `shape` argument to project the answer through a saved output shape.

## Saved output shapes

A shape is a named projection for one mapped site operation, saved in the site's `shapes.json` beside its model (atomic 0600 writes, versioned schema, paths only — never values or credentials). `graft sites shape set <site> <op> <name> --fields "id,title,items.*.name"` (or `--fields '{"short":"items.*.name"}'` with nested output mappings), then `shape get`, `shape list` and `shape delete` inspect or remove it; every shape subcommand accepts `--json`. Apply one with `graft call <site> <op> --shape <name>`, the `shape` argument on MCP mapped tools, or code-mode `siteMapper.call(site, op, params, {shape:name})` (define/inspect with `site.shape.set/get/list/delete`). Dot and bracket paths work, `*` maps every array item or object value in order, every mapped output key is always present, missing paths and non-JSON values are `null`, and an unknown shape name fails closed before any request with the available names or a shape-set hint.

## Watchers

`graft watchers create "<instruction>" --check "<browser code>"` schedules a watcher. `--check` is required: a watcher without an executable check is refused at creation instead of failing later. `graft watchers list|run|pause|resume|remove|events|history` manages and reads them; `graft automation` and `graft routine` are hidden aliases; `graft poll`, `graft trigger` and `graft watch` remain utilities for HTTP diffs, browser-event reflexes and mapped-site new-item reads.

- `--browser <name>` pins the connected Chrome profile the check and the run use.
- `--webhook <url>` POSTs `{id, routineId, title, value, firedAt}` as JSON when the check passes, with `X-Graft-Delivery: <id>` so a receiver can drop a repeat. `--webhook-secret` adds `X-Graft-Signature: t=<unix>,v1=<hex>`, where `<hex>` is HMAC-SHA256 of the string `<t>.<body>` keyed by the secret (reject an old `t` and a seen `id`). A first try is immediate, then 10 s, 1 m, 5 m, 30 m and 2 h later before it gives up; a 3xx is not followed. The run records delivered or failed.
- `--webhook-only` delivers the webhook silently (no attention alert).
- `--effect read|write|irreversible` overrides the inferred effect.

The webhook fires when the check passes. A watcher without an executable check is rejected at creation. The same fields exist on the routine tool (`graft_routine` / `graft tool routine`).

Every check, pass or fail, also records its values in a SQLite time series (`watcher_history` in the daemon's `graft.sqlite`, indexed by watcher and time). Each scalar field of a check value is a point under its field name, so `{price: 2499}` answers `field: "price"` long after the check last ran. A `summary` or `diff` field on the check result is kept too.

- `watcher.history(name, {limit?, since?, until?, field?, lastN?, bucketMs?, raw?})` in `browser_code` reads any watcher's history by name or routine id. `graft watchers history <name|watcherId> [--limit N] [--since ...] [--until ...] [--json]` and `graft_routine` / `graft tool routine` `action: "history"` are the same query. It returns `{watcher: {routineId, title, ...}, kind: "entries", count, entries}` oldest first; each entry has `ts`, `at`, `outcome` (`fired`/`unmet`/`failed`), `met`, `site`, `error?`, `values`, `summary?`, `diff?` (explicit diff or changes vs the previous entry) and `changes?`. `bucketMs` returns `{kind: "buckets", bucketMs, buckets: [{bucketStart, count, numericCount, min, max, mean}]}`; `raw: true` returns raw points. `limit` defaults to 100 and caps at 1000; `since` is inclusive and `until` exclusive (ISO time or epoch ms; a date-only `until` includes that UTC day); `field` filters one extracted field.
- Redaction and retention: secret-named fields lose their value; bearer/JWT/API keys, cards, one-time codes and cookies in text are scrubbed; values clip at 500 chars. Retention keeps 90 days and at most 10,000 points per watcher, pruned as checks run (and on daemon startup). Unknown watcher names error with the list command; an empty history returns zero entries (the CLI prints a note). History is generic site data, never personal or conversation memory. Deleting a routine (soft delete) retains its history.

## MCP Events

`graft mcp` advertises the `io.modelcontextprotocol/events` extension. Every routine whose check passes is written to a durable event log (`mcp-events.jsonl` in the data directory) and served as events.

| Stream                 | Fires when                                            |
| ---------------------- | ----------------------------------------------------- |
| `graft/routine.fired`  | any of the below                                      |
| `graft/watcher.fired`  | a scheduled watcher's check passed                    |
| `graft/listener.fired` | a response-listener routine heard a match             |
| `graft/webhook.fired`  | a routine with a webhook fired (the POST is sent too) |

- `events/list` returns the streams and their payload schema.
- `events/subscribe {name, filter?: {routineId?, site?}, cursor?, dropPolicy?}` returns `{subscriptionId, cursor}`. Without a cursor it starts at the newest event. While connected, each new match is pushed as `notifications/events/emitted`. Bounded backpressure uses `drop_oldest` (default) or `drop_newest`.
- `events/poll {subscriptionId}` or `{name, filter?, cursor, limit?}` returns `{events, cursor, hasMore}`. Cursors are monotonic integers (as strings). Pass the returned cursor back to resume, across restarts of either side.
- `events/ack` records independent delivery receipts without mutating other subscribers' cursors.
- `events/unsubscribe {subscriptionId}`.

Each event carries a stable `eventId` for deduplication (caller `idempotencyKey` takes precedence) and explicit source provenance: `direct_event` (live push) vs `polled_diff` (polling comparison). Retention pruning and unobserved intervals emit explicit `unknown_gap` markers so consumers never mistake missed time for silence. Everything runs inside the existing daemon (no second daemon). Each event's `data` is `{routineId, site, title, value, firedAt, cursor}`. Payloads are scrubbed when written and again when served: secret-named keys (password, token, otp, cookie, cvv, …), bearer tokens, JWTs, API keys, card numbers and one-time codes become `<redacted>`.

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

## Forms, sign-in and paused tabs

- `page.form()` lists the visible, enabled forms on the page as typed fields (name, label, type, current value, options, required, submit control); `page.fillForm({labelOrName: value}, {submit, expect})` fills one in a single call, matching keys by name first, then label. An ambiguous key fails `FORM_FIELD_AMBIGUOUS` before anything is filled. Submit uses the form's own control when `submit: true`; the click ladder retries once by coordinate only when the click provably changed nothing, then fails `FORM_SUBMIT_NO_RESPONSE`. A disabled submit fails `FORM_SUBMIT_DISABLED`. See `help('forms')`.
- `captcha.inspect(bounds?)` detects visible challenge widgets in the current tab and returns `{detected, challenges: [{stage, autoSolvable, needsVision, bounds}], imagePath?}` with a tight cropped challenge image; stages are `checkbox`, `turnstile`, `managed-challenge`, `slider` and `image-grid`. `captcha.solve({timeoutMs = 45000, maxStages = 3})` is local-only (no third-party solving APIs or ML runtimes): it uses ordinary DOM inspection and human-shaped mouse motion for simple checkbox, Turnstile and slider stages, strictly clamps `maxStages` to 1..3, refuses to repeat a rejected stage, and returns `{solved, handoffRequired, reason, ...}` with `handoffRequired: true` when a person is needed. See `help('captcha')`.
- `{bringToFront: true}` on `bu.signIn()` or `page.bringToFront({bringToFront: true})` is an explicit opt-in for password-manager autofill, which skips hidden tabs. Without it, sign-in never fronts its tab on the normal path and a plain `page.bringToFront()` is held back in background mode. Hand-offs are notification-first by default (`graft settings set handoffMode=notify`): the extension icon shows the pending count, a compact popup lists safe origin, agent/task and plain reason with Open tab / Resume / Dismiss, and an optional privacy-safe desktop notification is controlled by `handoffNotifications`; `handoffMode=focus` is the explicit focus opt-in and `handoffMode=quiet` returns a structured blocker for unattended runs.
- Tabs paused on the user (sign-in, human check, go-ahead, hand-off) collect in the loopback `/approvals` inbox. Its link is written to `approvals-connection.json` in the data directory (mode 0600, like `core-connection.json`). Approve/Cancel answer through the same waiting-queue resolve the CLI uses; Hand Back only brings the tab forward and leaves the entry waiting.
- `browser_tabs` returns `{identity, tabs}` and `browser_context` returns `identity`, where `identity` is the real observed `{hostName, profileName, clientInstanceId}` of the connected browser even when no tabs are open; `browser.identity.connection()` in `browser_code` and the full-surface `browser_identity` tool return the same fields (profileName is `null` when the profile has no assigned name, never an invented label).
- `graft handoff <tabId>` opens a single-use, expiring live viewer for one tab (ids from `graft tabs`); while it is open the agent pauses on that tab, and Hand Back in the viewer (or `graft handoff stop <id>`, expiry, or closing the viewer) resumes it on the same tab. Handoff sessions enforce `ownerId` scoping, support a `cancel` action (`cancelled` outcome), track monotonic `revision` and `lastClientSeq` for deterministic reconnect recovery and stale/duplicate event rejection, use atomic terminal locks with exact-once `Done` wake-ups, and rely on confirmed server acks. Timeout, close, cancel, revoke, or tapping `Done` **always** records `verificationRequired: true` and `approved: false` so the waiting agent re-verifies page state. `--bind` names the one address to serve on (loopback by default; a named private address of this machine also works). `--public-url https://host/prefix` serves the printed link over HTTPS behind Tailscale Serve or a reverse proxy and preserves the path prefix (secure context for WebAuthn/password-manager autofill); `--reconnect-grace <seconds>` (default 60) keeps a viewer-cookie reconnect window across refresh, prefetch and short WebSocket blips. `--tunnel` additionally spawns a zero-config ephemeral public tunnel and prints its URL: anyone holding that link can drive the tab until it is spent or expires, so share it like a password. Expired/spent links return a clean HTML status page. From `browser_code` or MCP, `await browser.handoff(tab, {bind?, publicUrl?, ttlSeconds?, reconnectGraceSeconds?})` (full-surface tool `browser_handoff {tabId, ...}`) opens the same interactive viewer with structured output `{id, url, link, expiresAt, ttlSeconds, bind, mode, tab}`; validation of tab, bind, publicUrl and ttlSeconds is fail-closed and the token-bearing link is never logged or persisted. `browser.liveView` stays the separate read-only viewer for pushed rows/frames.

## Patches

"Patches" is the family name for lasting page upgrades. `graft patches list|show|enable|disable|open` covers both kinds; `graft boosts` stays as an alias for Boost save/get/remove/enable. It has two kinds, and only the second is new:

- **A single-site Boost** is one kind of Patch: the existing boosts engine (`browser.boosts`, the `GM_*` userscript API, `help('boosts')`). Its internal API, types and file names are unchanged by this naming.
- **A local Patch page** is the other kind: plain HTML/JS files under `<dataDir>/patches/<slug>/`, served by the daemon at `GET /patches/<slug>/...` on its loopback origin (the base link is written to `patches-connection.json` in the data directory). `GET /patches/<slug>/` serves `index.html`. The page is read-only static content: no writes, no execution by the daemon, no directory listing, no dotfiles, and a symlinked slug or file whose real path escapes the patches root is refused. Because it is served from the same loopback origin the daemon's own pages use, no CORS headers are needed and none are added. See `help('patches')` for the slug rule and the data directory on each platform.

For a custom dashboard, a merged feed or a cross-site tool, reuse each site's read APIs first: call the mapped operation where one exists, and for an unmapped site visit it briefly to capture its reads, then map it. Compose those reads as static plain HTML/JS under `patches/<slug>/`. For mapped reads the page can refresh itself at zero model tokens by fetching `POST /patches/api/site-call` (same-origin page fetches only, behind the loopback guard, read-only by allowlist) or `GET /patches/api/watchers` on its own origin; `help('patches')` gives the shapes. Data with no mapped read is refreshed by re-running the collector that generated it (a saved read, a mapped operation or a browser-code cell) and rewriting the files.

To design such a page, use the packaged `patches-design` skill (`skills/patches-design/SKILL.md`, installed by `graft install` beside the Graft skill, or by hand with `graft skill install skills/patches-design`): slug and file rules, the two api endpoints, layout and accessibility polish, loading/empty/error states, and the read-only security rules (relative same-origin fetches only, render with `textContent`, never fetch arbitrary URLs). Its reference implementation is `examples/patches/watcher-dashboard/` — copy that folder into `<dataDir>/patches/watcher-dashboard/`, point `SITE`/`OPERATION` in its `app.js` at a real mapped read, and open it with `graft patches open watcher-dashboard`.

## Execution timeline

`graft status` shows Graft, connected browsers, pending hand-offs, the Patches link, raw observed per-site request counters and the recent execution timeline. The site counters are facts only — recent success count, 429 count, error count and median latency from the low-level `browser.fetch`/page-request boundary (rolling last 100 observations per site) — shown only here and in `graft doctor` (both with `--json`); there is no retry policy, alert, memory or dashboard. `graft status <execution-id>` prints every event of one execution; `--json` returns the projection. The timeline projects CLI cell runs (`cli-journal.jsonl` and `execution-events.jsonl`), watcher/handoff events (`mcp-events.jsonl`) and remote task journal entries (`remote-task-journal.jsonl`). On MCP the full surface exposes `graft_timeline {executionId?, limit?}` with the same projection. There is no dashboard.

To share a run without sharing its logs, use `graft trace export latest --format md` or
`graft trace export latest --format html --out receipt.html`. Replace `latest` with a run ID from
`graft status` to select one explicitly. Markdown can be pasted into an audit or PR; HTML opens
offline. This exports only local records, never publishes, and does not overwrite a file.

The export separates an observed page read from a checked website outcome. A hand-back is not
proof that a write or payment happened. Older runs may lack evidence; the export says
`unknown` rather than inferring success. Site domains are included when recorded, but full URLs,
profile/account details, request IDs, inputs, page contents and human answers are left out.
Review the receipt before sharing.

## Spaces, profiles and network checks

`graft space` manages named working lanes over the existing managed Chrome profile building block:

- `graft space use [name]` defaults to the shared Space, which uses the existing signed-in Chrome profile and session/tab-group lane with no duplicate profile. An exclusive SQLite lease with TTL and heartbeat keeps one worker/agent as owner; `graft space stop [name]` releases it, expiry and dead-owner crash takeover are clean, and a live conflict returns `SPACE_LOCKED` with the holder and expiry.
- Passing `--proxy` or `--isolated` on `graft space create <name>` makes an isolated Space that binds a dedicated managed profile (`space-<name>`) underneath, with its own cookies, storage, guard-proxied routing, timezone (TZ) and locale (`--lang`).
- `graft space list|stop|remove|health` manage and inspect Spaces; `health` reports signed-in, logged-out, blocked, locked, stopped, offline or unknown from live leases and observed browser facts.
- `graft space doctor [name]` and `graft proxy check` report exit IP, country/city, offline ASN classification (residential/datacenter/VPN/unknown), timezone/locale match and WebRTC/DNS leak status using only free public sources (Cloudflare trace and ipwho.is), never paid APIs. Unobserved facts are reported as unknown/unsupported. When a Space's browser is connected the doctor probes through that profile; otherwise it checks the shell route.
- `graft space seed <name> --from-browser <browser> --source-profile <name> --domain <host> [--domain ...]` is a host-only CLI-only thin wrapper over scoped `graft cookies sync`. It never prints cookie values, refuses remote hosts, is not an MCP/LLM tool, and only works for isolated Spaces (the shared Space has no duplicate profile).
- `graft browsers` remains the connected/managed profile command; `graft profile` is a backwards-compatible alias for managed profile actions (`list`, `create`, `launch`, `open`, `stop`, `ensure`, `remove`) while preserving the older single-profile `path`, `install`, `proxy` and nameless `launch` actions.

## Daemon libraries (not agent-callable)

These shipped as daemon modules. At this commit they have no CLI command, MCP tool or `browser_code` surface, so agents cannot call them; they are listed here so the record stays accurate:

- Read-only IMAP OTP fetch (`packages/utilities/src/imap-otp.ts`): TLS IMAP4rev1 subset using `EXAMINE` and `BODY.PEEK` only, so mail is never marked seen or mutated; credentials stay in memory and are scrubbed from errors. Fast OTP (`graft otp fill`, `bu.fillCode`) remains the default and connects no mailbox; the optional local CLI helper `graft otp fetch --imap` takes the password only from `GRAFT_IMAP_PASSWORD` or stdin, uses bounded timeouts, and is never an MCP tool.
- Host-bound secret fetch (`apps/daemon/src/secret-fetch.ts`): a secret registered for exact host bindings is attached only over HTTPS to those hosts, resolved at send time, kept out of audit records and sanitized responses; cross-host, cross-port and downgrade redirects are refused.
- Encrypted session bundles (`apps/daemon/src/session-sync.ts`, `apps/daemon/src/session-sync-cdp.ts`): AES-256-GCM with a scrypt-derived key, fresh salt/IV per write, 0600 files, fail-closed decryption, and CDP export/import of cookies/storage with counts-only inspection.
