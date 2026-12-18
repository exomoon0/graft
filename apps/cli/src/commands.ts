import { routineLine } from "./list-lines.js";
import { COMMANDS as BROWSERKIT_COMMANDS } from "browserkit/dist/commands/index.js";
import { flag, has, type Args } from "browserkit/dist/args.js";
import type { Command } from "browserkit/dist/usage.js";
import { blockedCommands } from "./blocked.js";
import { cooldownsCommand } from "./cooldowns-cmd.js";
import { eventsCommand } from "./events-cmd.js";
import { browsersCommands } from "./browsers.js";
import { browserCommands } from "./browser-commands.js";
import { fetchCommand } from "./fetch-cmd.js";
import { readCommand } from "./read-cmd.js";
import { liveCommand } from "./live-cmd.js";
import { tabHandoffCommand } from "./tab-handoff-cmd.js";
import { tabCommand } from "./tab-cmd.js";
import type { DaemonHost } from "./host.js";
import { install } from "./install.js";
import { skillCommand } from "./skill-cmd.js";
import { mcpCommands } from "./mcp-commands.js";
import { settingsCommand } from "./settings.js";
import { attentionCommand } from "./attention-cmd.js";
import { setupCommands } from "./setup.js";
import { doctorCommand } from "./doctor.js";
import { rollbackCommand } from "./rollback.js";
import { reCommand } from "./re-cmd.js";
import { listTools, runTool } from "./tools.js";
import { abilitiesCommand } from "./abilities-cmd.js";
import { updateGraft } from "./update-flow.js";
import { recordCommand } from "./record-cmd.js";
import { pdfCommand } from "./pdf-cmd.js";
import { otpCommand } from "./otp-cmd.js";
import { blackCommand } from "./black.js";
import { streamCommand } from "./stream-cmd.js";
import { sqlCommand } from "./sql-cmd.js";
import { authProxyCommand } from "./auth-proxy-cmd.js";
import { traceCommand } from "./trace-cmd.js";
import { triggerCommand } from "./trigger-cmd.js";
import { approvalsCommand } from "./approvals-cmd.js";
import { sandboxCommand } from "./sandbox-cmd.js";
import { patchesCommand } from "./patches-cmd.js";
import { sitesCliCommand } from "./sites-cmd.js";
import { permissionsCommand } from "./permissions-cmd.js";
import { remoteCommands } from "./remote-cmd.js";
import { cacheCommand } from "./cache-cmd.js";
import { queueCommand } from "./queue-cmd.js";
import { pollCommand } from "./poll-cmd.js";
import { bundleDiffCommand } from "./bundle-diff-cmd.js";
import { xrayCommand } from "./xray-cmd.js";
import { executionDeclaration } from "./execution-location.js";

// Every command Graft has: its own chat commands, then browserkit's commands in the same groups.
// Help and the README list only CORE: real Chrome control, the site-to-API compiler and
// watchers. The rest (including `tool` and `otp`) stay callable for scripts and agent
// guidance, unlisted.

const ROUTINE_ACTIONS = new Set(["create", "list", "pause", "delete", "run"]);

function routinePayload(args: Args): Record<string, unknown> {
  const action = args.positional[0];
  if (!action || !ROUTINE_ACTIONS.has(action))
    throw new Error(
      'Usage: graft routine create "<instruction>" [--schedule "every 15 minutes"] [--title t] [--check code] [--sites a,b] | list | pause <id> | delete <id> | run <id>',
    );
  if (action === "create") return { action, ...routineCreateFields(args) };
  if (action === "list") return { action };
  const routineId = args.positional[1];
  if (!routineId) throw new Error(`Usage: graft routine ${action} <routineId>`);
  return { action, routineId };
}

function routineCreateFields(args: Args): Record<string, unknown> {
  const fields: Record<string, unknown> = {
    instruction: args.positional.slice(1).join(" ").trim(),
  };
  for (const name of ["title", "schedule", "check"] as const) {
    const value = flag(args, name);
    if (value) fields[name] = value;
  }
  const sites = flag(args, "sites");
  if (sites)
    fields.sites = sites
      .split(",")
      .map((site) => site.trim())
      .filter(Boolean);
  const chat = flag(args, "chat");
  if (chat) fields.chatId = chat;
  const webhook = flag(args, "webhook");
  if (webhook) fields.webhook = webhook;
  const webhookSecret = flag(args, "webhook-secret");
  if (webhookSecret) fields.webhookSecret = webhookSecret;
  if (has(args, "webhook-only")) fields.webhookOnly = true;
  const browser = flag(args, "browser");
  if (browser) fields.browser = browser;
  const effect = flag(args, "effect");
  if (effect) fields.effect = effect;
  return fields;
}

async function routineCommand(host: DaemonHost, args: Args): Promise<number> {
  const value = await callGraftTool(host, "routine", routinePayload(args), "routine");
  if (has(args, "json")) process.stdout.write(JSON.stringify(value, null, 2) + "\n");
  else
    for (const item of Array.isArray(value) ? value : [value])
      process.stdout.write(routineLine(item) + "\n");
  return 0;
}

async function callGraftTool(
  host: DaemonHost,
  tool: string,
  input: Record<string, unknown>,
  label: string,
): Promise<unknown> {
  const client = await host.connect();
  const reply = await client.tool({
    kind: "core.tool.call",
    tool,
    session: "cli",
    arguments: input,
  });
  const text = ((reply.content as { text?: string }[] | undefined) ?? [])
    .map((part) => part.text ?? "")
    .join("");
  if (reply.isError === true) throw new Error(text || `The ${label} command failed.`);
  return JSON.parse(text || "null") as unknown;
}

/** Automations are routines in the code; `graft routine` stays as the same command. */
function automationCommand(host: DaemonHost, name: string): Command {
  return {
    name,
    group: "Graft",
    summary: "create, list, run, pause or delete automations (routines)",
    help: `Usage: graft automation create "<instruction>" [--schedule "every 15 minutes"] [--title t]
         [--check "<browser code>"] [--sites a.com,b.com] [--chat <chatId>] [--browser <name>]
         [--webhook <url> [--webhook-secret <secret>] [--webhook-only]] [--effect read|write|irreversible]
       graft automation list [--json] | run <routineId> | pause <routineId> | delete <routineId>

Creates the automation in a new scope (or --chat <scopeId> from list). Its check runs on
schedule with no model; when it passes, Graft alerts you, fires the watcher event and POSTs
--webhook {id, routineId, title, value, firedAt} if set (X-Graft-Delivery: <id>; a secret adds
X-Graft-Signature: t=<unix>,v1=<hex HMAC of t.body>). --webhook-only skips the alert. --browser
pins a connected Chrome profile. A watcher (--check) is a read unless --effect says otherwise.
list shows each one's last run and error; run starts one now.
\`graft routine\` is the same command.`,
    run: (args) => routineCommand(host, args),
  };
}

function watcherCommands(host: DaemonHost): Command[] {
  return [
    automationCommand(host, "automation"),
    { ...automationCommand(host, "routine"), hidden: true },
  ];
}

function graftOnlyCommands(host: DaemonHost): Command[] {
  return [
    doctorCommand(host),
    rollbackCommand(),
    reCommand(),
    ...watcherCommands(host),
    ...toolCommands(host),
  ];
}

/** The browser tools, settings and install commands. */
function toolCommands(host: DaemonHost): Command[] {
  return [
    {
      name: "tools",
      group: "Graft",
      summary: "the browser tools and their full guidance",
      help: `Usage: graft tools [--find <topic>] [--json]

Searches every tool's name, guidance and input schema, so "what can you do about media" is one
call instead of 40 KB of prose. --json prints the matching tools.`,
      run: async (args) => listTools(await host.connect(), has(args, "json"), flag(args, "find")),
    },
    {
      name: "tool",
      group: "Graft",
      summary: "run one browser tool",
      help: `Usage: graft tool <browser_code|browser_tabs|browser_context|crawl|site_mapper|routine> '<json>'
       [--session name] [--browser name] [--json] [--no-color]

--browser keeps the session in one Chrome profile (a name from graft browsers), needed when more
than one is connected. --json prints one machine-readable envelope (no ANSI); output is plain automatically when stdout
is not a terminal.`,
      run: async (args) => {
        const session = flag(args, "session");
        const browser = flag(args, "browser");
        return runTool(await host.connect(), [
          ...args.positional,
          ...(session ? ["--session", session] : []),
          ...(browser ? ["--browser", browser] : []),
          ...(has(args, "json") ? ["--json"] : []),
          ...(has(args, "no-color") ? ["--no-color"] : []),
        ]);
      },
    },
    {
      name: "settings",
      group: "Graft",
      summary: "the agent settings in the connected Chrome",
      help: `Usage: graft settings [get]\n       graft settings set agentInFront=true hideAgentCursor=true humanLikeInput=true passwordManagerAutofill=true agentTabView=auto|split|thumbnails tabMode=shared-group|per-agent-group|separate-window\n\ntabMode is shared-group by default: new agent tabs open inactive in your existing window in the one shared Graft tab group. per-agent-group gives each session its own group in that window; separate-window puts new tabs in their own unfocused window. humanLikeInput (Human-like mouse and typing) is off by default. Set it true for a stealth run; GRAFT_HUMAN_INPUT=1 does the same for a process that loads the engine. passwordManagerAutofill lets Graft click your password manager's first suggestion on a sign-in form and suppresses Chrome's own dropdown meanwhile, when Chrome lets Graft attach while the menu is open; if the menu blocks attach, click it yourself or use Chrome's saved logins. Off unless you turn it on.`,
      run: async (args) => settingsCommand(await host.connect(), args.positional),
    },
    {
      name: "install",
      group: "Graft",
      summary: "put the graft command on the PATH and link the Graft skill",
      help: `Usage: graft install`,
      run: () => install(),
    },
    skillCommand(),
  ];
}

async function cdp(host: DaemonHost, args: Args): Promise<number> {
  const client = await host.connect();
  const action = has(args, "status") ? "status" : has(args, "stop") ? "stop" : "start";
  const reply = await client.cdp({
    action,
    ...(action === "start" ? { port: Number(flag(args, "port") ?? 9333) } : {}),
  });
  if (reply.error) throw new Error(String(reply.error));
  if (has(args, "json")) {
    process.stdout.write(JSON.stringify(reply, null, 2) + "\n");
    return reply.running ? 0 : 1;
  }
  if (!reply.running) {
    process.stdout.write("The CDP endpoint is not running. Start it: graft cdp\n");
    return 1;
  }
  process.stdout.write(`CDP endpoint: ${String(reply.connectUrl ?? reply.url)}\n`);
  process.stdout.write(`Browser WebSocket: ${String(reply.wsUrl)}\n`);
  process.stdout.write(
    `Playwright: chromium.connectOverCDP("${String(reply.connectUrl ?? reply.url)}")\n`,
  );
  return 0;
}

export function graftCommands(host: DaemonHost): Command[] {
  const overrides = new Map<string, Command>();
  for (const command of [
    ...setupCommands(host),
    ...browserCommands(host),
    ...blockedCommands(host),
  ])
    overrides.set(command.name, command);
  overrides.set("attention", attentionCommand(host));
  overrides.set("cooldowns", cooldownsCommand());
  for (const command of mcpCommands(BROWSERKIT_COMMANDS.find((item) => item.name === "map")))
    overrides.set(command.name, command);
  // Graft's `sites` hides zero-operation and ephemeral loopback/LAN clutter (see sites-cmd).
  overrides.set("sites", sitesCliCommand(host));
  overrides.set("cdp", {
    name: "cdp",
    group: "Browser",
    summary: "local DevTools Protocol endpoint for Playwright and Puppeteer",
    help: `Usage: graft cdp [--port 9333] [--status] [--stop] [--json]

Starts a 127.0.0.1-only CDP endpoint over Graft's agent tabs, through the running daemon. The
printed URL carries a token. Playwright: chromium.connectOverCDP(url). Puppeteer:
connect({browserURL: url}). Tabs opened through the endpoint close when the client disconnects.`,
    run: (args) => cdp(host, args),
  });
  overrides.set("update", {
    name: "update",
    group: "Browser",
    summary: "update Graft, rebuild, and set everything up again",
    help: `Usage: graft update

Waits until no routine, browser action or ability is running, checks pnpm is reachable,
fast-forwards this checkout (a dirty tree stops the update untouched), rebuilds, restarts the
daemon through the setup script, then runs graft doctor; doctor's verdict is the update's
verdict. Work still running is left running; Ctrl+C stops only the update. If the running extension reports the
new build, nothing more is needed; if it reports an older build it reloads itself on the next
heartbeat (about 20 seconds); if it reports no build, update opens chrome://extensions and prints
the Reload instruction, exiting non-zero until the extension is reloaded. When the update crossed
to a new revision, the newly built graft runs the final check. A failed build stops before any
restart.`,
    run: () => updateGraft(host),
  });
  const abilities = BROWSERKIT_COMMANDS.find((command) => command.name === "abilities");
  if (abilities) overrides.set("abilities", abilitiesCommand(abilities));
  // Graft owns `record start|stop`; the original gif/video/trace commands stay available.
  const originalRecord = BROWSERKIT_COMMANDS.find((command) => command.name === "record");
  overrides.set("record", recordCommand(originalRecord, host));
  // Their cells run through the host, so `--browser <name>` (pinned in cli-main) reaches them too.
  for (const command of BROWSERKIT_COMMANDS.filter((item) => SCOPED.has(item.name)))
    if (!overrides.has(command.name))
      overrides.set(command.name, { ...command, help: `${command.help}\n\n${BROWSER_NOTE}` });
  const own = [
    ...graftOnlyCommands(host),
    ...browsersCommands(host),
    fetchCommand(host),
    readCommand(host),
    liveCommand(host),
    tabHandoffCommand(host),
    tabCommand(host),
    eventsCommand(),
    streamCommand(host),
    sqlCommand(host),
    authProxyCommand(host),
    pdfCommand(),
    otpCommand(host),
    blackCommand(),
    traceCommand(),
    triggerCommand(host),
    approvalsCommand(host),
    patchesCommand(host),
    sandboxCommand(),
    permissionsCommand(),
    ...remoteCommands(),
    cacheCommand(),
    queueCommand(),
    pollCommand(),
    bundleDiffCommand(),
    xrayCommand(),
  ];
  // A command Graft defines itself replaces browserkit's; help lists each name once.
  const taken = new Set(own.map((command) => command.name));
  const commands = BROWSERKIT_COMMANDS.filter((command) => !taken.has(command.name)).map(
    (command) => overrides.get(command.name) ?? command,
  );
  // An override browserkit has no command for is Graft's own; keep it rather than drop it.
  const known = new Set([...taken, ...BROWSERKIT_COMMANDS.map((command) => command.name)]);
  const extra = [...overrides.values()].filter((command) => !known.has(command.name));
  return [...own, ...extra, ...commands].map((command) => {
    const declaration = executionDeclaration(command.name);
    return {
      ...command,
      ...(CORE.has(command.name) ? { hidden: false } : { hidden: true }),
      executionLocation: declaration.location,
      executionRemote: declaration.remote,
    };
  });
}

/** The commands help and the README list: the launch surface. */
export const CORE: ReadonlySet<string> = new Set([
  "setup",
  "doctor",
  "status",
  "update",
  "tabs",
  "repl",
  "map",
  "sites",
  "call",
  "compile",
  "auth-proxy",
  "abilities",
  "automation",
  "mcp",
  "black",
  "stream",
  "sql",
  "trigger",
  "trace",
  "handoff",
  "tab",
  "approvals",
  "patches",
  "boosts",
  "sandbox",
  "browsers",
  "settings",
  "remote",
  "cache",
  "queue",
  "poll",
  "bundle-diff",
  "xray",
]);

const SCOPED = new Set(["boosts", "map", "cookies"]);
const BROWSER_NOTE =
  "--browser <name> runs it in one connected Chrome profile (a name from graft browsers).";
