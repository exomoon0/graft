# Graft

**Graft is a compiling browser runtime and CLI for humans and agents.** It drives your real Chrome through its CLI and MCP server, so any coding agent you already use can run browser code with your tabs and logins. Graft has no embedded agent and needs no API key or model of its own — your agent brings the model.

It does not run in a sandbox, a cloud VM or a headless copy. It drives the Chrome you already use, signed in to everything, in background tabs you can watch or take over.

## Vocabulary

- **Browser** — a connected Chrome instance running Graft.
- **Profile** — one named Chrome profile with its own cookies and logins.
- **Session** — a named browser-code realm whose variables, tabs and files persist between calls.
- **Execution** — one run of browser code, an operation or a watcher check; `graft status` projects the execution timeline.
- **Operation** — one mapped site call with typed inputs.
- **Ability** — a saved, tested way to do something on a site.
- **Patch** — a lasting page upgrade: a single-site Boost or a local Patch page.
- **Watcher** — a scheduled model-free check that fires when it passes.
- **Request** — something waiting on the user (a sign-in, a check, a go-ahead).
- **Receipt** — structured proof of what actually ran and what was verified.

## What it does

See [FEATURES.md](FEATURES.md) for the public capability inventory and its limits.

**1. Sites compile into APIs.** The first run explores a site and records the private API its own page calls. Graft compiles that into a typed ability. Later runs replay it at rung 0: no model call for the replay itself. When the site shifts, the replay notices and heals the mapping instead of failing. Mapped sites export as OpenAPI or MCP.

```sh
graft map https://shop.example  # record a flow once, build its API
graft ops shop.example          # what it can do, with typed inputs
graft call shop.example search '{"q":"iphone 16"}'
graft call shop.example search '{"q":"lamp"}' --shape compact  # project through a saved output shape
graft heal shop.example --repair # probe every operation for drift, sign-out or a bot wall
```

**2. Real Chrome, real sessions, clean handoff.** A native extension in your own Chrome profile. Input is real input events, paced and curved like a person's. Interstitial checks are waited out passively. When a check or a login really needs you, Graft takes a `widgetShot` of the widget and returns a structured `humanHandoff` instead of guessing. Graft keeps no passwords of its own: a saved login is filled by Chrome's own password manager, and a one-time code or magic link is read by the **Fast OTP skill** straight from the webmail tab you are already signed in to (Gmail, Outlook or Proton) or Google Messages for web, then typed into the page. Nothing is connected or stored, and the code is never returned to agent code.

```sh
graft otp fill          # put the code the site just mailed into the page
graft otp link          # open the verification link from the site's own domain
```

**3. Watchers, Patches and Boosts.** "Tell me when it's back in stock" becomes a scheduled check that runs as plain code with no model at all; when it passes, Graft alerts you, fires the watcher event over MCP and POSTs your webhook if you set one. Manage them with `graft watchers list|create|run|pause|resume|remove|events|history` (create requires an executable `--check`; `history <name>` reads the watcher's SQLite time series). Boosts are lasting changes to a site ("hide Shorts", "add a price-per-kg column"), managed from browser code (`browser.boosts`). Patches is the family name for those lasting page upgrades: a single-site Boost as above, or a local Patch page — plain HTML/JS in `patches/<slug>/` in Graft's data folder, served loopback-only at `/patches/<slug>/` — for a cross-site dashboard or feed that composes each site's read APIs and refreshes locally. `graft patches list|show|enable|disable|open` covers both kinds; `graft boosts` stays as an alias.

**4. Proof receipts and the recorder.** Every answer carries a receipt of what was actually read and done, so a result can be checked rather than trusted. `graft record` captures a run as an editable folder (clip, per-tab takes, `events.json` with clip timing, any terminal cast and each action's metadata on the clip clock) for demos and bug reports.

**5. A cursor, nothing more.** While an agent works, its tabs show only the subtle Obsidian cursor and a click ripple — no floating chat box, edge glow, or working pill. When a human step is needed, one in-page card explains the request. The extension has no toolbar popup.

**6. Live hand-off and approvals.** When a tab needs you, `graft handoff <tabId>` opens one tab in a live viewer at a single-use link: drive it yourself while the agent pauses on that tab, then Hand Back and the agent resumes on the exact tab. For a sign-in, an agent calls `browser.handoff({kind: "auth", site, account})` (also `browser_handoff` over MCP) and hands you one link: its single card offers **Use my active <site> session** — a real human click that approves scoped carryover of only the currently active account from a paired Chrome profile, stripping known switcher cookies and failing closed on inseparable jars — or **Sign in manually**, which opens the existing live viewer. If the source Chrome is on a different account, the card blocks before export with the exact account to switch to. Agents never need carryover commands, cookies, or `/approvals` URLs. A laptop Chrome can pair with the host without Tailscale via `graft remote pair` (one-time 15-minute ticket) and `graft remote join <ticket> --name <remote>`; the encrypted link lets the host's auth card offer the paired active session out of the box, and `pair://` remotes work with `--host`. Only the explicitly clicked site scope is ever carried over — there is no continuous cookie, history or bookmark sync. `--tunnel` additionally puts a live link behind an ephemeral public tunnel (share it like a password — anyone holding it can drive the tab until it is spent or expires); with `GRAFT_LISTEN_TAILNET=1` or `--public-url`, hand-off and approval links use a reachable tailnet/public base instead of a manual SSH forward, while loopback stays the default. Every tab paused on you — sign-in, human check, go-ahead — also collects in one approvals inbox served by the daemon at `/approvals` (its link, with token, is saved as `approvals-connection.json` in Graft's data folder), where Approve or Cancel answers the waiting tab. `graft doctor` and `graft repl` fail fast with "Extension build mismatch — reload Graft in chrome://extensions" when the loaded unpacked extension is older than the daemon, instead of waiting out a cell.

```sh
graft handoff 12            # live viewer for tab 12; hand it back when done
graft handoff 12 --tunnel   # same, behind an ephemeral public tunnel link
graft handoff list
```

**7. Forms in one call.** In browser code, `await page.form()` lists a page's visible forms as typed fields (name, label, type, current value, options, required, submit control), and `await page.fillForm({Email: "a@b.c", Country: "India"}, {submit: true})` fills them — matching by name, then label — and submits, instead of a step per field.

**8. CLI and MCP bridge.** Everything browser_code can do, a terminal or another agent can do.

```sh
graft repl                                       # browser code, one cell at a time
graft tool browser_code '{"code":"await browser.tabs()"}' --session s
graft abilities            # list, run, test and version saved abilities
graft doctor               # check every piece; names the one fix if something is missing; shows raw per-site request counters
graft mcp                  # stdio MCP server
graft mcp --http           # the same server over Streamable HTTP, for web clients (docs/web-mcp.md)
graft mcp --site example.com  # one mapped site only: its operations and saved abilities as typed tools (stdio or --http/--tunnel/--funnel)
graft auth-proxy --allow example.com,*.example.com --browser <profile>   # localhost proxy into one signed-in Chrome profile (127.0.0.1, token required, reads only unless --allow-write; --browser is required, see graft browsers)
graft compile example.com --lang py   # a typed Python client that calls graft auth-proxy
graft read https://example.com/story   # a page as clean Markdown, in a hidden background tab
graft settings                         # agent, carryover, privacy and pacing settings (JSON; --human for lines)
graft settings set key=value ...       # change settings; graft settings --help lists every key
```

The MCP server's default surface is strictly two tools: `browser_code` runs JavaScript in the user's Chrome to completion (a cell that needs the user waits in Chrome until they finish, then continues), and `catalog_search` finds a mapped operation or saved ability to call from code. `--tools legacy` (alias `five`) serves the older three-tool surface (`browser_code`, `graft_find`, `graft_call`); `--tools full` (alias `all`) adds every browser tool (`browser_tabs`, `browser_context`, `browser_identity`, `browser_handoff`, `crawl`, `site_mapper`), `send_feedback`, `graft_timeline`, `graft_remote_readiness`, `graft_remote_carryover` and one tool per mapped operation; `--tools data` (alias `memory`, or `--memory`) is read-only over browser data / history: tabs, history, bookmarks, downloads, top sites and saved sites. `graft mcp --help` prints the tool list generated from the surface registry. `graft mcp --site <domain>` (or the positional site form) serves only that mapped site's operations and saved abilities as short typed tools — no `browser_code`, no `catalog_search` and no other site — over stdio or `--http`/`--tunnel`/`--funnel` with the same auth, confirmation and receipts. Mapped calls accept `--shape <name>` (CLI) or `{shape:'name'}` (code/MCP) to return a saved output projection (`graft sites shape set <site> <op> <name> --fields id,title,items.*.name`). Calls with the same `session` share variables, tabs and files. `graft status` shows the unified execution timeline and raw observed per-site request counters (recent success, 429/error counts and median latency; facts only, also in `graft doctor` and their `--json` output), and `graft status <execution-id>` shows one execution's events (also MCP `graft_timeline` on the full surface).

### Add Graft to your agent

Install Graft first (below), then add its MCP server with one line:

| Client         | One line                                                                                                  |
| -------------- | --------------------------------------------------------------------------------------------------------- |
| Claude Code    | `claude mcp add graft -- graft mcp`                                                                       |
| Codex          | `codex mcp add graft -- graft mcp`                                                                        |
| Gemini CLI     | `gemini mcp add graft graft mcp`                                                                          |
| Cursor         | Add `"graft": { "command": "graft", "args": ["mcp"] }` under `mcpServers` in `~/.cursor/mcp.json`         |
| VS Code        | `code --add-mcp '{"name":"graft","command":"graft","args":["mcp"]}'`                                      |
| Claude Desktop | Add `"graft": { "command": "graft", "args": ["mcp"] }` under `mcpServers` in `claude_desktop_config.json` |

Or tell your agent: _"Set up Graft by following `docs/agent-setup.md`."_

### Use as a library

The same package is a typed Node/TypeScript library that talks straight to the running daemon, with no subprocess:

```sh
npm install @exomoon0/graft
```

```js
import { connect } from "@exomoon0/graft";

const graft = await connect({ browser: "eval" }); // omit browser for the only connected profile
const urls = await graft.eval("return (await browser.tabs()).map((tab) => tab.url)");
const items = await graft.call("shop.example", "searchProducts", { q: "lamp" });
graft.close();
```

Failed browser calls say whether a change may have reached the site (`writeStatus`) and what to do next (`retryRule`). Step results list the writes a step sent (`stateChangingRequests`), and `enteringCommit(name)` stops a retry from sending the same order twice.

### Local developer utilities

Five clean, browser-free utilities ship as `@graft/utilities`, as SDK exports, and as CLI
commands: `graft cache`, `graft queue`, `graft poll`, `graft bundle-diff`, and `graft xray`.
They are local-only (SQLite, HTTP, JSON) and need neither the daemon nor Chrome. See
[docs/dev-utilities.md](docs/dev-utilities.md) for the modules, SDK exports, CLI help and
storage paths.

## Install

Requires Node.js 22.19.0 or newer (`node --version`); every installer checks the same minimum.

| Method               | Install                                                                                       |
| -------------------- | --------------------------------------------------------------------------------------------- |
| npm (prebuilt)       | `npm install -g @exomoon0/graft`, then `graft setup`                                               |
| Windows (PowerShell) | `irm https://raw.githubusercontent.com/exomoon0/graft/main/install.ps1 \| iex`                 |
| macOS / Linux        | `curl -fsSL https://raw.githubusercontent.com/exomoon0/graft/main/install.sh \| sh`            |
| From a clone         | `node scripts/setup.mjs`                                                                      |

The npm package is prebuilt — the bundled CLI, daemon, native host and extension, with no clone and no build to run. (That row needs the maintainer publish step described at the end of this section; the tarball commands there work from a built checkout today.) The one-line installers and the clone path build Graft from source instead. Either way the result is the same: the background service and the `graft` command are installed, then `graft setup` opens `chrome://extensions` with the extension folder on your clipboard. Chrome requires three clicks, once. That is the whole setup — no API key and no model configuration, because Graft has no embedded agent: your coding agent drives it over the CLI or MCP:

1. Turn on **Developer mode** (top right).
2. Click **Load unpacked**.
3. Paste the folder (Ctrl+V / Cmd+V) and choose it.

No Chrome flags are needed. Re-run the install command to update; your data is kept. How an update runs depends on how Graft was installed: for the npm package, `npm install -g @exomoon0/graft@latest && graft setup --again` (`graft update` itself says this when it finds no git checkout). For a clone or one-line install, `graft update` is the one update command: it waits for running work to finish, checks pnpm is reachable, fast-forwards the checkout, rebuilds, restarts the daemon, then runs `graft doctor` (whose verdict is the update's verdict). If the running extension reports an older build it reloads itself on the next heartbeat (about 20 seconds); if it reports no build, update opens `chrome://extensions`, prints the Reload instruction and exits non-zero until the extension is reloaded. `graft setup` ends with a first-run check (one real read in a hidden background tab, skipped with `--no-smoke`) and copy-paste MCP lines for other agents. Chrome shows a _Disable developer mode extensions_ banner for any unpacked extension; dismiss it and leave Developer mode on.

- Data lives in `~/.local/share/graft` (Linux), `~/Library/Application Support/Graft` (macOS) or `%LOCALAPPDATA%\Graft` (Windows).
- Linux: `sudo loginctl enable-linger "$USER"` keeps the service running while you are logged out (optional).
- Custom `--user-data-dir`: copy `com.graft.native_host.json` from the default profile into `<user-data-dir>/NativeMessagingHosts/`.
- From a clone: `node scripts/setup.mjs` — that one command installs dependencies, builds, registers the native host and service, installs the command and skill, then walks through the extension. Nothing else is needed by hand.
- Maintainers, prebuilt tarball: `pnpm build && pnpm pack:npm` stages the `@exomoon0/graft` package in `dist-npm/`; `npm pack ./dist-npm` makes `exomoon0-graft-<version>.tgz` (`npm install -g ./exomoon0-graft-<version>.tgz` installs it). `pnpm smoke:npm` packs, installs into a throwaway prefix and temp home, and verifies the command and setup without touching real services. Publishing is a separate manual step (`npm publish ./dist-npm`); building a tarball never publishes. A tarball staged on Windows also carries the compiled native-host exe; staged elsewhere, Windows setup compiles that one exe with `csc.exe` (shipped with Windows) on first run.

Setup also installs a Graft skill in `~/.agents/skills` and `~/.claude/skills`, so agents on this machine find it from their shell (`graft tools`, `graft tool browser_code '{...}' --session s`). `graft install` sets it up again, and also links the `patches-design` skill beside it — how to design polished local Patches pages (the loopback site-call/watchers refresh, layout, empty/error states and read-only rules), with a copyable example in `examples/patches/watcher-dashboard/`.

## Measured

Latest run: 14 Dec 2026, post-Wave-2 build (`2c915946`), one machine, graded by the final state of the page, not by asking a model how it went. These are single-run figures from that date and build, not guarantees for other machines or sites: the fixture suite ran against local copies of real sites, and the bot-detector rows against public detector pages on a home connection. Full method, failures and caveats in [docs/evals.md](docs/evals.md); model-free benches in [benchmarks/](benchmarks/README.md).

| Suite                                             | Result                                                                                                              |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| Real-Chrome fixture eval (27 tasks)               | **19/23 decided (83%)**; 4 harness errors excluded, $1.74 model cost at list prices for the run                     |
| Bot detectors in real Chrome (no model involved)  | CreepJS pass (headless 0%, stealth 0%); Sannysoft 20/20; Pixelscan "You're Definitely a Human", every check clear |
| Site API vs clicking through pages (5 tasks)      | API path **0.4–2.5 s, 0 tokens**; agent clicking through pages **6.8–56.3 s**                                       |
| Idle watchers (5 watchers armed for 10 minutes)   | **0 model tokens**; daemon 322 MB RSS at the reading (+45 MB supervisor; varies with GC)                            |

Where a measurement could not be made, [docs/evals.md](docs/evals.md) says so instead of estimating — for this run: the BotD demo host did not resolve from either machine, and two of the five API-vs-page tasks returned different answers because the listing rotated between runs, not because either path failed to extract. Counting the retry of the four interrupted fixture tasks, the decided result was 19 pass / 6 fail of 25 (the table above reports the first pass with harness errors excluded); the Pixelscan pass is the later visible-state re-reading documented in the evals page; and the memory readings move with garbage collection (the daemon reading grew from 293 MB when the watchers were created).

## How it works

```mermaid
flowchart LR
  agents([Agents: CLI, MCP]) --> cli
  subgraph chrome [Your Chrome]
    ext[Extension worker + engine]
    ext --- engine[Engine: tabs, page map, input, network]
    engine --- tabs[(Your signed-in tabs)]
  end
  subgraph local [This computer, 127.0.0.1 only]
    daemon[Daemon: browser control, tools, watchers] --- store[(Local data)]
    cli[graft CLI and MCP server]
  end
  ext <-- native messaging grant --> daemon
  cli --> daemon
```

- **The agent writes code, not clicks.** It runs short scripts against a Playwright-style API in a sandboxed realm, so a whole form or a 50-row table is one step.
- **Extension:** a background executor worker and the engine. The engine drives tabs through Chrome's debugger API with a compact page map, real input events, iframes, network capture and replay.
- **Daemon:** browser control, the tools, watcher routines, the approvals inbox and local storage. There is no agent loop: outside agents call the same tools over the CLI and MCP.

```
apps/
  daemon            browser control, tools, watchers, approvals
  cli               the graft command and MCP server
  native-host       connects Chrome to the daemon
  chrome-extension  executor worker, cursor
packages/
  protocol          Graft's messages
  domain, store     routines, watchers and local storage
  utilities         clean local dev utilities: HTTP cache, lease queue, poller, bundle radar, xray
browser/            engine, site API, crawl, boosts and the browser CLI; builds first
benchmarks/         kernel, chaos, stealth and installed-host benches
```

## Threat Model & Security Boundaries

- Graft drives your real Chrome profile and its signed-in sessions; there is no separate sandbox identity, and pages see the actions you or an agent you run take.
- The daemon, approvals inbox and hand-off viewer listen on loopback (`127.0.0.1`) only by default; a hand-off may bind one named private address of this machine, and goes public only with the explicit `--tunnel` flag.
- Patches pages are read-only static files: `GET /patches/<slug>/…` serves only `<dataDir>/patches/<slug>/` on loopback, with a strict slug rule, path-traversal and symlink guards, correct content types, `nosniff`, no directory listing (a directory serves its `index.html`) and dotfiles refused; it is same-origin with the daemon's own pages, so no CORS headers are added, and the daemon never writes through or executes a Patch page — other methods are refused.
- Hand-off links carry a random token that is spent by the first socket connection, expires after a short TTL (default 10 minutes, at most 60), and cannot be reused; expiry, hand-back or stop revokes it.
- A cross-site top-level navigation carrying a valid hand-off token may load the (read-only) viewer page; state-changing requests and the socket upgrade keep strict host and cross-site refusal, so the token alone navigates but does not drive the tab.
- The extension socket accepts only this install's own `chrome-extension://` origin plus a short-lived connection grant delivered by the native messaging host; any other origin is refused, and a web page cannot mint a grant or complete the handshake.
- The CLI socket accepts only clients that send no `Origin`; local pages that carry a token (approvals, viewer) check it on every state-changing request.
- Secrets are resolved on this machine and matched to the tab's real origin before any read; they are typed or filled into the page by the engine and are not returned to agent code.
- Graft keeps no passwords of its own. Chrome needs no launch flags. If its debugger banner gets in your way, you can optionally use `--silent-debugger-extension-api`.
- Bringing a tab to the front is opt-in per call (for example sign-in with a password-manager extension); reads, watchers and hand-offs otherwise stay in background tabs and never activate the tab.
- These boundaries cover Graft's local surfaces, not the sites you sign in to: whatever is typed into a page — by you, or by an agent holding a hand-off link — that page receives.

## License

See [LICENSE](LICENSE).
