import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { install } from "../dist/install.js";

async function browserkitSkill(root) {
  const folder = join(root, "browserkit", "skills", "browserkit");
  await mkdir(folder, { recursive: true });
  await writeFile(
    join(folder, "SKILL.md"),
    "---\nname: browserkit\ndescription: browser control\n---\n\n# browserkit\n",
  );
  return folder;
}

async function withHome(root, run) {
  const previous = {
    home: process.env.HOME,
    profile: process.env.USERPROFILE,
    appdata: process.env.APPDATA,
  };
  process.env.HOME = root;
  process.env.USERPROFILE = root;
  process.env.APPDATA = join(root, "appdata");
  try {
    return await run();
  } finally {
    if (previous.home === undefined) delete process.env.HOME;
    else process.env.HOME = previous.home;
    if (previous.profile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = previous.profile;
    if (previous.appdata === undefined) delete process.env.APPDATA;
    else process.env.APPDATA = previous.appdata;
  }
}

test("install removes a linked browserkit skill and leaves a real folder alone", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "graft-install-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const skill = join(root, "skills", "graft");
  await mkdir(skill, { recursive: true });
  await writeFile(join(skill, "SKILL.md"), "---\nname: graft\ndescription: Graft\n---\n");
  const shared = join(root, ".agents", "skills");
  await mkdir(shared, { recursive: true });

  // A link to browserkit's skill is replaced by Graft's (never a real folder).
  const linked = await browserkitSkill(join(root, "one"));
  await symlink(
    linked,
    join(shared, "browserkit"),
    process.platform === "win32" ? "junction" : "dir",
  );
  await withHome(root, () => install(skill));
  await assert.rejects(() => lstat(join(shared, "browserkit")), /ENOENT/);
  assert.equal((await lstat(join(shared, "graft"))).isSymbolicLink(), true);

  // A real browserkit folder is somebody's work: install must not delete it.
  const real = join(root, "two", ".agents", "skills", "browserkit");
  await mkdir(real, { recursive: true });
  await writeFile(join(real, "SKILL.md"), "---\nname: browserkit\ndescription: mine\n---\n");
  await withHome(join(root, "two"), () => install(skill));
  assert.equal(
    (await readFile(join(real, "SKILL.md"), "utf8")).includes("description: mine"),
    true,
  );
  assert.equal((await lstat(real)).isDirectory(), true);
});

test("install also links a sibling patches-design skill when the checkout carries one", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "graft-install-patches-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const skillsRoot = join(root, "skills");
  const skill = join(skillsRoot, "graft");
  const patchesSkill = join(skillsRoot, "patches-design");
  await mkdir(skill, { recursive: true });
  await mkdir(patchesSkill, { recursive: true });
  await writeFile(join(skill, "SKILL.md"), "---\nname: graft\ndescription: Graft\n---\n");
  await writeFile(
    join(patchesSkill, "SKILL.md"),
    "---\nname: patches-design\ndescription: Patches design\n---\n",
  );
  await withHome(root, () => install(skill));
  assert.equal(
    (await lstat(join(root, ".agents", "skills", "patches-design"))).isSymbolicLink(),
    true,
  );
  assert.equal(
    await readFile(join(root, ".agents", "skills", "patches-design", "SKILL.md"), "utf8"),
    "---\nname: patches-design\ndescription: Patches design\n---\n",
  );
  assert.equal(
    (await lstat(join(root, ".claude", "skills", "patches-design"))).isSymbolicLink(),
    true,
  );
  assert.equal((await lstat(join(root, ".agents", "skills", "graft"))).isSymbolicLink(), true);
  // No sibling, no error and no dangling expectation: a graft-only folder installs as before.
  const bare = join(root, "bare", "skills", "graft");
  await mkdir(bare, { recursive: true });
  await writeFile(join(bare, "SKILL.md"), "---\nname: graft\ndescription: Graft\n---\n");
  const bareHome = join(root, "bare-home");
  await mkdir(bareHome, { recursive: true });
  await withHome(bareHome, () => install(bare));
  assert.equal(existsSync(join(bareHome, ".agents", "skills", "patches-design")), false);
});

test(
  "install puts the graft command on the shell PATH once (POSIX)",
  { skip: process.platform === "win32" },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), "graft-install-path-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const skill = join(root, "skills", "graft");
    await mkdir(skill, { recursive: true });
    await writeFile(join(skill, "SKILL.md"), "---\nname: graft\ndescription: Graft\n---\n");
    const profile = join(root, process.platform === "darwin" ? ".zprofile" : ".profile");
    await withHome(root, async () => {
      await install(skill);
      const first = await readFile(profile, "utf8");
      assert.match(first, /export PATH='.*\.local\/bin':\$PATH/);
      // A fresh machine can run the one-line installer twice to update; PATH must not grow.
      await install(skill);
      assert.equal(await readFile(profile, "utf8"), first);
    });
  },
);

test(
  "install leaves the shell profile alone when the folder is already on PATH",
  { skip: process.platform === "win32" },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), "graft-install-onpath-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const skill = join(root, "skills", "graft");
    await mkdir(skill, { recursive: true });
    await writeFile(join(skill, "SKILL.md"), "---\nname: graft\ndescription: Graft\n---\n");
    const profile = join(root, process.platform === "darwin" ? ".zprofile" : ".profile");
    const before = process.env.PATH;
    process.env.PATH = `${join(root, ".local", "bin")}:${before}`;
    t.after(() => {
      process.env.PATH = before;
    });
    await withHome(root, async () => {
      await install(skill);
      assert.equal(existsSync(profile), false);
    });
  },
);
