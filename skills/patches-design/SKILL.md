---
name: patches-design
description: Design Graft patches that feel native to an existing website or stand alone as polished local dashboards. Use for inline comparisons, table columns, site customizations, merged feeds and watcher pages, including loading, missing data and safe fallback states.
---

# Patches design

Choose the surface first. Apply the visual and data rules below to both.

Install in a checkout of this repo with `graft skill install skills/patches-design`.
`graft install` (and therefore `scripts/setup.mjs`) also installs this skill beside the
Graft skill in `~/.agents/skills` and `~/.claude/skills` when it is present in the
checkout. Standalone reference: `examples/patches/watcher-dashboard/` in the repo - adapt it for
standalone pages only. Inline Boost reference: `examples/patches/shopping-comparison/` -
variant-guarded comparison with scoped CSS, stale-response guards and cleanup. See also
`help('patches')`.

## What a Patch is (and is not)

"Patches" is the family name for lasting page upgrades, with two kinds:

- **A single-site Boost** (`browser.boosts`, `help('boosts')`) restyles or extends one
  site in the user's Chrome. That is the right tool for "hide this on that site".
- **A local Patch page** is a standalone page under
  `<dataDir>/patches/<slug>/`, served at `GET /patches/<slug>/...` on the daemon's
  loopback origin, for a dashboard, a merged feed, or a cross-site tool composed
  from each site's read APIs.

Use a local Patch page when the result should outlive one chat answer and be re-opened
or refreshed later. If the user only needs the numbers once, answer in chat instead.

## Make an inline patch look first-party

1. Inspect the real page before drawing anything. Find the closest native sibling
   with the same job. Sample its computed font, weight, line height, baseline,
   gutters, radius, rule, icon size, link, focus and theme colours. Follow the
   host's currency, date and number formatting. Reuse inherited values and live
   CSS variables so theme and density changes follow the page.
2. Put one useful fact beside the decision. For a price, align a comparison line
   with the native price and tuck the source behind a descriptive link. For a
   table, use a sortable-looking header only if sorting works. Put evidence in
   an accessible disclosure in the row. Keep original actions unobstructed.
   Skip floating panels, extra logos, nested cards and competing accent colours.
3. Scope styles to one mount. Never restyle unrelated nodes. Mount once per
   anchor, dispose listeners and observers on removal, and rebind on navigation
   or host re-render. Use only capabilities documented by `help('boosts')`.
   Never expose the daemon, secrets or privileged tools to page scripts.
4. Check a second item, a quick variant switch, reordering, reload and removal.
   Verify keyboard focus, 320px width, 200% zoom, dark mode and reduced motion.
   Compare screenshots against the unmodified page. Check alignment and legibility
   at normal size and confirm native controls still work.

## Design every data state on both surfaces

- **Loading**. Reserve the final footprint. For slow reads use a quiet static
  skeleton or a short status with `aria-busy`. Avoid flashing a spinner.
- **Verified**. Key each read by account, source, record and selected variant.
  Cancel obsolete work or reject late results by key and request generation.
  Clear prior evidence immediately when the key changes. Key offers by the selected
  variant's normalised value (colour, size), never by model alone, and keep
  variant-id parameters (such as `pid`) on offer links so each variant is fetched.
- **Empty or missing**. Only a successful, valid empty response warrants empty
  copy. Use an em dash for an unknown value. Never infer zero, stock or success.
- **Mismatch**. Name the differing fact ("Blue only" or "Different capacity").
  Suppress derived savings, winner labels and consequential actions. For
  conflicting payment evidence offer “Review” with the source record.
- **Failed read**. Never show error messages on the patch, including toasts,
  tooltips and screen-reader alerts. Preserve a safe same-key reading with its
  original “As of” time, or show a neutral placeholder. Keep refresh available.
  Never present stale evidence as actionable. Keep diagnostics outside the UI.
  Test timeout, malformed response, partial failure and recovery independently.

## Standalone pages only

The remaining file and API rules apply to local pages. Use a clear type scale,
one accent for actions, consistent spacing, tabular figures and subtle dividers.
Give the key value more visual weight than its label or timestamp. Use a table
for comparison and a list for scanning. Avoid a grid of boxes for single facts.

### Where files go and how they are served

- Data directory per platform (`help('patches')` is authoritative): macOS
  `~/Library/Application Support/Graft/data/`, Linux `~/.local/share/graft/data/`,
  Windows `%LOCALAPPDATA%\Graft\data\`, or the configured data-dir override.
- One folder per page: `<dataDir>/patches/<slug>/`. The slug must match
  `/^[a-z0-9](?:[a-z0-9_-]{0,62}[a-z0-9])?$/` - 1-64 chars, lowercase alphanumerics
  plus `-`/`_`, starting and ending alphanumeric. Reject, do not sanitise.
- `index.html` is required at the slug root; `GET /patches/<slug>/` serves it. Sibling
  files (`app.js`, `style.css`, `data.json`) are served by relative path.
- Static files are GET/HEAD only, with no directory listing, no dotfiles, and a
  symlinked slug or file escaping the patches root refused (404) - do not rely on
  symlinks.
- Find the live link any time with `graft patches url`, `graft patches open <slug>`
  (prints the link), `graft patches list`, or the `patches-connection.json` file beside
  the daemon's data files (`graft status` also shows the base link). The daemon must be
  running; nothing serves locally without it.
- The page is same-origin with the daemon's own pages, so no CORS headers are needed
  and none are added. Serve everything from the slug folder: no CDN, no web fonts, no
  third-party scripts, no external images.

## Choose the data source first

1. **A mapped read exists** (`[api]` lines, `siteMapper.operations(site)`,
   `help('sites')`): the page fetches it itself through the site-call api below and
   refreshes at zero model tokens on a manual refresh (and on load). Prefer this.
2. **Watcher history**: the page reads `GET /patches/api/watchers` for live routines,
   their latest values and recent history. No site mapping needed.
3. **No mapped read**: capture the data once (a saved read, a mapped operation or a
   browser-code cell), write it as static files (`data.json` or baked into the HTML),
   and refresh by re-running that collector and rewriting the files. Say on the page
   when the data was collected, so a stale snapshot never looks live.

Never invent a number, name or date: render only what an api answer or a collector
actually returned, and show provenance (site, operation, collected-at time) where the
shape carries it.

## The two loopback api endpoints (the only fetches a Patch may make)

Fetch with **relative, same-origin** URLs from the page - never absolute URLs, never
another origin, never arbitrary URLs:

```js
// POST /patches/api/site-call - one mapped read-only operation, zero model tokens.
// Body {site, operation, params}; answer {data, provenance:{site, operation, effect, latencyMs}}.
const response = await fetch("/patches/api/site-call", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ site: "example.com", operation: "list-items", params: {} }),
});
const { data } = await response.json();
```

- `site-call` only answers a same-origin page fetch (`Sec-Fetch-Site: same-origin`);
  cross-site calls get 403. It is read-only **by allowlist**: write, irreversible and
  not-explicitly-read operations are refused 403 before anything runs, and an unknown
  operation is 404. So a Patch can never write, pay, send or delete through it - do not
  add write buttons and do not try to route around the refusal.
- `GET /patches/api/watchers?routineId=&lastN=` returns
  `{watchers: [{routineId, title, enabled, nextDueAt, updatedAt, latest, history}]}`.
  `lastN` defaults to 10 and caps at 100; omit `routineId` for all watchers. Same
  loopback guard; a present non-local Fetch Metadata value is 403.
- Treat non-200 responses, `{error: "..."}`, invalid JSON and unexpected
  shapes as failed reads. Keep freshness independent for each source.

Refresh model: refresh on load and on a manual **Refresh** button by default. An
automatic interval is optional and only when the user wants a live board: keep it
gentle, pause it while the tab is hidden, back off after errors, and always show the
last-updated time. A refresh must never spend model tokens - if a refresh needs a
model, it belongs in a collector or a routine check, not in the page.

## Layout and polish

Aim for a page that looks finished on first open, the way the example dashboard does:

- **Structure**: `<!doctype html>`, `<html lang="en">`, `<title>`, viewport meta,
  a `<header>` with the page title, a one-line description, a `role="status"`
  (aria-live) line and the Refresh button, then `<main>` with one `<section>` per
  data source, each under its own `<h2>`. A skip link to `<main>` costs nothing.
- **Cards for records**: watcher cards (title, enabled/paused badge from real state,
  next-due and updated times, latest values as a definition list) and one card or row
  per site-call record (a title field first - `title`, then `name`, then `id` - then
  the remaining scalar fields). Responsive card grid (`auto-fit`/`minmax`), single
  column on narrow screens.
- **Refresh**: disable the button during loading and clear `aria-busy` when
  each section settles. Include a short `<noscript>` fallback.
- **Visual polish without assets**: CSS custom properties for the palette, a
  `prefers-color-scheme: dark` variant, `prefers-reduced-motion` respected,
  `:focus-visible` outlines, and colour never as the only carrier of meaning (the
  On/Paused badge is text, not just a colour). System fonts only; no external files
  beyond siblings in the slug folder.
- **Times**: render `nextDueAt`/`updatedAt` with `toLocaleString()` guarded for
  null/invalid, and put the machine value on a `<time datetime="…">` where one exists.

## Security and safety rules (non-negotiable)

- Read-only surface: the mount is GET/HEAD for files and the api is allowlist-reads
  only. Never add a form, button or fetch that writes anywhere, and never fetch
  arbitrary URLs from a Patch - the two endpoints above are the whole network surface.
- Treat every api string as untrusted data: build DOM with `textContent` /
  `createElement` (the example does this everywhere). Never use `innerHTML` with api
  data, never `eval`/`document.write`, never put api strings into `href`/`src`
  without an allowlist check, and never render raw HTML from a site.
- No credentials, tokens or session values in the page, its files or its fetches -
  the api needs none and returns `data` plus `provenance` only. Do not read cookies
  or storage, and do not log site-call `params` (they can carry the user's filters).
- Keep the page same-origin and loopback: relative fetch URLs only, no absolute
  `http(s)://` fetch targets, no CORS-requiring cross-origin calls.
- Slug and file rules above are the server's too: a bad slug is 400, escapes and
  dotfiles are 404, and other methods are 405. Design inside them instead of
  probing them.

## Build workflow

1. Pick the slug and the data source (mapped read, watchers, or collector snapshot).
   Check what a mapped site offers first (`siteMapper.operations(site)`); map the
   site if it is queried repeatedly (`help('sites')`).
2. Copy `examples/patches/watcher-dashboard/` as the starting shape (or start from
   the skeleton in that folder). Set the site and operation at the top of `app.js` -
   they are the example's `example.com` / `list-items` placeholders - and adjust the
   renderers to the real record fields.
3. Write the files under `<dataDir>/patches/<slug>/` (`index.html`, `app.js`,
   `style.css`, plus any static `data.json`). Keep everything self-contained.
4. Serve-check without a browser first: the daemon serves the slug over loopback;
   `graft patches open <slug>` prints the link to open. Confirm the title, both
   sections, and the empty/error states behave with the daemon's real answers.
5. Report: the slug, the link, which endpoints (or collector) feed it, and what a
   refresh costs (zero model tokens for site-call/watchers; a collector re-run
   otherwise). Name any field you could not map instead of guessing it.

## Example

`examples/patches/watcher-dashboard/` is a complete, polished Patch: a watcher board
plus a site-call items list, loading/empty/error states, accessible landmarks and a
Refresh button, with no network beyond the two relative api endpoints. To try it,
copy the folder to `<dataDir>/patches/watcher-dashboard/` and open
`graft patches open watcher-dashboard`; edit `SITE`/`OPERATION` in its `app.js` to a
real mapped read. Its tests fake the daemon responses - no live site is touched.
