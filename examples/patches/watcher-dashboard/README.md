# Watcher Dashboard — example Patch

A complete, polished local Patches page: live Graft watchers on top, one mapped
site read below, with loading, empty and error states, accessible landmarks and a
Refresh button. It is the reference shape for the `patches-design` skill
(`skills/patches-design/SKILL.md`); copy the folder and adapt it.

## See it live

1. Copy this folder into the daemon's patches directory as the slug
   `watcher-dashboard` (`<dataDir>/patches/watcher-dashboard/`, see
   `help('patches')` for the data directory on each platform).
2. Run `graft patches open watcher-dashboard` and open the printed loopback link
   (the daemon must be running).

The page fetches only two same-origin endpoints, so refreshes cost zero model
tokens: `GET /patches/api/watchers?lastN=10` and one
`POST /patches/api/site-call`. If no watchers exist yet, or the example operation
is not mapped on this machine, the page shows its empty/error states instead of a
blank panel — that is the behaviour to keep.

## Make it yours

- In `app.js`, set `SITE` and `OPERATION` (and `SITE_PARAMS` if needed) to a real
  mapped read-only operation: check with `siteMapper.operations(site)` in
  browser code, or `help('sites')`. The shipped `example.com` / `list-items`
  values are placeholders from `help('patches')`.
- Adjust `rowTitle`/`rowEntries` if the operation's records use other field names.
- Keep the rules: relative fetch URLs only, no arbitrary URLs, render with
  `textContent` (never `innerHTML` with api data), and no writes anywhere — the
  daemon refuses non-read site-calls with 403 before anything runs.

## Tests

`apps/daemon/test/patches-design-example.test.mjs` copies this folder into a
temporary patches directory, serves it with fake daemon api responses, and checks
the page, its assets, the api usage and the safety rules. No live site is touched.
