// Sets Graft up from a fresh clone in one command (install.ps1 and install.sh run it): builds Graft,
// installs the native host and the background service for this OS, puts the `graft` command and
// skill in place, offers to add Graft's MCP server to the coding agents on this machine (only on a
// yes, never silently), then installs the extension and waits for it.
//
//   node scripts/setup.mjs                  everything; asks before touching coding agents' configs
//   node scripts/setup.mjs --connect-agents add Graft's MCP server to coding agents without asking
//   node scripts/setup.mjs --no-agents      leave coding agents' configs alone, without asking
//   node scripts/setup.mjs --no-wait    do not wait for the extension
//   node scripts/setup.mjs --again      repeat only the pieces that are missing or broken
//   node scripts/setup.mjs --extension  guided extension step only (used by `graft setup`)
//   node scripts/setup.mjs --yes        non-interactive: short wait, no first-run tab (CI)
//
// From an installed prebuilt package (@exomoon0/graft from npm) there is no pnpm-workspace.yaml at
// this root: the build step is already done inside the package, so setup skips straight to
// the native host, the service, the command and the extension. From a clone it builds first.
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  copyToStableFolder,
  nativeDist,
  stableFolder,
} from "../apps/native-host/scripts/extension-folder.mjs";
import { meetsMinimumNodeVersion, nodeTooOldMessage } from "./node-version.mjs";
import { pnpmMissingMessage, resolvePnpm, runCommand } from "./setup-process.mjs";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const args = new Set(process.argv.slice(2));
const again = args.has("--again");
const extensionOnly = args.has("--extension");
const yes = args.has("--yes");
const extension = stableFolder();
const cli = join(root, "apps", "cli", "dist", "cli.js");
const say = (line) => process.stdout.write(line + "\n");
const windows = process.platform === "win32";
const mac = process.platform === "darwin";
const linux = process.platform === "linux";
const pasteKey = mac ? "Cmd+V" : "Ctrl+V";
// The prebuilt npm package ships built files and no pnpm-workspace.yaml; a clone has both.
// That one file is the discriminator, so the same setup works from either install.
const prebuilt = !existsSync(join(root, "pnpm-workspace.yaml"));

if (!meetsMinimumNodeVersion(process.version)) {
  say(nodeTooOldMessage(process.version));
  process.exit(1);
}

if (!windows && !mac && !linux) {
  say(`Graft does not support ${process.platform} yet.`);
  process.exit(1);
}

const run = (command, commandArgs, options = {}) =>
  runCommand(command, commandArgs, { cwd: root, stdio: "inherit", ...options });

const built = () =>
  existsSync(cli) &&
  existsSync(join(root, "apps", "daemon", "dist", "main.js")) &&
  existsSync(join(nativeDist, "manifest.json"));

if (!extensionOnly) {
  if (prebuilt && !built()) {
    say(
      "This prebuilt Graft package is missing its built files. Reinstall it with " +
        "`npm install -g @exomoon0/graft@latest`, then run `graft setup` again.",
    );
    process.exit(1);
  }
  if (prebuilt) {
    say("1/4 Prebuilt Graft is already in place (no build needed).");
  } else if (!again || !built()) {
    // Resolve pnpm before building anything: a bare PATH (non-login shell) must fail here with a
    // named cause, not as a spawn ENOENT after earlier steps have run.
    const pnpm = resolvePnpm();
    if (!pnpm) {
      say(pnpmMissingMessage());
      process.exit(1);
    }
    say("1/4 Building Graft…");
    run(pnpm.command, [...pnpm.args, "install", "--ignore-scripts"]);
    run(pnpm.command, [...pnpm.args, "build"]);
  } else say("1/4 Build is already in place.");

  say("2/4 Installing the native host and the background service…");
  if (windows) installWindowsHost();
  else run(process.execPath, [join("apps", "native-host", "scripts", "install.mjs")]);

  say("3/4 Installing the graft command and skill…");
  if (!again || !commandInstalled()) run(process.execPath, [cli, "install"]);
  if (!again) await connectAgents();
  else say("Coding agents are already configured.");
}

say(extensionOnly ? "Loading the Graft extension" : "4/4 The extension");
if (!existsSync(cli)) {
  say(
    "Graft is not built in this folder. Run `node scripts/setup.mjs` from a clone, or reinstall " +
      "the prebuilt package (`npm install -g @exomoon0/graft@latest`), then run `graft setup`.",
  );
  process.exit(1);
}
// The new build always replaces the files Chrome loads, before anything else: an update with
// Chrome open used to stop here when the old extension answered, so Chrome kept the old files and
// reloaded them every time the build mismatch asked it to.
copyToStableFolder(nativeDist, extension);
if (!existsSync(join(extension, "manifest.json"))) throw new Error("The extension did not build.");
if ((await extensionConnected()) && !args.has("--no-wait")) {
  say(connectedMessage());
  say(
    "The extension files were updated. If Chrome is still running the old build, click Reload on the Graft card in chrome://extensions.",
  );
  process.exit(0);
}
await presentExtension(extension);
say(loadInstructions());
if (args.has("--no-wait")) process.exit(0);
say("Waiting for Graft to connect (Ctrl+C to stop)…");
const waitMs = yes ? 90_000 : 10 * 60_000;
for (let waited = 0; waited < waitMs; waited += 3000) {
  await new Promise((resolve) => setTimeout(resolve, 3000));
  if (await extensionConnected()) {
    say("Connected. You're done.");
    process.exit(0);
  }
}
say(
  `Chrome did not connect within ${Math.round(waitMs / 60_000)} minutes. Load ${extension} in chrome://extensions, then run \`graft setup --again\`. Graft needs no Chrome flags: a normal Chrome launch works.`,
);
process.exit(1);

function installWindowsHost() {
  // A package staged on another OS cannot carry the compiled host, so a prebuilt install
  // compiles just that one executable here (csc.exe ships with the .NET Framework on Windows);
  // a clone already built it in step 1.
  const hostExe = join(root, "apps", "native-host", "dist", "graft-native-host.exe");
  if (!existsSync(hostExe)) {
    say("   Building the Windows native host…");
    run(process.execPath, [join("apps", "native-host", "build.mjs")]);
  }
  const installed = (() => {
    try {
      execFileSync(
        "reg.exe",
        ["query", "HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\com.graft.native_host"],
        { stdio: "ignore" },
      );
      return true;
    } catch {
      return false;
    }
  })();
  run("powershell.exe", [
    "-NoProfile",
    "-ExecutionPolicy",
    "Bypass",
    "-File",
    join("scripts", "setup-core.ps1"),
    ...(installed ? ["-Update"] : []),
  ]);
}

/**
 * Other agents' configs are theirs: Graft's MCP server goes in only on an explicit yes, either
 * --connect-agents or an answer at the prompt. No terminal and no flag means they are left alone.
 */
async function connectAgents() {
  if (args.has("--no-agents")) return;
  const bridge = join(root, "browser", "apps", "bridge", "dist");
  const table = await import(pathToFileURL(join(bridge, "agent-table.js")).href);
  const found = table.agentTargets().map((target) => target.id);
  if (!found.length) return;
  if (!(await agentsConsent(found))) {
    say(
      `   Left coding agents alone (${found.join(", ")}). To add Graft's MCP server later: graft setup --connect-agents`,
    );
    return;
  }
  const { connectAgents: connect } = await import(
    pathToFileURL(join(bridge, "connect-agents.js")).href
  );
  const results = await connect({ name: "graft", command: process.execPath, args: [cli, "mcp"] });
  for (const result of results)
    say(`   ${result.done ? "Connected" : "Could not connect"} ${result.agent} (${result.detail})`);
}

async function agentsConsent(found) {
  if (args.has("--connect-agents")) return true;
  if (yes || !process.stdin.isTTY || process.env.CI) return false;
  const { createInterface } = await import("node:readline/promises");
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await rl.question(
      `   Add Graft's MCP server to these coding agents' configs (${found.join(", ")})? [y/N] `,
    );
    return answer.trim().toLowerCase().startsWith("y");
  } finally {
    rl.close();
  }
}

/** Exactly three short steps, then the installer confirms the connection itself. */
function loadInstructions() {
  return [
    "Last step, in the chrome://extensions tab that just opened:",
    "  1. Turn on Developer mode (top right).",
    "  2. Click Load unpacked.",
    `  3. Paste the folder (${pasteKey}) and choose it.`,
    "The folder is on your clipboard: " + extension,
    'No Chrome flags required. If Chrome’s "Graft started debugging this browser" banner gets in the way, you can optionally relaunch Chrome or pin a shortcut with --silent-debugger-extension-api.',
  ].join("\n");
}

/** `graft install` picks npm's folder only when it is already on PATH, else ~/.local/bin. */
function commandInstalled() {
  const home = process.env.HOME ?? process.env.USERPROFILE ?? "";
  const candidates = windows
    ? [join(process.env.APPDATA ?? "", "npm", "graft.cmd"), join(home, ".local", "bin", "graft")]
    : [join(home, ".local", "bin", "graft")];
  return candidates.some(existsSync);
}

function connectedMessage() {
  return "Graft is connected. The toolbar button shows its status and the approvals inbox link.";
}

/** The extension answers through the daemon only once it is loaded and connected. */
async function extensionConnected() {
  let output;
  try {
    output = execFileSync(process.execPath, [cli, "doctor", "--json"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 20_000,
    });
  } catch (error) {
    // Doctor exits 1 when any check fails (there is no model in CI). Its JSON is still there.
    output = error?.stdout;
    if (!output) return false;
  }
  try {
    const text = String(output);
    const report = JSON.parse(text.slice(text.indexOf("{")));
    return Boolean(
      (report.checks ?? []).find((check) => check.name === "extension" && check.status === "ok"),
    );
  } catch {
    return false;
  }
}

async function presentExtension(folder) {
  const bridge = join(root, "browser", "apps", "bridge", "dist");
  const { presentExtension: present } = await import(
    pathToFileURL(join(bridge, "setup-extension.js")).href
  );
  present(folder);
}
