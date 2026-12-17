// Generated help is shipped to every user (and packed into the npm tarball), so it must never
// contain a build machine's home path such as /home/alice/... or /Users/alice/.... Pure node.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { commandHelp, usageText } from "browserkit/dist/usage.js";
import { graftCommands } from "../dist/commands.js";
import { DaemonHost } from "../dist/host.js";

const root = fileURLToPath(new URL("../../..", import.meta.url));
const HELP_FILE = join(root, "apps/cli/dist/help.json");
const HOME_PATH = /\/(?:home|Users)\/[^/\s"'`<>]+(?:\/|$)/;

function assertNoHomePath(text, label) {
  assert.doesNotMatch(text, HOME_PATH, `${label} leaks an absolute home path`);
}

test("generated help.json has no absolute home paths", (t) => {
  if (!existsSync(HELP_FILE)) {
    t.skip("apps/cli/dist/help.json missing; run pnpm build first");
    return;
  }
  const raw = readFileSync(HELP_FILE, "utf8");
  assertNoHomePath(raw, "apps/cli/dist/help.json");
});

test("command help and usage text carry no absolute home paths", () => {
  const host = new DaemonHost();
  try {
    const commands = graftCommands(host);
    assertNoHomePath(usageText(commands, "graft"), "usage text");
    for (const command of commands)
      assertNoHomePath(commandHelp(command, "graft"), `graft ${command.name} --help`);
  } finally {
    host.close();
  }
});
