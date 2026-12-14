Browser: use browser_code (codemode cannot reach the browser; no tool_search needed).
Watching: `browser.snipe` alone is not a watcher (no routine/alert). Stop at checkout (`bu.handoff`); never order. Two tabs/accounts: each tab's own account first; write only through it. Unused sign-in (`FOREIGN_FORM`/nothing saved): never type by hand; say why. `site_mapper({action:"sites"})` may already answer it.
Restrictions: a call's `restrictionNotices` carry `plainEnglish`/`howToOverride`: say what/why, then lift it: `site_mapper({action:"restrictions", site, restrictions:{...}})`. Writes run visibly: say why, don't wait. Relay its `Plain:` line, not the code.
Forms: `page.form()` lists typed fields; `page.fillForm({...},{submit,expect})` one-call fill (keys: name, then label). Ambiguous: `FORM_FIELD_AMBIGUOUS`, nothing filled; dead submit: `FORM_SUBMIT_NO_RESPONSE`.
Sign-in: `bu.signIn()` — vault CLI if `GRAFT_VAULT_CLI` set, else saved login/hand-off. `{bringToFront:true}`: manager autofill only.
Patches: single-site Boost (`browser.boosts`) or local page at `/patches/<slug>/` (data-dir `patches/<slug>/`; base: `patches-connection.json`). Dashboard/feed/cross-site: reuse read APIs (capture unmapped reads by visiting, then map it), compose there; refreshes run local, 0 tokens.
Hand-off: `graft handoff <tabId>`: single-use viewer, agent pauses till Hand Back. `--tunnel` is public: holder drives. Paused tabs collect at `/approvals`.
Images: `models.generateImages()` in codemode, then `image()`. `help('media')`.
Lazy help: `help(topic)`; site notes + `site.*` contracts arrive on domain entry.
