## Reviewing traces

Note each miss: history/bookmarks/open tabs for what was visited; the site, not search, for
anything live; `page.data()` before scraping; `siteMapper.batch` after the first identical change;
a saved ability (`[saved]`/`site.run`) before clicking; a `key` on ability writes; the
`Prompt cache` line in `graft trace`. A miss in two executions changes the ability map or a hint,
never appended guidance.

## If something fails

- "Graft is not running": open Chrome with Graft loaded. "BROWSER_OFFLINE": Chrome is
  closed or Graft is not loaded.
- A step times out: split it into smaller calls, or `browser.pool` for many pages.
- `graft status` shows connected browsers and the execution timeline; `graft status <execution-id>`
  shows one execution's events.
- `graft mcp` serves `browser_code` and `catalog_search` by default; `--tools full` adds every
  browser tool, `graft_timeline`, `graft_routine`, `send_feedback` and mapped operations.
