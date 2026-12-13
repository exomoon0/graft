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
      'export default (pi) => pi.registerTool({ name: "personal_tool" });\n',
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
    const paths = loader.getExtensions().extensions.map((item) => item.path);
    assert.ok(paths.some((path) => path.includes("personal.ts")), paths.join(", "));
    // Pi's built-in extensions still load alongside the user's own.
    assert.ok(
      paths.some((path) => path.startsWith("builtin:")),
      paths.join(", "),
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
