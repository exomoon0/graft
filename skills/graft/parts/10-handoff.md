## Executions, watchers and status

**Run `graft tools` once** for every browser tool's API and guidance.

- `graft repl "<code>"` or `graft tool browser_code '{"code":"..."}' --session s` runs one
  execution in the user's Chrome. `graft status` shows Graft, connected browsers, pending
  hand-offs and the recent execution timeline; `graft status <execution-id>` shows one
  execution's events. MCP `graft_timeline` (full surface) returns the same projection.
- `graft watchers create "<instruction>" --check "<browser code>"` saves a scheduled watcher; the
  check is required and runs with no model. `graft watchers list|run|pause|resume|remove|events`
  manages it; `graft automation` is an alias, and `graft poll` / `graft trigger` / `graft watch`
  remain utilities.
- `graft patches list|show|enable|disable|open` covers lasting page upgrades: single-site Boosts
  and local Patch pages.
- `graft approvals list|approve|deny|handback|watch` and `graft handoff <tabId>` handle requests
  waiting on the user.
- `graft trace <session>` shows the last tool calls for a session (no arguments or secrets).
