# Set up Graft (for AI agents)

You are helping a person connect Graft to the agent they use. Graft drives their real, signed-in Chrome. Follow these steps in order.

## Rules

- Never ask for API keys, passwords, codes or cookies in chat. If a sign-in is needed, the person does it in their own browser.
- Ask before you install anything or edit any config file. Say what you will run and which file you will change.
- Make one safe, read-only call before anything that acts on a site.
- Never place orders, send messages or change accounts while setting up.

## 1. Check what is there

Run `graft doctor` (Node.js 22.19.0 or newer is required). If `graft` is not found, ask to install it:

- macOS / Linux one-liner: `curl -fsSL https://raw.githubusercontent.com/exomoon0/graft/main/install.sh | sh`
- Windows (PowerShell) one-liner: `irm https://raw.githubusercontent.com/exomoon0/graft/main/install.ps1 | iex`
- From a clone: `node scripts/setup.mjs`

The source installers run setup, then the person loads or reloads the extension in `chrome://extensions`. If setup cannot open that page or copy the folder path, open it manually and use the printed path. Follow any permission or PATH instructions. Run `graft doctor` again, then verify Chrome with the read-only check below.

## 2. Add the MCP server

Ask first, then run the line for the person's client:

| Client         | Command or config                                                         |
| -------------- | ------------------------------------------------------------------------- |
| Claude Code    | `claude mcp add graft -- graft mcp`                                       |
| Codex          | `codex mcp add graft -- graft mcp`                                        |
| Gemini CLI     | `gemini mcp add graft graft mcp`                                          |
| VS Code        | `code --add-mcp '{"name":"graft","command":"graft","args":["mcp"]}'`      |
| Cursor         | `"graft": { "command": "graft", "args": ["mcp"] }` in `~/.cursor/mcp.json` |
| Claude Desktop | the same entry under `mcpServers` in `claude_desktop_config.json`         |

The client may need a restart to see the new tools.

## 3. Verify with one read-only call

Call `browser_code` with a read-only cell. It lists the open Chrome tabs and changes nothing. If it fails, run `graft doctor` and follow the one fix it names.

Then prove a real first success in the same `browser_code` tool: read the first lines of a page the person already has open, changing nothing:

```js
const tabs = await browser.tabs();
const tab = tabs.find((t) => !t.graftUi) ?? tabs[0];
if (!tab) return "no open tabs";
const page = await browser.page(tab);
const { text } = await page.read();
return { title: tab.title, url: tab.url, text: text.slice(0, 500) };
```

Success looks like an object with that page's title and URL plus a short text excerpt from the page itself. Show the person those lines: it proves Graft can read their real, signed-in Chrome, not just list tabs. If the cell errors, run `graft doctor`, follow the one fix it names, and retry the cell once.

## 4. Suggest three tasks

Offer the person three concrete things to try, for example:

1. "Summarize the article in my current tab."
2. "Find the cheapest flight from Delhi to Mumbai next Friday and list the top three, without booking."
3. "Capture this flow and inspect which operations I can reuse."

## 5. Offer one line for `AGENTS.md`

Ask before editing. If the person agrees, add this one line to their project's `AGENTS.md`:

```md
- Use the Graft MCP tools (`browser_code`, `catalog_search`) for anything that needs my real Chrome; read back the site before retrying any failed write.
```

## Writes, safely

A failed call carries `writeStatus` and `retryRule`. When `writeStatus` is `may_have_applied`, re-read the site to check what happened before you try again. When it lists `available`, pick one of those options.

## Optional Chrome flags for recording

Normal Graft setup does not require launch flags. If a dedicated Chrome instance used for
recording drops frames or stalls while hidden, you may choose to launch that recorder
with the following flags:

- `--disable-renderer-backgrounding`
- `--disable-background-timer-throttling`
- `--disable-backgrounding-occluded-windows`
- Windows only: `--disable-features=CalculateNativeWinOcclusion` (append the feature to any existing list).

Keep these on a separate recorder shortcut if needed. They can increase CPU and power use
and should not be added to a regular Chrome profile's launcher.
