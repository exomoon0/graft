import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { has, type Args } from "browserkit/dist/args.js";
import type { Command } from "browserkit/dist/usage.js";
import { dataDirectory } from "./client.js";
import type { DaemonHost } from "./host.js";
import { install } from "./install.js";
import { applyChromeFlags, defaultFlagEnv, undoChromeFlags, type FlagEnv } from "./chrome-flags.js";
import { setupPrompts, terminalAsk } from "./setup-prompts.js";
import { firstRunSmoke, mcpRegistrationLines } from "./setup-smoke.js";

// `graft setup` installs the shim and the skill, then guides the user through the only manual step:
// loading the unpacked extension in Chrome. The script opens chrome://extensions, copies the folder
// and polls `graft doctor` until the extension pairs. `graft doctor` says what is still missing.

async function setup(host: DaemonHost, args: Args): Promise<number> {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
  const say = (line: string) => process.stdout.write(line + "\n");
  const flagEnv = defaultFlagEnv(dataDirectory());
  if (has(args, "undo-flags") || has(args, "quiet-bar")) return flagsOnly(args, flagEnv);
  const script = join(root, "scripts", "setup.mjs");
  if (!existsSync(script)) {
    say(`Graft setup script not found at ${script}.`);
    return 1;
  }
  const flags = [
    ...(has(args, "again") ? ["--again"] : ["--extension"]),
    ...(has(args, "yes") ? ["--yes"] : []),
    ...(has(args, "no-wait") ? ["--no-wait"] : []),
  ];
  if (!has(args, "again")) {
    const code = await install();
    if (code !== 0) return code;
    if (has(args, "no-register"))
      say("The native host is registered by Graft's installer; nothing to skip.");
  }
  execFileSync(process.execPath, [script, ...flags], { cwd: root, stdio: "inherit" });
  await finishSetup(host, args, root, flagEnv);
  return 0;
}

function flagsOnly(args: Args, flagEnv: FlagEnv): number {
  const result = has(args, "undo-flags") ? undoChromeFlags(flagEnv) : applyChromeFlags(flagEnv);
  process.stdout.write(`${result.done ? "Done" : "Skipped"}: ${result.detail}.\n`);
  return result.done ? 0 : 1;
}

async function finishSetup(
  host: DaemonHost,
  args: Args,
  root: string,
  flagEnv: FlagEnv,
): Promise<void> {
  const say = (line: string) => process.stdout.write(line + "\n");
  const interactive = !has(args, "yes") && process.stdin.isTTY === true && !process.env.CI;
  const bridge = join(root, "browser", "apps", "bridge", "dist");
  const connectAgents = async (): Promise<void> => {
    const { connectAgents } = (await import(
      pathToFileURL(join(bridge, "connect-agents.js")).href
    )) as {
      connectAgents: (server: {
        name: string;
        command: string;
        args: string[];
      }) => Promise<{ agent: string; done: boolean; detail: string }[]>;
    };
    const cli = join(root, "apps", "cli", "dist", "cli.js");
    for (const row of await connectAgents({
      name: "graft",
      command: process.execPath,
      args: [cli, "mcp"],
    }))
      say(`   ${row.done ? "Connected" : "Could not connect"} ${row.agent} (${row.detail})`);
  };
  // Other agents' configs change only when the user said so: this flag, or a yes at the prompt.
  if (has(args, "connect-agents")) await connectAgents();
  await setupPrompts({
    interactive,
    ask: terminalAsk(),
    say,
    applyFlags: () => applyChromeFlags(flagEnv),
    detectAgents: async () => {
      if (has(args, "connect-agents")) return [];
      const table = (await import(pathToFileURL(join(bridge, "agent-table.js")).href)) as {
        agentTargets: () => { id: string }[];
      };
      return table.agentTargets().map((target) => target.id);
    },
    connectAgents,
  });
  // The whoa check, last because it needs the finished install: one real background-tab read.
  // Skippable with --no-smoke and never fatal -- a failed check is a warning, setup stays done.
  if (!has(args, "no-smoke")) await firstRunSmoke(host, say);
  for (const line of mcpRegistrationLines()) say(line);
}

export function setupCommands(host: DaemonHost): Command[] {
  return [
    {
      name: "setup",
      group: "Get started",
      summary: "finish setup by loading the Graft extension in Chrome",
      help: `Usage: graft setup [--connect-agents] [--again] [--yes] [--no-wait] [--no-smoke] [--quiet-bar] [--undo-flags]

Installs the graft command and the Graft skill, opens chrome://extensions, puts the extension
folder on your clipboard, prints the three clicks and waits until Graft connects. No Chrome
flags are needed. --again repeats any missing install step (native host, service, extension).
--no-wait prints the clicks without waiting; --yes is the short, non-interactive wait for CI.
When a browser is connected it ends with a first-run check -- one real read in a hidden
background tab, timed -- and copy-paste MCP lines for other agents. --no-smoke skips that read;
a failed read warns but never fails setup.
On a terminal it then offers two opt-ins, each off unless you say yes: Chrome launch flags and
adding Graft's MCP server to your coding agents' configs. Graft never edits another agent's
config without that yes or --connect-agents. No API key or model setup is needed.
--quiet-bar adds the optional Chrome flags to your Chrome launcher (Linux .desktop, Windows
shortcuts, macOS "Graft Chrome" app); --undo-flags removes them again.`,
      run: (args) => setup(host, args),
    },
  ];
}
