## Reviewing traces

Note each miss: history/bookmarks/open tabs for what was visited; the site, not search, for
anything live; `page.data()` before scraping; `siteMapper.batch` after the first identical change;
a saved ability (`[saved]`/`site.run`) before clicking; a `key` on ability writes; the
`Prompt cache` line in `graft trace`. A miss in two chats changes the ability map or a hint,
never appended guidance.

## If something fails

- "Graft is not running": open Chrome with Graft loaded. "BROWSER_OFFLINE": Chrome is
  closed or Graft is not loaded.
- A step times out: split it into smaller calls, or `browser.pool` for many pages.
- `graft context` (MCP `graft_context`) returns tab titles/URLs only when
  "Let other agents see my open tabs" is on.
- `graft mcp` adds `graft_run`, `graft_search`, `graft_routine`, `graft_context`
  (new tools next session).
