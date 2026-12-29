## Reviewing traces

Note each miss: history/bookmarks/open tabs for what was visited; the site, not search, for
anything live; `page.data()` before scraping; `siteMapper.batch` after the first identical change;
a saved ability (`[saved]`/`site.run`) before clicking; a `key` on ability writes; the
`Prompt cache` line in `graft trace`. A miss twice changes the ability map or a hint, never guidance.

## If something fails

- "Graft is not running": open Chrome with Graft loaded. "BROWSER_OFFLINE": Chrome is closed or Graft is not loaded.
- A step times out: split it into smaller calls, or `browser.pool` for many pages.
- `graft mcp` serves `browser_code` and `catalog_search` by default; `--tools full` adds every
  browser tool, `graft_timeline`, `graft_routine`, `send_feedback` and mapped operations.

## Optional Chrome setup

Optional Chrome debugging-banner flag:

- **Windows/Linux:** add `--silent-debugger-extension-api` to the Chrome shortcut / `.desktop` launcher.
- **macOS:** keep real Chrome in the Dock; wrapper apps duplicate it. Quit Chrome, then run `open -a "Google Chrome" --args --silent-debugger-extension-api`; or use a `RunAtLoad` LaunchAgent with that flag and `--no-startup-window`.
