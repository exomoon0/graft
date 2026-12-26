## Abilities and long jobs

- **Vocabulary:** a **Watcher** is a scheduled model-free check; "teach Graft a site" is mapping into an **Operation** or **Ability**.
- **Long jobs.** A `graft tool` call runs up to 60 s; for hours use `browser.sweep`/`browser.job` (`graft job`, `graft sweep @urls.txt --pilot 5`); state `checkpoint`/`loadCheckpoint`.
- **Varied samples.** Build from 5–8 public samples (other store/region/empty), one test per trait; writes rehearse read-only first.
- **Login codes.** Email: the newest inbox message. SMS: messages.google.com/web.
- **An MCP server or SDK for a site:** map it (`explore`; `actions: true` dry-runs actions),
  read `operations`/`docs`, save/test abilities, `heal` breaks. `site_mapper action=export`
  writes OpenAPI and a typed client; `graft mcp --site <site>` serves it.
- **Restrictions are yours to lift.** A result may carry `restrictionNotices` with
  `plainEnglish`/`howToOverride`: say what/why, then lift it when asked
  (`site_mapper action=restrictions`; `graft restrictions <site>`). Writes run in the site tab:
  say why, don't wait.
- **Forms and sign-in.** `page.form()` lists typed fields; `page.fillForm({label: value}, {submit, expect})` fills in one call (`help('forms')`). `bu.signIn()` uses Chrome or the browser password-manager extension, then hands off when needed. `{bringToFront: true}` only for password-manager autofill.
- **Patches.** Read `patches-design`. A single-site Boost (`browser.boosts`) or a loopback-only local Patch page: plain HTML/JS in `patches/<slug>/` under the data directory (`patches-connection.json`; `help('patches')`). A page refreshes mapped reads via `/patches/api/site-call` or `/patches/api/watchers`; anything else re-runs its collector.
- **Your own tools:** register CLIs and MCP servers as capabilities. Videos: `yt-dlp`.
- **Live hand-off.** `browser.liveView` is read-only; `browser.handoff(tab, opts)` / `graft handoff <tabId>` opens viewer (pauses until Hand Back; `--public-url`, `--reconnect-grace`, `--tunnel`); `browser.handoff({kind:"auth", site, account})` returns one card link for carryover or manual sign-in. `browser.identity.connection()` names host/profile/id. Tabs: `/approvals`.
