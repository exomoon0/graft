## Executions, watchers and status

**Run `graft tools` once** for browser APIs and guidance.

- `graft repl "<code>"` or `graft tool browser_code '{"code":"..."}' --session s` runs a cell. `graft status` shows browsers, hand-offs and timeline; `graft status <execution-id>` shows its events; full MCP `graft_timeline` shows the same.
- `graft patches list|show|enable|disable|open`: single-site Boosts and local Patch pages.
- `graft approvals list|approve|deny|handback|watch` and `graft handoff <tabId>`.
- `graft trace <session>`: recent tool calls, without arguments or secrets.

## Connecting the four powers

Use the shortest route that satisfies the request. Skip any step the user doesn't need. A Patch can be entirely local. A Watcher can inspect a page without a mapped API. A known operation can run without repeating the original UI journey.

### One inventory lookup, four different requests

- **“Can we ship twelve black bags by Friday?”** Confirm quantity, variant, destination and deadline. Read the supplier table or use a verified operation. Count units available after reservations and arriving on time. Explain which warehouses were excluded. Leave the order untouched.
- **“Make that lookup reusable.”** Check for a saved operation first. If absent, start mapping before a normal search and identify the read behind it. Verify with a different SKU and compare the result with the UI under the same account. Capture alone doesn't prove replay. Stop if authentication changes, a changed input returns the original row, or a response is partial. Use the UI for unsupported steps.
- **“Put this inside my support desk.”** Author a scoped Boost for the desk. Use an authorized read path to look up the current order's SKU. Match by stable ID, preserve missing information, show the source and last successful check, and clear the old result on navigation. Test another order, reload and remove the Boost to confirm rollback. For a separate multi-site dashboard use a local Patch page instead.
- **“Tell me when we can ship all twelve.”** Schedule the same read if available. Check the exact variant, destination and deadline. Compare the sum of eligible units with 12. Ignore changes to other products and handle unknown or stale data separately from zero. For a transition alert, prove an unrelated change stays silent, 8 to 12 fires once, and a second 12 stays silent. No order is placed.

### Reuse and boundaries

| Need                               | Choose                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Call from a script or another tool | Use the actual operation schema with `graft call <site> <operation> @inputs.json`, `siteMapper.call(site, operation, inputs)` or site-scoped MCP.                                                                                                                                                                                                                                                                                          |
| Reconcile two sources              | Read each authorized source independently. Use `browser.join` on stable IDs. For scoped multi-source results use `browser.join.live` (or `site.pipe` with a live join). Stable ID keys are required — customer-name-only joins are refused. Never invent grants. Preserve `freshness` / `maxAgeMs`, `sourceFields`, `missing`, `ambiguous`, `unavailable`, and mismatched rows (never silently drop unmatched, stale, or mismatched rows). |
| Show a change over time            | Compare two snapshots with `browser.join` and `{delta: true}`. For ongoing observations use Watcher history. A local Patch page can display it. Avoid shared history views across accounts until owner isolation is verified.                                                                                                                                                                                                              |
| React to traffic already flowing   | Use a foreground listener (`"use listen"` with `page.waitForChange` or `page.waitForResponse`) for observed traffic in a kept-open tab. For periodic checks use a scheduled model-free Watcher (`graft watchers create --check` or `graft_routine`, never a sleep/while loop). Deliver events to a subscribed MCP client or an authorized webhook. A gap in observation is unknown.                                                        |
| Continue after an alert            | Your agent can use the event's record ID to open the matching page and verify its current state. A notification grants no permission to take action.                                                                                                                                                                                                                                                                                       |
| Let a person finish                | Use a focused handoff (`browser.handoff(tab, opts)` / `graft handoff <tabId>`) for the authorized single tab. `browser.liveView` / `graft live` is read-only. For a tab handoff, `ttlSeconds` is bounded: **5 s min, 300 s (5 min) default, 3600 s (60 min) max**. Closing the viewer or reaching a timeout does not approve a write. Verify any uncertain result before another attempt.                                                  |

Watcher vs listener vs one-shot check (not interchangeable):

- **One-shot delta check:** `siteMapper.watch` compares observations once and is **not** a monitor; it schedules nothing by itself.
- **Scheduled model-free Watcher:** `graft watchers create "<instruction>" --check "<browser code>"` from the shell or `graft_routine` when the full MCP surface is enabled (`--check` is required; schedule is the polling, never a `while`/`sleep` loop). The default MCP surface only exposes `browser_code` and `catalog_search`. Check the installed tools before promising a background alert.
- **Foreground listener:** `"use listen"` with `page.waitForChange` or `page.waitForResponse` while the current session keeps the page open.

For “watch me do this,” distinguish **Teach by Doing** demonstration capture from a scheduled Watcher and from video recording. Check the installed capture surface before offering Teach by Doing:

- Capture is bounded to the chosen tab and origin for up to **5 minutes** (`TEACH_CAPTURE_MAX_DURATION_MS = 300_000` ms), visible and cancellable.
- Sensitive inputs, passwords, and secrets are masked/redacted and never stored as literals; capture pauses on sensitive inputs.
- **Changed-input verification** is required before saving or reusing a demonstrated flow.
- **Implicit write replay is refused** (`write_replay_refused`): never replay a demonstrated write merely because it was observed.

Explicit limits (zero unsupported guarantees):

- **No guaranteed checkout dry-run:** `page.network.start({dryRun})` and `page.dryRun.start()` only block mutations during capture; checkout stops at `page.checkout.detect()` for `bu.handoff`.
- **CAPTCHA solving is local-only:** `captcha.solve({timeoutMs = 45000, maxStages = 3})` has no external/third-party solver API and clamps `maxStages` to 1..3; on failure it returns `handoffRequired: true` for human handoff.
- **`readOnly: true` is intent-only:** it records intent for the agent and does **not** refuse or block writes in the engine.

### Merged reliability & lifecycle contracts

- **Handoff Reliability:** sessions carry `ownerId` scoping, a `cancel` action (`cancelled` outcome), monotonic `revision` / `lastClientSeq` for reconnect recovery and stale/duplicate rejection, atomic terminal locks with exact-once `Done` wake-ups, and confirmed server acks. Timeout, close, cancel, revoke, or `Done` **always** record `verificationRequired: true` and `approved: false`.
- **Unified Media Lifecycle:** `UnifiedMediaLifecycle` runs `discover` → `select` → `inspect` → `save` → `download` with `MediaHandleRegistry` handles scoped to `{owner, sessionId, tabId, origin}` plus `epoch`. Failures return explicit `MediaUnavailableReason` codes (`drm_protected`, `protected_media`, `blob_unavailable`, `cross_origin_restricted`, `signed_url_expired`, `stale_handle`, `scope_mismatch`, etc.). DRM/protected media is refused (no bypass) and secrets/signed URLs are redacted. Existing `page.media()`, `media.inspect()`, `saveMedia()`, and `page.downloads` remain backward-compatible.
- **Universal Events in Watchers:** same daemon (no second daemon) adds typed subscriptions, scoped replay/cursors, independent delivery receipts (`events/ack`), deduplication by `eventId`, retention pruning with explicit `unknown_gap` markers across unobserved intervals, `events/unsubscribe`, bounded backpressure (`drop_oldest` / `drop_newest`), and explicit `direct_event` vs `polled_diff` source tagging.

Spaces, profiles and remote hosts select where work runs. Confirm the account before combining records across sites. A remote connection does not expand the user's permission. Keep secrets out of scripts, receipts, shared pages and webhook payloads.
