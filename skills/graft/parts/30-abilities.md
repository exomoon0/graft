## Abilities and long jobs

- **Users' words:** "automations" are routines; "teach Graft a site" is mapping.
- **Long jobs.** One `graft tool` call runs up to 60 s; for hours use a durable
  `browser.sweep`/`browser.job` (check with `graft job`; `graft sweep @urls.txt --pilot 5`).
  State: `checkpoint`/`loadCheckpoint`.
- **Varied samples.** A build takes 5–8 public samples (other store/region/empty record), one
  test per differing trait; a write rehearses read-only first.
- **Login codes.** Email: the newest inbox message. SMS: messages.google.com/web.
- **Phone/desktop apps:** proxy via mitmproxy, then `site_mapper action=import`.
- **An MCP server or SDK for a site:** map it (`explore`; `actions: true` maps actions in dry
  run), read `operations`/`docs`, save and test abilities, `heal` breaks.
  `site_mapper action=export` writes OpenAPI and a typed client; `graft mcp <site>` serves it.
- **Restrictions are yours to lift.** A result may carry `restrictionNotices` with
  `plainEnglish`/`howToOverride`: say what/why, then lift it when asked
  (`site_mapper action=restrictions`; `graft restrictions <site>`). Writes run in the site tab:
  say why, don't wait.
- **Your own tools:** register CLIs and MCP servers as capabilities. Videos: `yt-dlp`.
- **Forms and sign-in.** `page.form()` lists typed fields; `page.fillForm({label: value}, {submit, expect})` fills in one call (`help('forms')`). `bu.signIn()` uses the user's vault CLI only when they set `GRAFT_VAULT_CLI` (`op`/`bw`/`pass-cli`); else saved login, then hand-off. `{bringToFront: true}` only for password-manager autofill.
- **Patches.** Lasting page upgrades, two kinds: a single-site Boost (the existing `browser.boosts` API, unchanged) or a local Patch page: plain HTML/JS in `patches/<slug>/` under the data directory, served loopback-only at `/patches/<slug>/` (base link in `patches-connection.json`). For a dashboard/feed/cross-site tool: reuse each site's read APIs first (visit an unmapped site briefly to capture reads, then map it), compose in the Patch page; refreshes run locally at zero tokens.
- **Live hand-off and approvals.** `graft handoff <tabId>` opens a single-use live viewer for one tab; the agent pauses on that tab until Hand Back (`--tunnel` prints a public link anyone holding it can drive until spent or expired). Paused tabs collect in `/approvals` (`approvals-connection.json`): Approve/Cancel answers; Hand Back fronts the tab, entry stays waiting.
