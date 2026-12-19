// Documented commands must match the CLI: every `graft <command>` shown in the README, docs/
// and generated-client templates must be a real command, and flags shown for auth-proxy (the
// account-bearing surface whose --browser is required) must be real flags with --browser and
// --allow present on every start invocation. Command existence is checked against the built
// dist/help.json when present (pnpm run check builds first); the auth-proxy assertions always
// run against the sources. Pure node, no browser.
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = join(fileURLToPath(new URL(".", import.meta.url)), "..");
const read = (relative) => readFileSync(join(root, relative), "utf8");

const DOC_SOURCES = [
  "README.md",
  "FEATURES.md",
  ...readdirSync(join(root, "docs"))
    .filter((name) => name.endsWith(".md"))
    .map((name) => join("docs", name)),
  "browser/packages/site-mapper/src/emit/client-python.ts",
  "apps/cli/src/auth-proxy-cmd.ts",
];

function helpCommands() {
  const path = join(root, "apps/cli/dist/help.json");
  if (!existsSync(path)) return undefined;
  return JSON.parse(readFileSync(path, "utf8")).commands;
}

/** `graft <cmd> <rest>` occurrences: fenced/line-start commands and inline-code spans. */
function documentedInvocations(text) {
  const invocations = [];
  const pattern =
    /(?:^|\n)[ \t]{0,3}graft\s+([a-z][a-z0-9-]*)([^\n`]*)|`graft\s+([a-z][a-z0-9-]*)([^`]*)`/g;
  for (const match of text.matchAll(pattern)) {
    const command = match[1] ?? match[3];
    const rest = (match[2] ?? match[4] ?? "").split(/\s+#\s/)[0] ?? "";
    invocations.push({ command, rest });
  }
  return invocations;
}

function flagsIn(rest) {
  return [...rest.matchAll(/--([a-z][a-z0-9-]*)/g)].map((match) => match[1]);
}

const GLOBAL_FLAGS = new Set(["json", "help", "version", "browser"]);

test("every documented graft command is a real command", (t) => {
  const commands = helpCommands();
  if (!commands) {
    t.skip("apps/cli/dist/help.json missing; run pnpm build first");
    return;
  }
  const missing = [];
  for (const source of DOC_SOURCES) {
    for (const { command } of documentedInvocations(read(source)))
      if (!commands[command]) missing.push(`${source}: graft ${command}`);
  }
  assert.deepEqual(missing, [], "documented commands that do not exist in the CLI");
});

test("documented auth-proxy start commands carry --allow and the required --browser", () => {
  const commands = helpCommands();
  const authProxyHelp = commands?.["auth-proxy"] ?? read("apps/cli/src/auth-proxy-cmd.ts");
  const realFlags = new Set(flagsIn(authProxyHelp));
  for (const required of ["allow", "browser"])
    assert.ok(realFlags.has(required), `auth-proxy help documents --${required}`);

  const broken = [];
  for (const source of DOC_SOURCES) {
    for (const { command, rest } of documentedInvocations(read(source))) {
      if (command !== "auth-proxy") continue;
      // A start invocation names its allowlist; prose mentions of the command are not starts.
      if (!rest.includes("--allow")) continue;
      const flags = flagsIn(rest);
      if (!flags.includes("browser")) broken.push(`${source}: graft auth-proxy ${rest.trim()}`);
      for (const flag of flags)
        assert.ok(
          realFlags.has(flag) || GLOBAL_FLAGS.has(flag),
          `${source}: graft auth-proxy --${flag} is not a real auth-proxy flag`,
        );
    }
  }
  assert.deepEqual(broken, [], "auth-proxy invocations missing the required --browser");
});

test("documented flags exist on their command's help (or are global)", (t) => {
  const commands = helpCommands();
  if (!commands) {
    t.skip("apps/cli/dist/help.json missing; run pnpm build first");
    return;
  }
  const unknown = [];
  for (const source of DOC_SOURCES) {
    for (const { command, rest } of documentedInvocations(read(source))) {
      const help = commands[command];
      if (!help) continue; // reported by the command-existence test
      const known = new Set(flagsIn(help));
      for (const flag of flagsIn(rest))
        if (!known.has(flag) && !GLOBAL_FLAGS.has(flag))
          unknown.push(`${source}: graft ${command} --${flag}`);
    }
  }
  assert.deepEqual(unknown, [], "documented flags that the command's help does not document");
});
