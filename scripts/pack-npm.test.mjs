// The staged @exomoon0/graft manifest must be installable outside the workspace: publishable
// name and bin, real (never workspace:) dependencies, and the repo-mirrored layout the
// bundled CLI and daemon resolve their files against.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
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
  assert.equal(manifest.name, "@exomoon0/graft");
  assert.equal(workspace("apps/cli/package.json").name, manifest.name);
  assert.equal(manifest.repository.url, "git+https://github.com/exomoon0/graft.git");
  assert.equal(manifest.private, undefined);
  assert.equal(manifest.publishConfig.access, "public");
  assert.equal(manifest.main, "./apps/cli/dist/sdk.js");
  assert.equal(manifest.types, "./apps/cli/dist/sdk.d.ts");
  assert.deepEqual(manifest.exports, {
    ".": {
      types: "./apps/cli/dist/sdk.d.ts",
      import: "./apps/cli/dist/sdk.js",
    },
  });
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
  assert.ok(plan.some((line) => line.includes("apps/cli/dist/sdk.js -> apps/cli/dist/sdk.js")));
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
    "apps/cli/dist/sdk.js",
    "apps/cli/dist/sdk.d.ts",
    "skills/patches-design/SKILL.md",
    "examples/patches/watcher-dashboard/index.html",
  ])
    assert.ok(REQUIRED_ARTIFACTS.includes(required), `${required} is a required artifact`);
});

function linkRuntimeDependencies(root, projectDir) {
  const sources = new Map([
    ["ws", join(root, "node_modules", "ws")],
    ["pdf-lib", join(root, "apps", "cli", "node_modules", "pdf-lib")],
    ["better-sqlite3", join(root, "apps", "daemon", "node_modules", "better-sqlite3")],
    [
      "@modelcontextprotocol/client",
      join(root, "apps", "daemon", "node_modules", "@modelcontextprotocol", "client"),
    ],
  ]);
  for (const [name, source] of sources) {
    if (!existsSync(source)) continue;
    const target = join(projectDir, "node_modules", ...name.split("/"));
    mkdirSync(dirname(target), { recursive: true });
    symlinkSync(source, target, "dir");
  }
}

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
  assert.deepEqual(tarballs, ["exomoon0-graft-0.1.0.tgz"], packed.stdout);
  const listed = spawnSync("tar", ["-tzf", join(packDir, tarballs[0])], { encoding: "utf8" });
  assert.equal(listed.status, 0, listed.stderr);
  const entries = new Set(listed.stdout.split("\n").filter(Boolean));
  for (const expected of [
    "package/apps/cli/dist/sdk.js",
    "package/apps/cli/dist/sdk.d.ts",
    "package/skills/graft/SKILL.md",
    "package/skills/patches-design/SKILL.md",
    "package/examples/patches/watcher-dashboard/index.html",
    "package/examples/patches/watcher-dashboard/app.js",
    "package/examples/patches/watcher-dashboard/style.css",
    "package/examples/patches/watcher-dashboard/README.md",
  ])
    assert.ok(entries.has(expected), `${expected} is inside the packed tarball`);

  // Install the packed tarball into a clean ESM project and import the package root by name,
  // then typecheck against the shipped .d.ts declarations.
  const projectDir = await mkdtemp(join(tmpdir(), "graft-pack-import-"));
  t.after(() => rm(projectDir, { recursive: true, force: true }));
  await unpackProject(root, projectDir, join(packDir, tarballs[0]));
  await verifyPackedImport(projectDir);
  verifyPackedTypes(root, projectDir);
});

async function unpackProject(root, projectDir, tarball) {
  const packageDir = join(projectDir, "node_modules", "@exomoon0", "graft");
  mkdirSync(packageDir, { recursive: true });
  const extracted = spawnSync("tar", ["-xzf", tarball, "--strip-components=1", "-C", packageDir], {
    encoding: "utf8",
  });
  assert.equal(extracted.status, 0, extracted.stderr);
  const packedHelp = readFileSync(join(packageDir, "apps/cli/dist/help.json"), "utf8");
  assert.doesNotMatch(
    packedHelp,
    /\/(?:home|Users)\/[^/\s"'`<>]+(?:\/|$)/,
    "packed help.json leaks an absolute home path",
  );
  const installed = JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8"));
  assert.deepEqual(installed.exports, {
    ".": {
      types: "./apps/cli/dist/sdk.d.ts",
      import: "./apps/cli/dist/sdk.js",
    },
  });
  await writeFile(
    join(projectDir, "package.json"),
    JSON.stringify({ name: "graft-sdk-probe", private: true, type: "module" }),
  );
  linkRuntimeDependencies(root, projectDir);
}

async function verifyPackedImport(projectDir) {
  await writeFile(
    join(projectDir, "probe.mjs"),
    `import assert from "node:assert/strict";
import { connect, GraftClient } from "@exomoon0/graft";
assert.equal(typeof connect, "function");
assert.equal(typeof GraftClient, "function");
for (const method of ["status", "browsers", "sites", "eval", "call", "close"])
  assert.equal(typeof GraftClient.prototype[method], "function", method);
process.stdout.write("sdk-import-ok\\n");
`,
  );
  const imported = spawnSync(process.execPath, ["probe.mjs"], {
    cwd: projectDir,
    encoding: "utf8",
  });
  assert.equal(imported.status, 0, imported.stderr || imported.stdout);
  assert.match(imported.stdout, /sdk-import-ok/);
}

function verifyPackedTypes(root, projectDir) {
  const probe = `import {
  connect,
  GraftClient,
  type BrowserSummary,
  type ConnectOptions,
  type GraftStatus,
  type SiteSummary,
} from "@exomoon0/graft";
const options: ConnectOptions = { browser: "eval", daemonUrl: "ws://127.0.0.1:1/core/v1", token: "t" };
const client: Promise<GraftClient> = connect(options);
const status: Promise<GraftStatus> = client.then((graft) => graft.status());
const browsers: Promise<BrowserSummary[]> = client.then((graft) => graft.browsers());
const sites: Promise<SiteSummary[]> = client.then((graft) => graft.sites({ all: true }));
const value: Promise<number> = client.then((graft) => graft.eval<number>("return 1", { timeoutMs: 1000 }));
const called: Promise<unknown> = client.then((graft) => graft.call("shop.example", "search", { q: "x" }));
void status;
void browsers;
void sites;
void value;
void called;
`;
  writeFileSync(join(projectDir, "probe.ts"), probe);
  const tsc = join(root, "node_modules", "typescript", "bin", "tsc");
  assert.ok(existsSync(tsc), "typescript is installed for the declaration typecheck");
  const typed = spawnSync(
    process.execPath,
    [
      tsc,
      "--noEmit",
      "--strict",
      "--skipLibCheck",
      "--target",
      "ES2022",
      "--module",
      "NodeNext",
      "--moduleResolution",
      "NodeNext",
      "probe.ts",
    ],
    { cwd: projectDir, encoding: "utf8" },
  );
  assert.equal(typed.status, 0, typed.stderr || typed.stdout);
}
