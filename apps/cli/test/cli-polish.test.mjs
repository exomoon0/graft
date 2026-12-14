import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readlink, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { suggestCommand, unknownCommandLine } from "../dist/suggest.js";
import { installSkill, skillName } from "../dist/skill-cmd.js";

const CLI = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const names = ["tabs", "status", "install", "skill", "doctor"];

test("a typo gets the nearest command, nonsense gets none", () => {
  assert.equal(suggestCommand("tabz", names), "tabs");
  assert.equal(suggestCommand("docter", names), "doctor");
  assert.equal(suggestCommand("insta", names), "install");
  assert.equal(suggestCommand("zzzzzz", names), undefined);
  assert.match(unknownCommandLine("statsu", names), /Did you mean 'graft status'\?/);
});

test("an unknown command is a usage error: exit 2, message on stderr, stdout empty", () => {
  const result = spawnSync(process.execPath, [CLI, "docter"], { encoding: "utf8" });
  assert.equal(result.status, 2);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /Did you mean 'graft doctor'\?/);
  const help = spawnSync(process.execPath, [CLI, "help", "docter"], { encoding: "utf8" });
  assert.equal(help.status, 2);
});

test("the launch commands are in --help, and retired chat commands are unknown", () => {
  const usage = spawnSync(process.execPath, [CLI, "--help"], { encoding: "utf8" });
  assert.equal(usage.status, 0);
  assert.doesNotMatch(usage.stdout, /^\s+otp\s/m);
  assert.doesNotMatch(usage.stdout, /^\s+tool\s/m);
  assert.doesNotMatch(usage.stdout, /^\s+remix\s/m);
  for (const name of ["otp", "tool"]) {
    const sub = spawnSync(process.execPath, [CLI, name, "--help"], { encoding: "utf8" });
    assert.equal(sub.status, 0, `${name} help still works when hidden`);
    assert.match(sub.stdout, new RegExp(`Usage: graft ${name}`));
  }
  assert.doesNotMatch(usage.stdout, /\bbrowserkit\b/);
  for (const retired of ["run", "login", "chats"]) {
    const gone = spawnSync(process.execPath, [CLI, retired, "--help"], { encoding: "utf8" });
    assert.equal(gone.status, 2, `${retired} is retired`);
  }
  const skill = spawnSync(process.execPath, [CLI, "skill", "--help"], { encoding: "utf8" });
  assert.match(skill.stdout, /graft skill install \[<folder>\]/);
});

test("graft skill install links a skill folder for every agent", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "graft-skill-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const folder = join(root, "src", "my-folder");
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, "SKILL.md"), "---\nname: lamp-watch\ndescription: x\n---\nBody\n");
  assert.equal(skillName(folder), "lamp-watch");
  const home = join(root, "home");
  const result = await installSkill(folder, { home });
  assert.equal(result.name, "lamp-watch");
  assert.equal(await readlink(join(home, ".agents", "skills", "lamp-watch")), folder);
  assert.equal(
    await readlink(join(home, ".claude", "skills", "lamp-watch")),
    join(home, ".agents", "skills", "lamp-watch"),
  );
  // Again: replaced, not an error.
  assert.equal((await installSkill(folder, { home })).linked.length, 2);
  await assert.rejects(installSkill(join(root, "src"), { home }), /no SKILL.md/);
});
