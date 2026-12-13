import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readlink, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { suggestCommand, unknownCommandLine } from "../dist/suggest.js";
import { installSkill, skillName } from "../dist/skill-cmd.js";
import { chatTitle } from "../dist/run.js";

const CLI = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const names = ["run", "chats", "search", "install", "skill", "doctor"];

test("a typo gets the nearest command, nonsense gets none", () => {
  assert.equal(suggestCommand("chast", names), "chats");
  assert.equal(suggestCommand("docter", names), "doctor");
  assert.equal(suggestCommand("insta", names), "install");
  assert.equal(suggestCommand("zzzzzz", names), undefined);
  assert.match(unknownCommandLine("serch", names), /Did you mean 'graft search'\?/);
});

test("an unknown command is a usage error: exit 2, message on stderr, stdout empty", () => {
  const result = spawnSync(process.execPath, [CLI, "chast"], { encoding: "utf8" });
  assert.equal(result.status, 2);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /Did you mean 'graft chats'\?/);
  const help = spawnSync(process.execPath, [CLI, "help", "chast"], { encoding: "utf8" });
  assert.equal(help.status, 2);
});

test("the launch commands and run's attribution flags are in --help", () => {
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
  const run = spawnSync(process.execPath, [CLI, "run", "--help"], { encoding: "utf8" });
  assert.match(run.stdout, /--agent name\] \[--title text\]/);
  const skill = spawnSync(process.execPath, [CLI, "skill", "--help"], { encoding: "utf8" });
  assert.match(skill.stdout, /graft skill install \[<folder>\]/);
});

test("chat titles carry --title and --agent", () => {
  assert.equal(chatTitle("find lamps", {}, 0), "find lamps");
  assert.equal(chatTitle("find lamps", { title: "Lamps" }, 0), "Lamps");
  assert.equal(chatTitle("find lamps", { title: "Lamps" }, 2), "Lamps (3)");
  assert.equal(chatTitle("find lamps", { agent: "codex" }, 0), "[codex] find lamps");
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
