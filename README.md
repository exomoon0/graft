<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/brand/graft-github-banner-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="assets/brand/graft-github-banner.png" />
    <img alt="Graft — The web is programmable again." src="assets/brand/graft-github-banner-dark.png" width="100%" />
  </picture>
</p>

<p align="center">
  <strong>Browser control that learns as it goes.</strong><br />
  Give agents with CLI, MCP, or Node access control of your Chrome, with typed site operations, live patches, and model-free watcher checks.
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

Graft drives the Chrome profile you connect, with its existing logins and extensions. Work runs in background tabs by default; browser prompts, site challenges, or explicit foreground actions can interrupt. Graft runs locally with no embedded model or model API key. The agent you connect may charge for its own model use.

## Install

Requires **Node.js 22.19+** (`node --version`). Install from source. The npm package is not listed as a public install option until the registry release is verified.

| Method | Command |
| --- | --- |
| macOS / Linux | `curl -fsSL https://raw.githubusercontent.com/exomoon0/graft/main/install.sh \| sh` |
| Windows (PowerShell) | `irm https://raw.githubusercontent.com/exomoon0/graft/main/install.ps1 \| iex` |
| From a clone | `node scripts/setup.mjs` |

The installers bootstrap dependencies, then set up the background service and native host. Follow any permission or PATH instructions in the output.

1. Open `chrome://extensions` if setup doesn't open it for you. Turn on **Developer mode**.
2. Click **Load unpacked** and select the extension folder. If setup couldn't copy the path, use the path it prints. If the extension is already loaded, reload it there.
3. Run `graft doctor`, then try the read-only tabs example below. Setup exiting is not proof that Chrome is connected.

- **Update a source installation:** `graft update`.
- **Optional debugger banner suppression:** Chrome works with its normal settings. Fully quit Chrome before relaunching with `--silent-debugger-extension-api`. On Windows/Linux, add the flag to your Chrome shortcut. On macOS, keep the real Chrome app in your Dock and use `open -a "Google Chrome" --args --silent-debugger-extension-api` for a fresh launch or an explicitly configured LaunchAgent.
- **App roots:** `~/.local/share/graft` (Linux), `~/Library/Application Support/Graft` (macOS), or `%LOCALAPPDATA%\Graft` (Windows). Daemon data defaults to the `data/` subdirectory. Linux XDG settings and `GRAFT_DATA_DIR` can override the defaults.

---

## What It Does

### 1. Real Browser Control

Drive a connected Chrome profile with natural input events. Use `page.form()` to discover form fields and `page.fillForm()` to fill them; custom controls may take extra steps. A workflow can explicitly pause for sign-in, approval, or payment review. Graft does not intercept every payment automatically. The CLI handoff command opens a live viewer for an existing tab.

```sh
graft repl 'return await browser.tabs()' # list tabs in your connected Chrome
graft handoff 12                         # open a live viewer (replace 12 with the real tab ID)
```

Temporary tabs can close when an execution finishes. Borrowed tabs stay open, and an explicitly kept tab can return to the user. Tabs in an active handoff or recording may remain open.

Graft-driven tabs block common ads and trackers on by default with a lightweight local filter engine: standard network block and exception rules, cosmetic element hiding, and local no-op replacement resources. The rules ship with Graft and are cached locally on first enabled use; if the filter is unavailable, requests pass through rather than breaking a page. Blocked counts appear in per-site health counters (`graft status`, `graft doctor`) and in each browser cell receipt (`adBlock: {enabled, blocked}`). Opt out for a run with `--no-ad-block` (or opt back in with `--ad-block`), set `GRAFT_AD_BLOCK=0`, use `graft settings set adBlock=false`, or pass `connect({ adBlock: false })` in the SDK.

### 2. Site → API
Capture a flow on a site you're authorized to use and inspect the actual operations Graft generates. Supported requests can replay without a model call, and mapped operations can be exported as OpenAPI or served through a focused MCP server. A flow without a reusable request may still need the UI. Sign-in, site changes, or stale request data can require interaction or a new capture. The host and operation names below are examples.

```sh
graft map https://shop.example         # capture a flow once, compile its API
graft ops shop.example                 # inspect mapped operations and typed inputs
graft call shop.example search '{"q":"headphones"}'
graft export shop.example              # export its mapped operations as OpenAPI
graft mcp --site shop.example          # expose only this mapped site over MCP
graft heal shop.example --repair       # detect drift and attempt repair
```

### 3. Live Patches *(Powered by Site → API)*
Use persistent local JavaScript to change supported pages or build a local Patch page that draws on authorized sources. Plain scripts need no model call; optional model use and third-party data may cost. Cross-site access still depends on permissions and browser rules. Price histories and ratings require actual data sources, and site changes may require updating the patch.

```sh
graft patches list                     # inspect installed site patches and boosts
graft patches enable <boost-id>        # enable the Boost in the connected browser
graft patches open <slug>              # open a local cross-site Patch page
```

### 4. Zero-Token Watchers
Watch a supported page or mapped operation using a scheduled check. Checks that run as plain code can use **0 model tokens** while waiting. Graft logs observations in SQLite and can notify a subscribed MCP client or send a configured webhook. The consumer must be listening and decide what to do next; Graft does not start arbitrary agents or reserve items. Keep the daemon and any required browser online.

```sh
graft watchers list                    # see armed watchers and status
graft watchers history <name>          # inspect SQLite time-series history
```

### 5. Remote Access & Built-in Recorder

- **Remote access:** Pairing authorizes a peer; it does not automatically share browser sessions. A pairing secret is single-use, expires after 15 minutes, and is base64url-encoded, not encrypted. The peer connection is encrypted. Keep pairing secrets private and out of model prompts. Revoking a peer removes access through that pairing; it does not log websites out.
- **Built-in recorder:** Start a recording, run a named session, then stop to save the MP4 and, when matching trace events are available, a timed `events.json` receipt. FFmpeg and ffprobe are required. Window capture needs a visible, unminimized window and may require OS permissions (and X11 tools on Linux). Use the recorder's tab-capture mode for separate clips per driven tab. Review recordings for sensitive pixels before sharing; capture can fail and a recording alone doesn't prove an external action succeeded.

```sh
graft record start --chat demo --out ./take
graft repl 'return await browser.tabs()' --session demo
graft record stop --chat demo --out ./take
```

---

## Connect Your Agent

Connect a client with **CLI, MCP, or Node SDK** access after loading the Chrome extension. These are registration examples, not a client compatibility matrix. Make sure the client can find Graft on PATH, restart it if needed, then verify with a read-only call:

| Client | Setup |
| --- | --- |
| **Claude Code** | `claude mcp add graft -- graft mcp` |
| **Codex** | `codex mcp add graft -- graft mcp` |
| **Gemini CLI** | `gemini mcp add graft graft mcp` |
| **Cursor** | Add `"graft": { "command": "graft", "args": ["mcp"] }` to `~/.cursor/mcp.json` |
| **VS Code** | `code --add-mcp '{"name":"graft","command":"graft","args":["mcp"]}'` |
| **Claude Desktop** | Add `"graft": { "command": "graft", "args": ["mcp"] }` to `claude_desktop_config.json` |
| **Web / Remote MCP** | `graft mcp --http` (Streamable HTTP — see [docs/web-mcp.md](docs/web-mcp.md)) |

For Cursor and Claude Desktop, put the entry under `mcpServers`. A remote MCP client also needs an authenticated route to the server. See the [setup guide](https://github.com/exomoon0/graft/blob/main/docs/agent-setup.md).

---

## SDK & CLI

The Node/TypeScript SDK connects directly to a running daemon without starting a CLI subprocess per call. The import below assumes the SDK is installed; it is not a public npm-install instruction. Browser calls need a connected Chrome profile. The mapped call uses a placeholder host, operation and input; replace them with ones from your own map.

```js
import { connect } from "@exomoon0/graft";

const graft = await connect();
try {
  const urls = await graft.eval("return (await browser.tabs()).map((tab) => tab.url)");
  const items = await graft.call("shop.example", "searchProducts", { q: "headphones" });
  console.log({ urls, items });
} finally {
  graft.close();
}
```

<details>
<summary>More CLI commands, auth-proxy &amp; local developer utilities</summary>

```sh
graft doctor                           # verify daemon, extension, and per-site counters
graft status                           # unified execution timeline and latency stats
graft abilities                        # list, run, and test saved abilities
graft read https://example.com/story   # read a page as clean Markdown in a background tab
graft compile example.com --lang py    # generate a typed Python client
graft auth-proxy --allow 'example.com,*.example.com' --browser <profile>
graft settings                         # view or update privacy, pacing, and agent settings
graft cookies sync chrome --source-profile Default --domain example.com --to eval  # scoped local cookie copy
graft space use shared --session space-shared --ttl 300  # default shared Space, exclusive lease
graft space create work --proxy http://127.0.0.1:8080 --timezone Asia/Kolkata --locale en-IN  # isolated Space
graft space list|health|doctor|stop|remove [name] [--json]  # spaces overview, checks and lifecycle
graft profile list|create|launch|stop|remove <name>  # managed-profile alias (graft browsers stays)
```

- **MCP tool surfaces:** Default serves strictly `browser_code` and `catalog_search`. Pass `--tools full` for granular tools, `--tools data` for read-only browser data/history, or `--site <domain>` for a single mapped site. Site scope does not make a tool read-only; configure mapped grants for that.
- **Local developer utilities:** `graft cache`, `graft queue`, `graft poll`, `graft bundle-diff`, and `graft xray` ship locally with zero Chrome or daemon dependency ([docs/dev-utilities.md](docs/dev-utilities.md)).
- **Full capability inventory:** [FEATURES.md](FEATURES.md).

</details>

---

## Measured

Local fixture results on `2c915946` and separate observations from the 14 Dec 2026 evaluation. See [docs/evals.md](docs/evals.md) for the methods, failures, and limits. These results are not guarantees about live sites.

| Suite | Measured Result |
| --- | --- |
| **Real-Chrome fixture eval** (27 tasks) | **First run: 19/23 decided (83%)**, 4 harness errors; $1.74 model cost. After two retries: **19/25 decided (76%)**, 2 harness errors. |
| **Bot detectors in real Chrome** (no model) | Dated observations: CreepJS pass and Sannysoft 20/20; Pixelscan reported human on a follow-up. The headless comparison used a different network. |
| **Public APIs vs agent-driven UI** (5 tasks) | Public API calls in browser cells: **0.4–2.5 s, zero model tokens** vs UI **6.8–56.3 s**. 3/5 answers matched. This did not measure mapped operations. |
| **Idle watchers** (5 watchers, 10 min) | **0 model tokens** · ~322 MB daemon RSS |

---

## How It Works

```mermaid
flowchart LR
  agents([Agents]) --> cli
  agents --> sdk[Node SDK]
  subgraph local [This Machine · 127.0.0.1]
    cli[graft CLI & MCP] --> daemon[Daemon: control, site APIs, watchers]
    daemon --- store[(Local SQLite & Patches)]
    sdk --> daemon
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
- **Space** — a named working lane: the shared Space uses your existing signed-in Chrome profile with an exclusive SQLite lease, while an isolated Space (`--proxy` or `--isolated`) binds a dedicated managed profile with its own proxy, timezone and locale.
- **Session** — a named browser-code realm whose variables and files can span calls. Temporary tabs can close at the end of an execution.
- **Execution** — one run of browser code, an operation, or a watcher check (`graft status`).
- **Operation** — one mapped site call with typed inputs.
- **Ability** — a saved, tested workflow on a site.
- **Patch** — a lasting page upgrade (single-site Boost or local cross-site Patch page).
- **Watcher** — a scheduled check that can run without a model and reports when its condition passes.
- **Request** — an action paused for human input (sign-in, approval, or payment).
- **Receipt** — a structured record of what ran and what was verified, including uncertainty.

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

- **Local-first by default:** The daemon's local surfaces, approvals inbox, Patch pages, and handoff viewer default to loopback. Remote listeners, explicit binds, reverse proxies, and tunnels change reachability; a public-URL option describes an existing route rather than exposing one by itself.
- **Private handoff links:** The initial link redeems a short-lived token once (10 minutes by default). The viewer may reconnect with its scoped cookie within the permitted grace period; handback and stop end access.
- **Session boundaries:** Pairing is not continuous sync and does not establish a destination login. Any available sign-in handoff is scoped and requires approval by default. Unsupported sites, protected categories, ambiguous identities, inseparable accounts or additional site verification can leave a destination unsigned-in or unverified. Verify the destination; use ordinary manual sign-in when needed. Revoking a peer does not terminate a website session independently.
- **Passwords and page data:** Chrome manages saved logins; Graft does not store plaintext passwords. Browser automation can still expose visible content to the connected agent, and recordings can contain sensitive information. Scope access and review what you share.
- **Background by default:** Explicit foreground steps, browser prompts, and site challenges can still need your attention.

## License

MIT — see [LICENSE](LICENSE).
