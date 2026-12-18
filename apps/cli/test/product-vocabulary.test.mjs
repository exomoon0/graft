// Public vocabulary and legacy quarantine: visible help uses Browser, Profile, Session,
// Execution, Operation, Ability, Patch, Watcher, Request, Receipt — never stale embedded-agent
// wording (chats, agent turns, graft run) — and model-dependent legacy commands fail clearly
// with zero model keys.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { commandHelp } from "browserkit/dist/usage.js";
import { graftCommands } from "../dist/commands.js";
import { DaemonHost } from "../dist/host.js";

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const root = fileURLToPath(new URL("../../..", import.meta.url));

test("visible help has no stale embedded-agent jargon and stays a slim grouped surface", () => {
  const host = new DaemonHost();
  try {
    const commands = graftCommands(host);
    const visible = commands.filter((command) => !command.hidden);
    assert.ok(visible.length <= 22, `expected ~18 visible commands, got ${visible.length}`);
    const stale = /\bchats?\b|agent turns?|graft run\b/i;
    for (const command of visible) {
      const help = commandHelp(command, "graft");
      assert.doesNotMatch(help, stale, `graft ${command.name} --help has stale wording`);
      assert.doesNotMatch(
        command.summary,
        stale,
        `graft ${command.name} summary has stale wording`,
      );
    }
  } finally {
    host.close();
  }
});

test("README locks the public vocabulary", async () => {
  const readme = await readFile(join(root, "README.md"), "utf8");
  for (const term of [
    "Browser",
    "Profile",
    "Session",
    "Execution",
    "Operation",
    "Ability",
    "Patch",
    "Watcher",
    "Request",
    "Receipt",
  ])
    assert.match(readme, new RegExp(`\\*\\*${term}\\*\\*`), `README names ${term}`);
});

test("model-dependent legacy hidden commands are quarantined with zero model keys", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "graft-legacy-model-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const env = {
    ...process.env,
    GRAFT_DATA_DIR: join(home, "data"),
    SITE_TO_API_HOME: join(home, "sites"),
  };
  for (const key of ["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "GEMINI_API_KEY", "GRAFT_MODEL"])
    delete env[key];
  const cases = [
    ["find", "lamps", "--columns", "name=what"],
    ["describe", "example.com", "open the first item"],
    ["edit", "example.com", "rename search to find"],
    ["name", "example.com"],
  ];
  for (const args of cases) {
    const result = await run([cli, ...args], env);
    assert.notEqual(result.code, 0, `${args[0]} refuses without a model`);
    assert.match(
      `${result.stderr}${result.stdout}`,
      /NEEDS_MODEL|needs a model provider/,
      `${args[0]} says why`,
    );
  }
  const help = await run([cli, "help", "find"], env);
  assert.equal(help.code, 0);
  assert.match(help.stdout, /legacy command \(quarantined\)/i);
});

function run(args, env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, { env });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}
