## Browser code in one minute

`graft repl "<code>"` (or `browser_code`) runs JavaScript in a persistent REPL inside Chrome.
Globals: `browser`, `page`, `bu`, `siteMapper`, `google`, `skills`, `artifact`, `checkpoint`,
`help`. Variables, tabs and files persist per `--session`.

```js
const page = await browser.openTab("https://shop.example");
await page.click("Load details"); // a bu id, f3:e2, t7:e12, an exact visible name, or CSS
await page.locator("input[name=q]").fill("lamp"); // actions return the new page state
await page.getByRole("button", { name: "Search" }).click();
const rows = await page.list("tr"); // every row, scrolling lists that draw lazily
await page.hold("#confirm", { ms: 1500 }); // hold-to-confirm, long-press menu, hold-to-record
```

- click/type/fill/hover/check take one target form; a name two controls share throws
  `TARGET_AMBIGUOUS` with each id. A click that opened a tab says `effect: "opened_tab"`, `tab:
  {id, url}`: never click again. `page.ref` is `t7` (another tab's id: `WRONG_TAB`); `human.handoff(why,
  {page, kind, actionLabel, target})`, `human.signIn()`, `human.fillProfile()` and
  `human.fillCode()` are `bu.handoff`/`signIn`/`fillProfile`/`fillCode`; `site.ops/call/watch/write`
  are `siteMapper.*`; `page.wire([{match, abort: true}])` sets `page.rules` and returns `{undo}`.
- `locator.fill(v)` returns `{value, via, committed}` (`via` is `keys`, `insertText`, `paste` or
  `native-setter`). `{commit: 'enter' | 'blur' | 'change'}` commits after the fill: Enter for a
  search box or combobox, blur or change for fields that save on leave. `first()` fills the copy
  on screen; one stuck off-screen is `TARGET_HIDDEN`.
- Hold a control with `page.hold(target, {ms})`, `bu.hold(id, {ms})` or `page.holdAt(x, y, {ms})`
  (1500 ms unless `{ms}` says otherwise, at most 15000): a hold-to-confirm button, a long-press
  menu or hold-to-record. The receipt matches a click. `help('visual')`.
- A click takes a button and held modifiers: `page.click(target, {button, modifiers})`,
  `page.locator(target).click({button, modifiers})`, `page.clickAt(x, y, {button, modifiers})`,
  and the same fields on `dblclick` and `doubleClickAt`. `button` is `left` (the default),
  `right`, `middle`, `back` or `forward`. `modifiers` is any of `alt`, `control`, `meta` and
  `shift`, held for the move, the press and the release. A right click opens a context menu.
  A meta-click (Command on macOS; Control there opens the menu) opens a link in a new tab, and
  Control does that on Linux and Windows.
- Drags go straight or along a path: `page.drag(x1, y1, x2, y2)` for a slider handle or a
  drag-and-drop, and `page.drag({path: [{x, y}, {x, y}, {x, y}], steps})` for a curved slider, a
  signature or a route around a drop zone (press at the first point, walk the rest, release at the
  last). Canvas, map and slider work first takes a screenshot with `{labels: true}` and uses
  `page.clickAt`; `bu.state()` now also prints scrolling panels (`scrollable`) and canvases
  (`canvas`, with their size), so those can be scrolled and clicked by id.
- `browser.openTab(url)` reuses a tab you have on that exact URL; another URL opens its own tab,
  so `Promise.all` opens never collide (`{reuse: true}` navigates the site's tab instead,
  `{newTab: true}` always opens another). `browser.activeTab()` is the tab the user is on: a task
  about the site they are viewing drives that tab where they can see it, not a background one;
  `browser.tabs(query?)` lists tabs (`mine:true` only for tabs this chat or session opened). Any
  open tab works directly, no attaching: `bu.use(tabId)` or `browser.tab(tabId)`; a tab on a site
  the user blocked answers `SITE_BLOCKED`, so tell them. Work through the user's tabs
  in place, all at once with `Promise.all`, navigating them too when the task is about them; for
  anything else open your own tab, so what the user is watching stays put.
- `bu.state()` (the same call as `page.state()`; `page.summary()` returns a quick
  url/title/scroll/headings/forms/counts summary) prints `host/path · title`, then the page in
  sections. Open dialogs come first. A nav or footer is one line (`nav "Main" (14 links)`) until
  `{expand: ["nav"]}` or `{expand: ["all"]}`. Rows are named from their first cells, so identical
  buttons stay on their own line under the row (`[id] button "Edit"`). Controls are
  `[id] role "name" = value`, plus a same-site link path (`→ /orders/1`), the first select options,
  `required`, `invalid: "…"`, and `↓` when the control is off-screen. A clickable element with no
  role is `clickable "text"`. `*` marks what changed since the last look. `{max}`, `{selector}` and
  `{query}` still scope it, and a cut page ends with a count pointing at `page.state({query})` or
  `page.table()`. The printout is led by any text the user selected on the page. Act by visible
  text, role or bu id, never `document.querySelector`. Controls inside a cross-origin iframe appear
  under their iframe with a frame prefix (`f2:e14`); acting on one goes through that frame, and
  `bu.state({root: "f2:e14"})` / `page.snapshot({root})` scopes to that subtree (an iframe ref
  means its whole document).
- On crowded or unfamiliar pages, `await page.act("add the large size to the cart")` does one step
  from plain words: a fast model picks the element (one quick call), the next run on that site
  replays it from a local cache with no model call, and a changed page makes it ask again and
  re-cache. `await page.observe("every field of the shipping form")` returns actions that
  `page.act(action)` runs with no further model call, and
  `await page.extract("price, stock and delivery date", {schema})` reads values off the page the
  same way instead of slicing `innerText`. Pass values as `{variables: {email}}`: that
  model, the cache and the result only see `%email%`. With a known id or selector, act on it
  directly. `help('act')`.
- `page.console()` reads console messages and errors (capture is off until asked for).
- When you know a dialog is coming, set it first with `await page.dialog.expect("dismiss")`, `page.dialog.expect("accept")` or `page.dialog.expect("the text")`.
- `page` is Playwright-style (`goto`, `locator`, `getByRole`, `getByText`, `getByLabel`, `$$eval`,
  `keyboard.press`, `waitForSelector`). There is no `page.playwright`. `help('playwright')`.
- An action returns the new page state, which prints after the cell; never add blind sleeps (one right
  after an action ends when the page settles; `await sleep(ms)` waits at most 60s, `page.waitForTimeout(ms)` paces on purpose). A missing
  control is retried while the page is still changing and is `TARGET_NOT_FOUND` once the page has been
  quiet, so do not sleep for it to appear. A site
  that says "too many attempts" or "try again later", or answers 429, is rate-limiting: stop that
  path, use another way it offers, or end the task and report when to retry; never wait it out. A cell
  returns its last expression: end with one object holding what you found, and print only what you
  will use. A tab the agent opened is owned and a tab the user already had is borrowed:
  `await page.close()` or `browser.closeTab(id)` closes an owned tab (unsplitting first) but only
  detaches from a borrowed one, never closing the user's tab. The tidy-up closes owned tabs it does
  not need, and an owned tab nobody touches for 15 minutes closes by itself
  (`browser.settings({idleTabMinutes})`); each result says what closed and why in `closed_tabs`.
  `page.keep()` (or `bu.keepTab()`) hands a tab to the user when they need it
  (a result, cart or form). The same steps on a few sites or pages run together: one tab each and
  `Promise.all` over the tabs, or `browser.pool(urls, async (page, url) => …)` (`help('parallel')`);
  a `Tip:` after a cell names a faster way. Dozens of pages or over a minute of work:
  `browser.job(items, async (page, item) => …)`, which returns a job id and keeps running after
  the cell; check `browser.job.status(id)` or `browser.job.result(id)` later. `browser.reset()`
  closes every tab the chat opened except kept ones.

## The cell runtime

Variables, functions and classes persist between cells in one chat. A bare top-level `return` is
the cell's value and top-level `await` works. `resetRepl()` empties what this chat's cells defined
(the runtime stays) when an old variable shadows a new plan or a huge object is still in memory.
A synchronous loop longer than 2 seconds is stopped by the runtime, the cell fails with `TIMEOUT`,
and the chat's runtime is replaced (its variables are gone); the heap is capped at 128 MB, so large
reads go to `artifact()` files. Waits belong in `await` (a page call, `page.wait`, `sleep`).
