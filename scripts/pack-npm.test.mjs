// The staged @graft/cli manifest must be installable outside the workspace: publishable
// name and bin, real (never workspace:) dependencies, and the repo-mirrored layout the
// bundled CLI and daemon resolve their files against.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import {
  bundlePlan,
  externalDependencies,
  missingArtifacts,
  packageManifest,
  REQUIRED_ARTIFACTS,
} from "./pack-npm.mjs";

const workspace = (relative) =>
  JSON.parse(readFileSync(new URL(`../${relative}`, import.meta.url), "utf8"));

test("the staged manifest is a publishable npm package, not a workspace member", () => {
  const manifest = packageManifest("0.1.0", { ws: "8.22.0" });
  assert.equal(manifest.name, "@graft/cli");
  assert.equal(manifest.private, undefined);
  assert.equal(manifest.publishConfig.access, "public");
  assert.deepEqual(manifest.bin, { graft: "./apps/cli/dist/cli.js" });
  assert.equal(manifest.engines.node, ">=22.19.0");
  for (const folder of ["apps", "browser", "scripts", "skills"]) {
    assert.ok(manifest.files.includes(folder), `${folder} ships in the tarball`);
  }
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
});
