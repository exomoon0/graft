<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/brand/graft-github-banner-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="assets/brand/graft-github-banner.png" />
    <img alt="Graft — The web is programmable again." src="assets/brand/graft-github-banner-dark.png" width="100%" />
  </picture>
</p>

<p align="center">
  <strong>Browser control that learns as it goes.</strong><br />
  Let any agent drive your real Chrome — then turn clicks into fast local APIs, live patches, and zero-token watchers.
</p>

<p align="center">
  <a href="#install">Install</a> &nbsp;·&nbsp;
  <a href="#what-it-does">What It Does</a> &nbsp;·&nbsp;
  <a href="#connect-your-agent">Connect Your Agent</a> &nbsp;·&nbsp;
  <a href="#sdk--cli">SDK &amp; CLI</a> &nbsp;·&nbsp;
  <a href="#measured">Measured</a> &nbsp;·&nbsp;
  <a href="#security">Security</a>
</p>

---

Graft drives the Chrome you already use — with your real logins, extensions, and tabs — in quiet background tabs you can watch or take over at any time. No sandbox, no cloud VM, no embedded model, and no API key required: your coding agent brings the model and drives Graft over CLI, MCP, or SDK.

## Install

Requires **Node.js 22.19+** (`node --version`).

```sh
npm install -g @exomoon0/graft && graft setup
```

`graft setup` installs the background service and native host, then opens `chrome://extensions` with the extension folder on your clipboard:

1. Turn on **Developer mode** (top right).
2. Click **Load unpacked**.
3. Paste the folder path (`Cmd+V` / `Ctrl+V`) and select it.

<details>
<summary>Alternative install methods (macOS/Linux curl, Windows PowerShell, from source)</summary>

| Method | Command |
| --- | --- |
| macOS / Linux | `curl -fsSL https://raw.githubusercontent.com/exomoon0/graft/main/install.sh \| sh` |
| Windows (PowerShell) | `irm https://raw.githubusercontent.com/exomoon0/graft/main/install.ps1 \| iex` |
| From a clone | `node scripts/setup.mjs` |

- **Update:** `npm install -g @exomoon0/graft@latest && graft setup --again` (npm) or `graft update` (clone/script install).
- **Optional — hide Chrome's debugger banner:** If Chrome's *"Graft started debugging this browser"* bar gets in your way, launch Chrome with `--silent-debugger-extension-api` (on Windows/Linux add it to your Chrome shortcut; on macOS keep the real Chrome app in your Dock and relaunch with `open -a "Google Chrome" --args --silent-debugger-extension-api` or a `RunAtLoad` LaunchAgent).
- **Data directory:** `~/.local/share/graft` (Linux), `~/Library/Application Support/Graft` (macOS), or `%LOCALAPPDATA%\Graft` (Windows).

</details>

---

## What It Does

### 1. Real Browser Control
Drive your real signed-in Chrome in background tabs with natural input events, one-call form filling (`page.form()`, `page.fillForm()`), and zero stored passwords. When a step needs you — payment approval, 2FA, or sign-in — Graft pauses cleanly on a single in-page handoff card (`graft handoff <tabId>`), or reads one-time codes directly from your open webmail tab without exposing the code to agent memory.

```sh
graft repl                   # run browser code against your real Chrome
graft handoff 12             # open a live viewer for tab 12; hand it back when done
graft otp fill               # fill the verification code from your signed-in inbox
```

### 2. Site → API *(Map once, reuse 100× faster)*
Explore a site once and Graft captures the real network requests behind your clicks, compiling them into typed local operations. Every subsequent run skips the UI completely — zero clicks, zero model tokens on replay — and exports cleanly as OpenAPI or a focused single-site MCP server.

```sh
graft map https://shop.example         # capture a flow once, compile its API
graft ops shop.example                 # inspect mapped operations and typed inputs
graft call shop.example search '{"q":"headphones"}'
graft mcp --site shop.example          # expose only this mapped site over MCP
graft heal shop.example --repair       # detect and repair site drift automatically
```

### 3. Live Patches *(Powered by Site → API)*
Modify the websites you use every day with persistent, deterministic local JavaScript powered by your mapped site APIs — zero LLM tokens on page load. Inject cross-site price history, ratings, custom toggles, or compose multiple sites into a local Patch page served on loopback.

```sh
graft patches list                     # inspect installed site patches and boosts
graft patches enable <slug>            # toggle a patch on or off
graft patches open <slug>              # open a local cross-site Patch page
```

### 4. Zero-Token Watchers
Monitor restocks, price drops, or status changes by polling any mapped site operation in the background as plain code — **0 model tokens** while waiting. When your condition hits, Graft logs the time series in SQLite, wakes your agent over MCP, and fires your webhook if configured.

```sh
graft watchers list                    # see armed watchers and status
graft watchers history <name>          # inspect SQLite time-series history
```

### 5. Remote Auth Transfer & Built-in Recorder
- **Graft-to-Graft Auth Transfer (`graft remote pair`):** Pair two machines you own (e.g., your laptop and your VPS) with a one-time encrypted ticket. When a remote agent needs sign-in, a single human click carries over only that site's active session — no continuous cookie sync and no hosted VM.
- **Built-in Recorder (`graft record`):** Automatically captures a clean MP4 clip and a synced `events.json` action receipt while your agent drives Chrome — ideal for demos, audits, and bug reports.

```sh
graft remote pair                      # create a one-time pairing ticket
graft record                           # record browser actions to MP4 + events.json
```

---

## Connect Your Agent

Works with any agent via **CLI, MCP, or SDK**. After `graft setup`, connect your client in one line:

| Client | Setup |
| --- | --- |
| **Claude Code** | `claude mcp add graft -- graft mcp` |
| **Codex** | `codex mcp add graft -- graft mcp` |
| **Gemini CLI** | `gemini mcp add graft graft mcp` |
| **Cursor** | Add `"graft": { "command": "graft", "args": ["mcp"] }` to `~/.cursor/mcp.json` |
| **VS Code** | `code --add-mcp '{"name":"graft","command":"graft","args":["mcp"]}'` |
| **Claude Desktop** | Add `"graft": { "command": "graft", "args": ["mcp"] }` to `claude_desktop_config.json` |
| **Web / Remote MCP** | `graft mcp --http` (Streamable HTTP — see [docs/web-mcp.md](docs/web-mcp.md)) |

Or simply tell your agent: *"Set up Graft by following `docs/agent-setup.md`."*

---

## SDK & CLI

Use the exact same package directly from Node/TypeScript with no subprocess overhead:

```sh
npm install @exomoon0/graft
```

```js
import { connect } from "@exomoon0/graft";

const graft = await connect();
const urls = await graft.eval("return (await browser.tabs()).map((tab) => tab.url)");
const items = await graft.call("shop.example", "searchProducts", { q: "headphones" });
graft.close();
```

<details>
<summary>More CLI commands, auth-proxy &amp; local developer utilities</summary>

```sh
graft doctor                           # verify daemon, extension, and per-site counters
graft status                           # unified execution timeline and latency stats
graft abilities                        # list, run, and test saved abilities
graft read https://example.com/story   # read a page as clean Markdown in a background tab
graft compile example.com --lang py    # generate a typed Python client
graft auth-proxy --allow example.com,*.example.com --browser <profile>
graft settings                         # view or update privacy, pacing, and agent settings
```

- **MCP tool surfaces:** Default serves strictly `browser_code` and `catalog_search`. Pass `--tools full` for granular tools, `--tools data` for read-only browser data/history, or `--site <domain>` for a single mapped site.
- **Local developer utilities:** `graft cache`, `graft queue`, `graft poll`, `graft bundle-diff`, and `graft xray` ship locally with zero Chrome or daemon dependency ([docs/dev-utilities.md](docs/dev-utilities.md)).
- **Full capability inventory:** [FEATURES.md](FEATURES.md).

</details>

---

## Measured

Single-run results on `2c915946` (14 Dec 2026), graded by final page state. Full methodology, failures, and caveats in [docs/evals.md](docs/evals.md).

| Suite | Measured Result |
| --- | --- |
| **Real-Chrome fixture eval** (27 tasks) | **19/23 decided (83%)** (4 harness errors excluded; $1.74 model cost) |
| **Bot detectors in real Chrome** (no model) | CreepJS pass · Sannysoft 20/20 · Pixelscan *"You're Definitely a Human"* |
| **Site API vs clicking pages** (5 tasks) | Mapped API **0.4–2.5 s, 0 tokens** vs UI clicking **6.8–56.3 s** |
| **Idle watchers** (5 watchers, 10 min) | **0 model tokens** · ~322 MB daemon RSS |

---

## How It Works

```mermaid
flowchart LR
  agents([Agents: CLI / MCP / SDK]) --> cli
  subgraph local [This Machine · 127.0.0.1]
    cli[graft CLI & MCP] --> daemon[Daemon: control, site APIs, watchers]
    daemon --- store[(Local SQLite & Patches)]
  end
  subgraph chrome [Your Real Chrome]
    ext[Extension + Engine] --- tabs[(Signed-in Tabs)]
  end
  daemon <-- native messaging grant --> ext
```

<details>
<summary>Core concepts &amp; repository layout</summary>

- **Browser** — a connected Chrome instance running Graft.
- **Profile** — one named Chrome profile with its own cookies and logins.
- **Session** — a named browser-code realm whose variables, tabs, and files persist between calls.
- **Execution** — one run of browser code, an operation, or a watcher check (`graft status`).
- **Operation** — one mapped site call with typed inputs.
- **Ability** — a saved, tested workflow on a site.
- **Patch** — a lasting page upgrade (single-site Boost or local cross-site Patch page).
- **Watcher** — a scheduled zero-token check that fires when its condition passes.
- **Request** — an action paused for human input (sign-in, approval, or payment).
- **Receipt** — structured proof of what actually ran and what was verified.

```text
apps/
  daemon            browser control, tools, watchers, approvals
  cli               graft CLI and MCP server
  native-host       connects Chrome to the local daemon
  chrome-extension  executor worker and subtle Obsidian cursor
packages/
  protocol          typed messages and contracts
  domain, store     routines, watchers, and local storage
  utilities         standalone local dev utilities
browser/            engine, site API mapper, crawl, boosts
benchmarks/         kernel, chaos, stealth, and host benches
```

</details>

## Security

- **Local-first by default:** Daemon, approvals inbox (`/approvals`), local Patch pages, and handoff viewer bind strictly to loopback (`127.0.0.1`) unless explicitly exposed with `--tunnel` or `--public-url`.
- **Single-use handoff tokens:** Every live handoff link carries a random short-lived token (default 10 min) spent on first connection and revoked on hand-back or stop.
- **Scoped, click-approved auth transfer:** `graft remote pair` never syncs cookies, history, or bookmarks continuously — carryover requires an explicit human click for one named site and fails closed on account mismatch.
- **Zero password storage & origin-matched secrets:** Chrome's own password manager fills saved logins; OTPs are typed directly into the origin-matched tab without returning the code to agent memory.
- **Background tabs by default:** Reads, watchers, and background runs never steal focus unless a call explicitly requests foreground sign-in.

## License

MIT — see [LICENSE](LICENSE).
