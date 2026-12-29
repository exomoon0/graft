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

| Need | Choose |
| --- | --- |
| Call from a script or another tool | Use the actual operation schema with `graft call <site> <operation> @inputs.json`, `siteMapper.call(site, operation, inputs)` or site-scoped MCP. |
| Reconcile two sources | Read each authorized source independently. Use `browser.join` on stable IDs. For scoped multi-source results inspect `browser.join.live` or `site.pipe` with a live join. Never invent grants. Keep partial, mismatched and stale rows visible. |
| Show a change over time | Compare two snapshots with `browser.join` and `{delta: true}`. For ongoing observations use Watcher history. A local Patch page can display it. Avoid shared history views across accounts until owner isolation is verified. |
| React to traffic already flowing | Use a response listener for observed traffic. For periodic checks use a Watcher. Deliver events to a subscribed MCP client or an authorized webhook. A gap in observation is unknown. |
| Continue after an alert | Your agent can use the event's record ID to open the matching page and verify its current state. A notification grants no permission to take action. |
| Let a person finish | Use a handoff for the authorized tab. A live view is read-only. For a tab handoff, `ttlSeconds` defaults to 300 (5–3600 allowed). Prefer a focused view when sharing a single control. Closing the viewer or reaching a timeout does not approve a write. Verify any uncertain result before another attempt. |

A single `siteMapper.watch` call compares observations once. It schedules nothing by itself. Use `graft watchers create` from the shell or `graft_routine` when the full MCP surface is enabled. The default MCP surface only exposes `browser_code` and `catalog_search`. Check the installed tools before promising a background alert.

For “watch me do this,” distinguish demonstration capture from a scheduled Watcher and from video recording. Check the installed capture surface before offering Teach by Doing. Limit demonstration capture to the chosen tab and origin for up to five minutes. Keep it visible and cancellable, stop at sensitive inputs, and review parameters and outcomes before reuse. Never replay a demonstrated write merely because it was observed.

Spaces, profiles and remote hosts select where work runs. Confirm the account before combining records across sites. A remote connection does not expand the user's permission. Keep secrets out of scripts, receipts, shared pages and webhook payloads.
