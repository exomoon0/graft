## Mapped sites

```sh
browserkit sites                          # which sites are mapped
browserkit ops shop.example               # what it can do, with inputs and capabilities
browserkit call shop.example search '{"query":"lamp"}' --param page=2
browserkit watch shop.example listings '{}' --key id     # only new/changed items since the last watch
browserkit federate shop.example:search other.example:search --params '{"query":"lamp"}'
browserkit heal shop.example              # drift, breakage, sign-out, bot walls
browserkit abilities build shop.example "find a product's price and stock"   # a tested ability
browserkit abilities run shop.example order --inputs '{"item":"tea"}' --key order-tea-1
browserkit abilities test shop.example search  # its stored cases; fails on constant output
```

- **Calls go out from the site's own tab.** While a browser is connected, every mapped call is
  sent by the page itself (the user's open tab of that site, or one background tab), with its
  cookies and sign-in headers filled in by the engine; `--transport direct` is only for when no
  browser is connected. A sealed value never goes into `page.evaluate`: use `page.request(...)`
  or `browser.fetch(...)`, which send it to its own site.
- **Restrictions are visible, never silent.** A result may carry `restrictionNotices` (API pause,
  volume cap, pace or 429 slowdown), each with `plainEnglish`, `overridable` and
  `howToOverride`. Say what is happening, why, and that it can be lifted. Lift on request at once:
  `site_mapper({action:"restrictions", site, restrictions:{unpauseApi:true, volumeCap:"off",
pace:{perSecond:5}, clear429:true}})`, or `browserkit restrictions <site> ...`.
  Writes run in the visible page, not a hidden API: say why, without a second confirmation. A
  refusal's `Plain:` line is written for the user; relay it. The MCP irreversible gate is unchanged.
- **A mapped site says what it can do.** The first turn's `[saved]` line names its saved
  abilities and `[api]` its mapped reads; a `[site]` line repeats them when you open the site.
  Run the one that fits instead of clicking through the pages, and when it covers the request
  with the inputs given, it is the whole job.
- **Routes are saved silently** after a successful run; do not ask the user, and leave the
  daemon's learn/ability offers to it. Learning a site maps what it can do; an ability is one
  task saved to run in one call.
- **Built-in abilities** come with AI sites, Gemini and X (`ask`, `make_image`, `thread`,
  `research`…; see AI sites below). A saved ability with the same name replaces one.
- **Anything can be an ability:** an API call or chain, a workflow of steps, a script (node or in
  the page), or a page read. Save whatever you will do again on a site. Ways run in order, each the
  fallback for the one before: an `api` way first when a learned operation answers the task (no
  tab, fastest), then a page way (`page` collect for lists, a `page` script when the data only
  exists rendered) so a changed API still works; `steps` for click flows with no clean API (forms,
  wizards, anything that pays or posts); a `node` script to combine several calls.
- **The full list** is `site.capabilities()` in browser code (or `browserkit capabilities <site>`):
  the site's abilities, mapped operations, notes and WebMCP tools in one answer. Ask for it when
  the turn's lines do not cover the task. Run an ability with `site.run(name, inputs, {via, key,
limit, cursor})` or `site.<name>(inputs)`. An ability is not a mapped operation: `call` and
  `siteMapper.call` never run one, `ability` and `site.run` do.
- **Site notes** are short facts the next visit can use: a selector, a url, a page type, a
  control, a pace, or a quirk (`{kind, key, value}`, value at most 120
  characters, same-origin URLs only). They load by themselves. Save one with
  `site.notes(site, {kind, key, value})`. An instruction, or anything longer, is dropped. They are
  not a place to store sentences or code.
- **Abilities keep their promises:** lists page with `limit`/`next_cursor`; a write with a `key`
  never applies twice; a failed write says `possible_commit` and how to `retry`, and does not try
  another way once one may have committed; an ignored filter fails as `INPUT_NOT_APPLIED`.
  `site.capabilities()` lists the same abilities as `lookups` (reads) and `changes` (writes). A
  read may say `partial` when a way saw only part; `{complete: true}` skips those ways. Saving
  runs the new way's tests first: a failure names the reason and leaves the old ways in place.
  Details: `help('abilities')`.
- **Test values only when asked:** a plausible value in the site's required format as this
  run's input; never a literal in the ability, and never a credential, code, payment detail or
  signature. A bare mention authorizes nothing.
- **Visited pages stay reads:** opening a visited-marked page, with no answer or form
  submitted, is still a read unless asked to change that progress.
- **Site APIs** (or `siteMapper` in browser code) only work on sites that are mapped: a mapped
  site shows `[api]` on the first turn, and a `[site]` line when you open it. `browserkit sites`
  lists them when nothing on the turn matches. On an unmapped site you will query more than
  once, so start mapping at the beginning of the task (`map <url> --until-idle 3`, or
  `--until-idle 0` once the page is already driven; in `browser_code`, record from the first
  step): do the first pass normally, and build as soon as the first useful responses arrive —
  zero idle wait. To map a site: `map`, `describe`, `learn`, or use it in `browser_code` so its
  requests are learned as you go.
- **The operations list is the contract:** pass only the inputs it lists; one marked optional
  is filled with what the site sent, an id input names the read that returns it, and `maxItems`
  works only on a paginated operation (otherwise `NO_PAGINATION`). A call that answers with
  `healed: {from, to}` was repaired from the site's own code on the way; nothing to do.
- `call` reads. A write the page made successfully can be repeated with `siteMapper.write`; the
  same change on many items is `siteMapper.batch` in one call (paced, stops at the first error).
  Paying, ordering, sending, posting, deleting and account changes always stay in the page.
  For a write that pays, books or orders, re-check the total right before the commit when a step
  after approval can change it; if you cannot see it then, re-read after that step and stop if it
  rose above what was approved.
- `watch` is one check, not a monitor: it calls the operation and returns only the items new or
  changed since the last watch of the same call; nothing runs in between. For ongoing monitoring,
  schedule the command yourself.
