// Stages the publishable prebuilt `@exomoon0/graft` npm package in dist-npm/ (gitignored).
//
// Run after `pnpm build`:
//
//   pnpm pack:npm
//   npm pack ./dist-npm                                  # → exomoon0-graft-<version>.tgz
//   npm install -g ./exomoon0-graft-<version>.tgz             # install from the tarball
//   npm install -g @exomoon0/graft                            # once published (maintainer step:
//                                                        #   npm publish ./dist-npm)
//
// Why a staging folder instead of publishing apps/cli: that package is private and depends
// on `workspace:*` packages, so it cannot install outside this repo. The staging folder
// mirrors the repo layout the runtime already assumes (apps/cli/dist/cli.js resolves its
// root three levels up; the daemon sits beside apps/chrome-extension/native-dist), with
// the CLI, the daemon, the two worker-thread entries and the three bridge files setup
// imports each bundled to one file by esbuild. The only dependencies kept external are
// the native or spawn-heavy ones a bundle cannot carry (better-sqlite3's compiled addon,
// ws, pdf-lib, the MCP client), pinned from the workspace manifests so versions cannot
// drift. Everything `graft setup` needs is inside: the built extension folder, the native
// host (Node files on macOS/Linux; C# sources plus build.mjs so Windows setup can compile
// the one exe there, or a prebuilt exe when this runs on Windows), the Windows setup
// scripts, the graft and patches-design skills with the watcher-dashboard example, and
// scripts/setup.mjs itself.
import { cp, chmod, mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { nodeVersionLabel } from "./node-version.mjs";

export const EXTERNALS = [
  "better-sqlite3",
  "ws",
  "pdf-lib",
  "@modelcontextprotocol/client",
  "@modelcontextprotocol/client/stdio",
  "bufferutil",
  "utf-8-validate",
];

export const REQUIRED_ARTIFACTS = [
  "apps/cli/dist/cli.js",
  "apps/cli/dist/sdk.js",
  "apps/cli/dist/sdk.d.ts",
  "apps/cli/dist/help.json",
  "apps/cli/package.json",
  "apps/daemon/dist/main.js",
  "apps/daemon/package.json",
  "apps/chrome-extension/manifest.native.json",
  "apps/chrome-extension/native-dist/manifest.json",
  "apps/native-host/node/native-host.mjs",
  "apps/native-host/build.mjs",
  "browser/packages/engine/dist/code-realm-worker.js",
  "browser/packages/site-mapper/dist/script-sandbox-worker.js",
  "browser/apps/bridge/dist/setup-extension.js",
  "browser/apps/bridge/dist/agent-table.js",
  "browser/apps/bridge/dist/connect-agents.js",
  "skills/graft/SKILL.md",
  "skills/patches-design/SKILL.md",
  "examples/patches/watcher-dashboard/index.html",
  "LICENSE",
  "README.md",
  "FEATURES.md",
];

/** [built entry, staged outfile] pairs. Workers sit beside both bundles that spawn them. */
export function bundlePlan() {
  const workers = [
    ["browser/packages/engine/dist/code-realm-worker.js", "code-realm-worker.js"],
    ["browser/packages/site-mapper/dist/script-sandbox-worker.js", "script-sandbox-worker.js"],
  ];
  const beside = (folder) => workers.map(([entry, name]) => [entry, join(folder, name)]);
  return [
    ["apps/cli/dist/cli.js", "apps/cli/dist/cli.js"],
    ["apps/cli/dist/sdk.js", "apps/cli/dist/sdk.js"],
    ["apps/daemon/dist/main.js", "apps/daemon/dist/main.js"],
    ...beside("apps/cli/dist"),
    ...beside("apps/daemon/dist"),
    ["browser/apps/bridge/dist/setup-extension.js", "browser/apps/bridge/dist/setup-extension.js"],
    ["browser/apps/bridge/dist/agent-table.js", "browser/apps/bridge/dist/agent-table.js"],
    ["browser/apps/bridge/dist/connect-agents.js", "browser/apps/bridge/dist/connect-agents.js"],
  ];
}

/** The real npm dependencies, pinned from the workspace manifests (never `workspace:*`). */
export function externalDependencies(cliManifest, daemonManifest) {
  const wanted = [
    ["ws", cliManifest],
    ["pdf-lib", cliManifest],
    ["better-sqlite3", daemonManifest],
    ["@modelcontextprotocol/client", daemonManifest],
  ];
  const dependencies = {};
  for (const [name, manifest] of wanted) {
    const version = manifest?.dependencies?.[name];
    if (!version || version.startsWith("workspace:")) {
      throw new Error(`Cannot stage @exomoon0/graft: ${name} has no publishable version`);
    }
    dependencies[name] = version;
  }
  return dependencies;
}

/** The staged package's manifest: the publishable form of apps/cli/package.json. */
export function packageManifest(version, dependencies) {
  return {
    name: "@exomoon0/graft",
    version,
    description:
      "Graft: drive your real Chrome from the CLI and MCP. Prebuilt CLI, daemon, " +
      "native host and browser extension; no clone or build needed.",
    license: "MIT",
    type: "module",
    main: "./apps/cli/dist/sdk.js",
    types: "./apps/cli/dist/sdk.d.ts",
    exports: {
      ".": {
        types: "./apps/cli/dist/sdk.d.ts",
        import: "./apps/cli/dist/sdk.js",
      },
    },
    bin: { graft: "./apps/cli/dist/cli.js" },
    files: [
      "apps",
      "browser",
      "examples/patches/watcher-dashboard",
      "packages",
      "scripts",
      "skills",
      "README.md",
      "FEATURES.md",
      "LICENSE",
    ],
    engines: { node: `>=${nodeVersionLabel()}` },
    repository: { type: "git", url: "git+https://github.com/exomoon0/graft.git" },
    publishConfig: { access: "public" },
    dependencies,
  };
}

/** Built files the staging cannot proceed without, checked before anything is written. */
export function missingArtifacts(root, exists = existsSync) {
  return REQUIRED_ARTIFACTS.filter((relative) => !exists(join(root, relative)));
}

const COPIES = [
  "apps/chrome-extension/native-dist",
  "apps/chrome-extension/manifest.native.json",
  "apps/native-host/node",
  "apps/native-host/scripts",
  "apps/native-host/build.mjs",
  "apps/cli/package.json",
  "scripts/setup.mjs",
  "scripts/setup-process.mjs",
  "scripts/node-version.mjs",
  "scripts/setup-core.ps1",
  "scripts/inspect-daemon-activity.mjs",
  "scripts/import-virtualized-data.mjs",
  "skills/graft",
  "skills/patches-design",
  "examples/patches/watcher-dashboard",
  "README.md",
  "FEATURES.md",
  "LICENSE",
];

async function stageBundles(root, out) {
  const require = createRequire(join(root, "apps", "chrome-extension", "package.json"));
  const { build } = require("esbuild");
  for (const [entry, staged] of bundlePlan()) {
    await build({
      entryPoints: [join(root, entry)],
      outfile: join(out, staged),
      bundle: true,
      platform: "node",
      format: "esm",
      target: "node22",
      external: EXTERNALS,
      banner: {
        js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);",
      },
      logLevel: "warning",
    });
  }
}

async function stageCopies(root, out) {
  for (const relative of COPIES) {
    await cp(join(root, relative), join(out, relative), { recursive: true, force: true });
  }
  const hostSources = (await readdir(join(root, "apps", "native-host"))).filter((name) =>
    name.endsWith(".cs"),
  );
  for (const name of hostSources) {
    await cp(join(root, "apps", "native-host", name), join(out, "apps", "native-host", name), {
      force: true,
    });
  }
  const hostExe = join(root, "apps", "native-host", "dist", "graft-native-host.exe");
  if (existsSync(hostExe)) {
    await cp(hostExe, join(out, "apps", "native-host", "dist", "graft-native-host.exe"), {
      force: true,
    });
  }
}

/** Anchor manifests for the Windows helpers' createRequire calls; content is never read. */
async function stageAnchors(out) {
  const anchor = (name) =>
    JSON.stringify({ name, version: "0.0.0", private: true, type: "module" }, null, 2) + "\n";
  await writeFile(join(out, "apps", "daemon", "package.json"), anchor("@graft/daemon"));
  await mkdir(join(out, "packages", "store"), { recursive: true });
  await writeFile(join(out, "packages", "store", "package.json"), anchor("@graft/store"));
}

async function stagedSize(folder) {
  let files = 0;
  let bytes = 0;
  const visit = async (path) => {
    for (const entry of await readdir(path, { withFileTypes: true })) {
      const child = join(path, entry.name);
      if (entry.isDirectory()) await visit(child);
      else {
        files += 1;
        bytes += (await stat(child)).size;
      }
    }
  };
  await visit(folder);
  return { files, bytes };
}

/** Stages the package into `out` (dist-npm/ for the CLI, a temp dir for the tarball test). */
export async function stagePackage(root, out, versionOverride) {
  const missing = missingArtifacts(root);
  if (missing.length) {
    throw new Error(
      `Cannot stage @exomoon0/graft; run \`pnpm build\` first. Missing:\n${missing.map((m) => `  ${m}`).join("\n")}`,
    );
  }
  const cliManifest = JSON.parse(await readFile(join(root, "apps", "cli", "package.json"), "utf8"));
  const daemonManifest = JSON.parse(
    await readFile(join(root, "apps", "daemon", "package.json"), "utf8"),
  );
  const version = versionOverride || process.env.NPM_VERSION || cliManifest.version;
  await rm(out, { recursive: true, force: true });
  await mkdir(out, { recursive: true });
  await stageBundles(root, out);
  await stageCopies(root, out);
  await stageAnchors(out);
  await writeFile(
    join(out, "package.json"),
    JSON.stringify(
      packageManifest(version, externalDependencies(cliManifest, daemonManifest)),
      null,
      2,
    ) + "\n",
  );
  // help.json last: --help trusts it only when no sibling .js is newer than it.
  await cp(
    join(root, "apps", "cli", "dist", "help.json"),
    join(out, "apps", "cli", "dist", "help.json"),
    {
      force: true,
    },
  );
  // The SDK bundle keeps its TypeScript declarations beside it for `import ... from "@exomoon0/graft"`.
  await cp(
    join(root, "apps", "cli", "dist", "sdk.d.ts"),
    join(out, "apps", "cli", "dist", "sdk.d.ts"),
    { force: true },
  );
  await chmod(join(out, "apps", "cli", "dist", "cli.js"), 0o755).catch(() => undefined);
  if (existsSync(join(out, "node_modules")))
    throw new Error("Staging must not contain node_modules");
  const size = await stagedSize(out);
  return { version, ...size };
}

async function main() {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const out = join(root, "dist-npm");
  const { version, files, bytes } = await stagePackage(root, out);
  process.stdout.write(
    `Staged @exomoon0/graft ${version} in ${out} (${files} files, ${(bytes / 1e6).toFixed(1)} MB, no node_modules)\n` +
      `Next: npm pack ./dist-npm && npm install -g ./exomoon0-graft-${version}.tgz\n` +
      `Smoke-test it first: pnpm smoke:npm\n`,
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await main().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
