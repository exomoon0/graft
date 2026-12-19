## Executions, watchers and status

**Run `graft tools` once** for browser APIs and guidance.

- `graft repl "<code>"` or `graft tool browser_code '{"code":"..."}' --session s` runs a cell. `graft status` shows browsers, hand-offs and timeline; `graft status <execution-id>` shows its events; full MCP `graft_timeline` shows the same.
- `graft watchers create "<instruction>" --check "<browser code>"` schedules a model-free check. Manage it with `list|run|pause|resume|remove|events`.
- `graft patches list|show|enable|disable|open`: single-site Boosts and local Patch pages.
- `graft approvals list|approve|deny|handback|watch` and `graft handoff <tabId>`.
- `graft trace <session>`: recent tool calls, without arguments or secrets.
