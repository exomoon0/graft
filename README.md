<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/brand/graft-github-banner-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="assets/brand/graft-github-banner.png" />
    <img alt="Graft — The web is programmable again." src="assets/brand/graft-github-banner-dark.png" width="100%" />
  </picture>
</p>

# Graft

**Give your agent a programmable browser.** Use the sites you already have access to, in your own signed-in Chrome.

| Power                         | What your agent can do                                                                       |
| ----------------------------- | -------------------------------------------------------------------------------------------- |
| **Control** · Browser Control | Open a supplier portal, search for a part and read the stock table.                          |
| **Program** · Site-to-API     | Capture the lookup while browsing. If it's reusable, check another part from code or MCP.    |
| **Modify** · Patches          | Add an availability column to your support desk or build a local view across sites.          |
| **Observe** · Watchers        | Run a scheduled check and alert you when the right part is available at the right warehouse. |

Use any one on its own. Combine them when the same lookup belongs in a script, on a page and in an alert. Your agent chooses the rule. Graft runs it within the permissions you grant. You can [hand control back to a person](docs/tools-for-agents.md) when a decision needs one.

[Website](https://graft.exomoon.dev/) · [Connect an agent](#connect-an-agent) · [How mapping works](#turn-a-search-into-a-tool) · [Measurements](docs/evals.md) · [Security](#what-gets-access)

## Install

Node.js 22.19+ and Chrome.

```sh
npm install -g @exomoon0/graft
graft setup
```

Open `chrome://extensions`, turn on **Developer mode**, choose **Load unpacked** and select the folder printed by setup. Reload the extension if it's already installed. Follow any PATH or permission prompts.

Verify the connection with a read-only call. This prints a count so you can check the connection without sharing your tab titles or URLs.

```sh
graft doctor
graft repl 'return (await browser.tabs()).length'
```

<details>
<summary>Install from source or update</summary>

```sh
git clone https://github.com/exomoon0/graft.git
cd graft
node scripts/setup.mjs
```

The [macOS and Linux installer](install.sh) and [Windows installer](install.ps1) can bootstrap dependencies. Use `graft update` for a source install. For npm, run `npm install -g @exomoon0/graft@latest` followed by `graft setup --again`.

</details>

## Connect an agent

Choose the command for your client.

| Client      | Command                             |
| ----------- | ----------------------------------- |
| Claude Code | `claude mcp add graft -- graft mcp` |
| Codex       | `codex mcp add graft -- graft mcp`  |
| Gemini CLI  | `gemini mcp add graft graft mcp`    |

The default MCP server exposes two tools, `browser_code` and `catalog_search`. Restart your client if needed, then try this with a non-sensitive page open.

> Use Graft to read the page I have open. Give me the title and the first two headings. Don't click anything.

[Cursor, VS Code and Claude Desktop setup](docs/agent-setup.md) · [Remote MCP](docs/web-mcp.md) · [Agent tool reference](docs/tools-for-agents.md)

## Turn a search into a tool

Choose a site you're authorized to use. The domain, operation and parameters below are examples. Replace them with the ones you capture.

**1. Capture.** Run the following command, search for two different items in the opened tab, then press Enter in the terminal to finish recording.

```sh
graft map https://shop.example
```

**2. Inspect.** Find the read operation and check its inputs. Look for the parameter that changed between searches.

```sh
graft ops shop.example
```

**3. Replay.** Try a third query. Check that the returned results match the new query.

```sh
graft call shop.example search '{"q":"headphones"}'
```

**4. Share the interface.** Export the map as OpenAPI or start an MCP server limited to that site's mapped tools.

```sh
graft export shop.example
graft mcp --site shop.example
```

Some interactions have no reusable request. Others need a signed-in tab, fresh headers or another capture after the site changes. Use `graft heal shop.example --repair` to attempt repair. Site scoping limits which tools appear. Configure grants separately to restrict writes.

## What else can you do?

| Task                      | Where to start                                                                                                                                                                                                     |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Watch a price or a status | Run a scheduled check as plain code. Inspect observations with `graft watchers history <name>`. Checks can notify subscribed MCP clients or configured webhooks. Keep the daemon and any required browser running. |
| Change the page           | Add a persistent JavaScript patch or build a local dashboard from authorized sources. Inspect installed patches with `graft patches list`.                                                                         |
| Separate accounts         | Use `graft space use shared` for exclusive access to the shared Space, or `graft space create work --isolated` followed by `graft space use work` for a dedicated managed profile.                                 |
| Ask for human review      | Have your workflow explicitly request a handoff before a sensitive step. To open a viewer for an existing tab, run `graft handoff <tab-id>`.                                                                       |
| Inspect a run             | Use `graft status` for the execution timeline and [action receipts](docs/browser-action-receipts.md) for what was observed.                                                                                        |

<details>
<summary>Use the Node SDK</summary>

Install the package in your project with `npm install @exomoon0/graft`. The SDK connects directly to the running daemon.

```js
import { connect } from "@exomoon0/graft";

const graft = await connect();
try {
  console.log(await graft.eval("return (await browser.tabs()).length"));
} finally {
  graft.close();
}
```

</details>

<details>
<summary>Record a session</summary>

Install FFmpeg and ffprobe. Window capture requires a visible window and screen recording permissions. On Linux it also needs X11 tools.

```sh
graft record start --chat demo --out ./take
graft repl 'return (await browser.tabs()).length' --session demo
graft record stop --chat demo --out ./take
```

Review the MP4 for sensitive content. The timed log depends on matching trace events.

</details>

## What gets access?

- **Your agent can read the pages you connect.** Use a separate profile for sensitive work. Chrome manages saved passwords. Visible page data can still reach your agent.
- **Browser work runs in the background by default.** Browser prompts and site challenges can interrupt it. Temporary tabs may close when a run ends.
- **You choose where to pause.** Put a handoff before consequential actions. Verify the result on the site before treating a write as complete.
- **Local services default to loopback.** Remote listeners and tunnels change who can reach them. Keep handoff links and single-use pairing secrets private. Pairing encrypts the connection and does not transfer website logins by itself. [Pairing](docs/remote-pairing.md) · [Scoped sign-in transfer](docs/remote-signin-carryover.md)
- **Graft has no embedded model.** Plain checks and supported replays can run without model calls. Your agent and outside data providers may charge separately.

<details>
<summary>Core concepts</summary>

- **Browser** — a connected Chrome instance running Graft.
- **Profile** — one named Chrome profile with its own cookies and logins.
- **Space** — a named working lane: the shared Space uses your existing signed-in Chrome profile with an exclusive lease, while an isolated Space (`--proxy` or `--isolated`) binds a dedicated managed profile with its own proxy, timezone and locale.
- **Session** — a named browser-code realm whose variables and files can span calls. Temporary tabs can close at the end of an execution.
- **Execution** — one run of browser code, an operation, or a watcher check (`graft status`).
- **Operation** — one mapped site call with typed inputs.
- **Ability** — a saved, tested workflow on a site.
- **Patch** — a lasting page upgrade (single-site Boost or local cross-site Patch page).
- **Watcher** — a scheduled check that runs without a model and reports when its condition passes.
- **Request** — an action paused for human input (sign-in, approval, or payment).
- **Receipt** — a structured record of what ran and what was verified, including uncertainty.

</details>

## Evidence and limits

[Evaluation notes](docs/evals.md) include failures, retries and test conditions. The published five-task timing comparison used public APIs. It doesn't measure the speed of replaying a captured site operation.

[Feature inventory](FEATURES.md) · [Developer utilities](docs/dev-utilities.md) · [MIT license](LICENSE)
