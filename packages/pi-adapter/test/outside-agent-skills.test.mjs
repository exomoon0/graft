import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SettingsManager } from "@earendil-works/pi-coding-agent";
import { createPiResourceLoader, withoutOutsideAgentSkills } from "../dist/sdk-resources.js";

async function skill(root, name) {
  await mkdir(join(root, name), { recursive: true });
  await writeFile(
    join(root, name, "SKILL.md"),
    `---\nname: ${name}\ndescription: The ${name} skill.\n---\n\n# ${name}\n`,
  );
}

test("Graft inherits the user's Pi skills, prompts, extensions and AGENTS.md, minus the outside graft skill", async () => {
  assert.deepEqual(
    withoutOutsideAgentSkills([{ name: "graft" }, { name: "pdf" }]).map((item) => item.name),
    ["pdf"],
  );
  const root = await mkdtemp(join(tmpdir(), "graft-outside-skills-"));
  const agent = join(root, "agent"),
    cwd = join(root, "work");
  try {
    await skill(join(agent, "skills"), "graft");
    await skill(join(agent, "skills"), "notes");
    await mkdir(cwd, { recursive: true });
    await mkdir(join(agent, "extensions"), { recursive: true });
    await writeFile(
      join(agent, "extensions", "personal.ts"),
      'export default (pi) => pi.on("session_start", () => {});\n',
    );
    await mkdir(join(agent, "prompts"), { recursive: true });
    await writeFile(join(agent, "prompts", "greet.md"), "Say hello.\n");
    await writeFile(join(agent, "AGENTS.md"), "Be kind.\n");
    // Like a normal Pi session: the user's own skills, prompts, extensions and context
    // files load. Only the shell-`graft` skill (written for outside agents) is filtered.
    const loader = createPiResourceLoader({
      workingDirectory: cwd,
      agentDirectory: agent,
      settingsManager: SettingsManager.create(cwd, agent),
      browserGuidance: true,
    });
    await loader.reload();
    const skillNames = loader.getSkills().skills.map((item) => item.name);
    assert.ok(skillNames.includes("notes"), skillNames.join(", "));
    assert.ok(!skillNames.includes("graft"), skillNames.join(", "));
    const promptNames = loader.getPrompts().prompts.map((item) => item.name);
    assert.ok(promptNames.includes("greet"), promptNames.join(", "));
    const contextFiles = loader.getAgentsFiles().agentsFiles;
    assert.ok(
      contextFiles.some((file) => file.content.includes("Be kind.")),
      JSON.stringify(contextFiles),
    );
    const result = loader.getExtensions();
    const paths = result.extensions.map((item) => item.path);
    assert.ok(
      paths.some((path) => path.includes("personal.ts")),
      paths.join(", "),
    );
    assert.ok(
      !result.errors.some((item) => item.path.includes("personal.ts")),
      JSON.stringify(result.errors),
    );
    // Pi's built-in extensions and Graft's browser primitives still load alongside.
    assert.ok(paths.filter((path) => /^<inline:\d+>$/.test(path)).length >= 3, paths.join(", "));
    for (const expected of [
      "<inline:browser-abilities>",
      "<inline:browser-profile-guard>",
      "<inline:untrusted-output-frame>",
    ]) {
      assert.ok(paths.includes(expected), paths.join(", "));
    }
    const appended = loader.getAppendSystemPrompt().join("\n");
    assert.match(appended, /codemode cannot reach the browser/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
