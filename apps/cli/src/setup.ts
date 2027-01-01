import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { flag, has, type Args } from "browserkit/dist/args.js";
import { printJson } from "browserkit/dist/output.js";
import type { Command } from "browserkit/dist/usage.js";
import { dataDirectory } from "./client.js";
import type { DaemonHost } from "./host.js";
import { install } from "./install.js";
import { applyChromeFlags, defaultFlagEnv, undoChromeFlags, type FlagEnv } from "./chrome-flags.js";
import { setupPrompts, terminalAsk } from "./setup-prompts.js";
import { firstRunSmoke, mcpRegistrationLines } from "./setup-smoke.js";
import {
  formatAllSetupModes,
  parseSetupMode,
  runHttpModeSetup,
  runIsolatedModeSetup,
  SETUP_MODE_ORDER,
  SETUP_MODES,
  type SetupModeCheckResult,
} from "./setup-modes.js";

// `graft setup` supports three explicit modes ordered from least to most demanding:
//   http      — Direct HTTP + API Index only (no browser, extension, or daemon required).
//   isolated  — Dedicated local Chrome profile (never touches personal Chrome).
//   extension — Existing Chrome via the Graft extension (explicit opt-in; default legacy flow).
// Never silently escalates from http -> isolated -> extension.

function printModeResult(result: SetupModeCheckResult, asJson: boolean): number {
  if (asJson) {
    printJson(result);
    return result.ok ? 0 : 1;
  }
  process.stdout.write(`${result.detail}\n`);
  if (result.nextSteps.length) {
    process.stdout.write("Next steps:\n");
    for (const step of result.nextSteps) process.stdout.write(`  - ${step}\n`);
  }
  return result.ok ? 0 : 1;
}

async function handleModeOrDescribe(
  args: Args,
  say: (line: string) => void,
): Promise<number | undefined> {
  if (has(args, "describe")) {
    if (has(args, "json")) {
      printJson({
        ok: true,
        silentEscalation: false,
        modes: SETUP_MODE_ORDER.map((mode) => SETUP_MODES[mode]),
      });
    } else {
      for (const line of formatAllSetupModes()) say(line);
    }
    return 0;
  }
  const rawMode = flag(args, "mode");
  if (rawMode === undefined) return undefined;
  const mode = parseSetupMode(rawMode);
  if (!mode) {
    say(`Unknown setup mode '${rawMode}'. Valid modes: http, isolated, extension.`);
    return 2;
  }
  if (mode === "http")
    return printModeResult(await runHttpModeSetup(dataDirectory()), has(args, "json"));
  if (mode === "isolated")
    return printModeResult(await runIsolatedModeSetup(dataDirectory()), has(args, "json"));
  return undefined;
}

async function setup(host: DaemonHost, args: Args): Promise<number> {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
  const say = (line: string) => process.stdout.write(line + "\n");
  const flagEnv = defaultFlagEnv(dataDirectory());
  if (has(args, "undo-flags") || has(args, "quiet-bar")) return flagsOnly(args, flagEnv);

  const modeCode = await handleModeOrDescribe(args, say);
  if (modeCode !== undefined) return modeCode;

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
  await finishSetup(host, args, root);
  return 0;
}

function flagsOnly(args: Args, flagEnv: FlagEnv): number {
  const result = has(args, "undo-flags") ? undoChromeFlags(flagEnv) : applyChromeFlags(flagEnv);
  process.stdout.write(`${result.done ? "Done" : "Skipped"}: ${result.detail}.\n`);
  return result.done ? 0 : 1;
}

async function finishSetup(host: DaemonHost, args: Args, root: string): Promise<void> {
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
      summary: "configure HTTP, isolated Chrome, or existing Chrome extension mode",
      help: `Usage: graft setup [--mode <http|isolated|extension>] [--describe] [--connect-agents] [--again] [--yes] [--no-wait] [--no-smoke] [--quiet-bar] [--undo-flags] [--json]

Three explicit modes ordered from least to most demanding (zero silent escalation):
  http       Direct HTTP + portable API Index (no Chrome, extension, or daemon required).
  isolated   Dedicated local Chrome profile directory (never touches personal Chrome).
  extension  Existing Chrome via the unpacked Graft extension (explicit opt-in).

Use --describe (with optional --json) to inspect prerequisites for all three modes.
Without --mode, runs the extension setup flow: installs the graft command and skill, opens
chrome://extensions, copies the extension folder, prints the three clicks and waits until
Graft connects. --again repeats any missing install step; --no-wait prints the clicks without
waiting; --yes is the short, non-interactive wait for CI; --no-smoke skips the first-run read.
On a terminal it offers to connect other coding agents (never without a yes or --connect-agents).
If Chrome's debugging banner gets in your way, --quiet-bar sets up --silent-debugger-extension-api;
--undo-flags undoes it.`,
      run: (args) => setup(host, args),
    },
  ];
}
