import { exitAfterFlush } from "./exit.js";
import { readFileSync } from "node:fs";
import { closeSharedBridge as closeCrawlBridge } from "@browserkit/tools/browser-crawl";
import { closeSharedBridge, errorKind } from "@browserkit/tools/site-to-api";
import { parseMaxOutput } from "@graft/protocol";
import { has, parseArgs } from "browserkit/dist/args.js";
import { out, printError, setMaxOutput } from "browserkit/dist/output.js";
import { commandHelp, type Command } from "browserkit/dist/usage.js";
import { graftCommands } from "./commands.js";
import { DaemonHost, installGraftCliHost } from "./host.js";
import { applyCliTarget } from "./remote-cli.js";
import { applyAdBlockArgs } from "./adblock-options.js";
import { unknownCommandLine } from "./suggest.js";
import { exitCodeFor } from "./exit-codes.js";
import { formatUsage } from "./usage-format.js";
import { assertRemoteCommandAllowed } from "./execution-location.js";

// The full command line: the chat commands, and everything browserkit's command line can do, through Graft's daemon
// and the user's own Chrome. Exit codes match browserkit's: 2 needs input, 3 signed out, 4 no
// browser, 5 the API failed, 6 a bot wall answered. A usage error (an unknown command, a missing
// argument) is 2. Machine output goes to stdout; usage errors, progress and warnings to stderr.

const HELP = new Set(["help", "--help", "-h"]);
const VERSION = new Set(["version", "--version", "-v", "-V"]);

function printVersion(): number {
  const manifest = JSON.parse(
    readFileSync(new URL("../package.json", import.meta.url), "utf8"),
  ) as {
    version?: string;
  };
  out(`graft ${manifest.version ?? "unknown"}`);
  return 0;
}
const host = new DaemonHost();

/** Commands that parse `--host` themselves and never use the shared remote-target flags. */
const OWNS_TARGET_FLAGS = new Set(["mcp", "remote"]);

async function applyCommandTarget(name: string, args: ReturnType<typeof parseArgs>): Promise<void> {
  // `--browser <name>` works on every command that reaches Chrome (boosts, map, cookies, record
  // and browserkit's own), not only the ones that read it: with two Chromes connected, a command
  // without it used to fail as ambiguous or land in the wrong profile. `--host` and
  // `--browser <profile>@<remote>` choose the daemon; `mcp --http` keeps --host as its bind
  // address and handles its own remote target, and `remote` manages the config itself.
  if (OWNS_TARGET_FLAGS.has(name)) return;
  if (name === "tab" && args.positional[1] === "send") {
    // For tab send, --browser names the destination, not the profile that supplies the tabs.
    const sourceFlags = { ...args.flags };
    delete sourceFlags.browser;
    await applyCliTarget(host, { ...args, flags: sourceFlags });
    return;
  }
  if (name === "otp" && args.positional[1] === "fetch") {
    // The opt-in local IMAP helper uses --host for the IMAP server, never as a remote daemon.
    return;
  }
  await applyCliTarget(host, args);
}

async function main(argv: string[]): Promise<number> {
  await installGraftCliHost(host);
  const commands = graftCommands(host);
  if (VERSION.has(argv[0] ?? "")) return printVersion();
  if (HELP.has(argv[0] ?? "")) return printHelp(commands, argv.slice(1));
  const args = parseArgs(argv);
  const rawMaxOutput = args.flags["max-output"];
  if (rawMaxOutput !== undefined) {
    if (typeof rawMaxOutput !== "string")
      throw new Error("--max-output requires a positive integer character count");
    setMaxOutput(parseMaxOutput(rawMaxOutput));
  }
  applyAdBlockArgs(host, args);
  const [name, ...rest] = args.positional;
  if (!name) {
    out(formatUsage(commands, "graft", false));
    return 0;
  }
  const command = commands.find((item) => item.name === name);
  if (!command) {
    // Hidden commands still exist, so suggest them too: a typo of `chats` should find it.
    process.stderr.write(
      `${unknownCommandLine(
        name,
        commands.map((item) => item.name),
      )}\n`,
    );
    return 2;
  }
  if (has(args, "help")) {
    out(commandHelp(command, "graft"));
    return 0;
  }
  await applyCommandTarget(name, args);
  const remote = host.remoteLabel;
  if (remote && !OWNS_TARGET_FLAGS.has(name)) assertRemoteCommandAllowed(name, remote);
  return command.run({ ...args, positional: rest });
}

function printHelp(commands: Command[], rest: string[]): number {
  if (rest.includes("--all")) {
    out(formatUsage(commands, "graft", true));
    return 0;
  }
  const name = rest[0];
  const command = name ? commands.find((item) => item.name === name) : undefined;
  if (name && !command) {
    // Hidden commands still exist, so suggest them too: a typo of `chats` should find it.
    process.stderr.write(
      `${unknownCommandLine(
        name,
        commands.map((item) => item.name),
      )}\n`,
    );
    return 2;
  }
  out(command ? commandHelp(command, "graft") : formatUsage(commands, "graft", false));
  return 0;
}

async function close(): Promise<void> {
  host.close();
  await Promise.all([closeSharedBridge(), closeCrawlBridge()]);
}

main(process.argv.slice(2)).then(
  async (code) => {
    await close();
    await exitAfterFlush(code);
  },
  async (error: unknown) => {
    // Errors come from browserkit's commands too; in Graft they must not name another product.
    const renamed =
      error instanceof Error ? new Error(error.message.replace(/\bbrowserkit\b/g, "graft")) : error;
    if (process.argv.includes("--json")) {
      // Machine output: the error object is the command's result on stdout.
      out(
        JSON.stringify({
          ok: false,
          error: {
            message: renamed instanceof Error ? renamed.message : String(renamed),
            kind: errorKind(error),
          },
        }),
      );
    } else {
      printError(renamed);
    }
    await close();
    await exitAfterFlush(exitCodeFor(error, errorKind(error)));
  },
);
