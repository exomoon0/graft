// The staged @exomoon/graft manifest must be installable outside the workspace: publishable
// name and bin, real (never workspace:) dependencies, and the repo-mirrored layout the
// bundled CLI and daemon resolve their files against.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  bundlePlan,
  externalDependencies,
  missingArtifacts,
  packageManifest,
  REQUIRED_ARTIFACTS,
  stagePackage,
} from "./pack-npm.mjs";

const workspace = (relative) =>
  JSON.parse(readFileSync(new URL(`../${relative}`, import.meta.url), "utf8"));

test("the staged manifest is a publishable npm package, not a workspace member", () => {
  const manifest = packageManifest("0.1.0", { ws: "8.22.0" });
  assert.equal(manifest.name, "@exomoon/graft");
  assert.equal(manifest.private, undefined);
  assert.equal(manifest.publishConfig.access, "public");
  assert.deepEqual(manifest.bin, { graft: "./apps/cli/dist/cli.js" });
  assert.equal(manifest.engines.node, ">=22.19.0");
  for (const folder of ["apps", "browser", "scripts", "skills"]) {
    assert.ok(manifest.files.includes(folder), `${folder} ships in the tarball`);
  }
  assert.ok(
    manifest.files.includes("examples/patches/watcher-dashboard"),
    "the patches example directory is whitelisted in the published manifest",
  );
});

test("external dependencies are pinned from the workspace manifests, never workspace:*", () => {
  const cli = workspace("apps/cli/package.json");
  const daemon = workspace("apps/daemon/package.json");
  const dependencies = externalDependencies(cli, daemon);
  assert.deepEqual(Object.keys(dependencies).sort(), [
    "@modelcontextprotocol/client",
    "better-sqlite3",
    "pdf-lib",
    "ws",
  ]);
  for (const version of Object.values(dependencies)) {
    assert.doesNotMatch(version, /workspace:/);
  }
  assert.throws(
    () => externalDependencies({ dependencies: { ws: "workspace:*" } }, daemon),
    /no publishable version/,
  );
});

test("the bundle plan keeps workers beside both entry bundles", () => {
  const plan = bundlePlan().map(([entry, staged]) => `${entry} -> ${staged}`);
  assert.ok(plan.some((line) => line.includes("apps/cli/dist/cli.js -> apps/cli/dist/cli.js")));
  assert.ok(
    plan.some((line) => line.includes("apps/daemon/dist/main.js -> apps/daemon/dist/main.js")),
  );
  for (const worker of ["code-realm-worker.js", "script-sandbox-worker.js"]) {
    assert.ok(
      plan.some((line) => line.endsWith(`apps/cli/dist/${worker}`)),
      worker,
    );
    assert.ok(
      plan.some((line) => line.endsWith(`apps/daemon/dist/${worker}`)),
      worker,
    );
  }
  for (const bridge of ["setup-extension.js", "agent-table.js", "connect-agents.js"]) {
    assert.ok(
      plan.some((line) => line.includes(`browser/apps/bridge/dist/${bridge}`)),
      bridge,
    );
  }
});

test("staging refuses to run until the build artifacts it bundles exist", () => {
  assert.deepEqual(
    missingArtifacts("/repo", () => false),
    REQUIRED_ARTIFACTS,
  );
  assert.deepEqual(
    missingArtifacts("/repo", () => true),
    [],
  );
  const onlySome = missingArtifacts("/repo", (path) => !path.endsWith(join("dist", "cli.js")));
  assert.deepEqual(onlySome, ["apps/cli/dist/cli.js"]);
  for (const required of [
    "skills/patches-design/SKILL.md",
    "examples/patches/watcher-dashboard/index.html",
  ])
    assert.ok(REQUIRED_ARTIFACTS.includes(required), `${required} is a required artifact`);
});

test("the packed tarball carries the patches-design skill and the watcher-dashboard example", async (t) => {
  const root = join(dirname(fileURLToPath(import.meta.url)), "..");
  if (missingArtifacts(root).length) {
    t.skip("build artifacts missing; run pnpm build first");
    return;
  }
  const packProbe = spawnSync("npm", ["--version"], { encoding: "utf8" });
  if (packProbe.error) {
    t.skip("npm is not available to pack the staged package");
    return;
  }
  const stageDir = await mkdtemp(join(tmpdir(), "graft-pack-stage-"));
  const packDir = await mkdtemp(join(tmpdir(), "graft-pack-out-"));
  t.after(async () => {
    await rm(stageDir, { recursive: true, force: true });
    await rm(packDir, { recursive: true, force: true });
  });
  const staged = join(stageDir, "pkg");
  await stagePackage(root, staged, "0.1.0");
  const packed = spawnSync("npm", ["pack", staged, "--pack-destination", packDir], {
    encoding: "utf8",
  });
  assert.equal(packed.status, 0, packed.stderr);
  const tarballs = (await readdir(packDir)).filter((name) => name.endsWith(".tgz"));
  assert.equal(tarballs.length, 1, packed.stdout);
  const listed = spawnSync("tar", ["-tzf", join(packDir, tarballs[0])], { encoding: "utf8" });
  assert.equal(listed.status, 0, listed.stderr);
  const entries = new Set(listed.stdout.split("\n").filter(Boolean));
  for (const expected of [
    "package/skills/graft/SKILL.md",
    "package/skills/patches-design/SKILL.md",
    "package/examples/patches/watcher-dashboard/index.html",
    "package/examples/patches/watcher-dashboard/app.js",
    "package/examples/patches/watcher-dashboard/style.css",
    "package/examples/patches/watcher-dashboard/README.md",
  ])
    assert.ok(entries.has(expected), `${expected} is inside the packed tarball`);
});
