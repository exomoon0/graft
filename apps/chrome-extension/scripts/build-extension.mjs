import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { copyFile, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const require = createRequire(import.meta.url);
const engine = (file) => require.resolve("@browserkit/engine/" + file);

const appRoot = fileURLToPath(new URL("../", import.meta.url));
const STATIC_FILES = [
  "manifest.native.json",
  "completion-icon.png",
  "graft-icon.svg",
  ...[16, 32, 48, 128].map((size) => "graft-icon-" + size + ".png"),
  "code-offscreen.html",
  "popup.html",
  "popup.css",
  "connections.html",
  "connections.css",
];

export async function buildExtension() {
  const output = join(appRoot, "native-dist");
  await rm(output, { recursive: true, force: true });
  await mkdir(output, { recursive: true });
  const cursorPage = await import(pathToFileURL(engine("cursor-page")).href);
  const buildInfo = buildInfoText();
  const shared = {
    bundle: true,
    platform: "browser",
    format: "iife",
    jsx: "automatic",
    target: "chrome116",
    loader: { ".ttf": "file" },
    define: { __GRAFT_NATIVE_TRANSPORT__: "true", __GRAFT_BUILD_INFO__: JSON.stringify(buildInfo) },
    plugins: [cursorPaintPlugin(cursorPage)],
  };
  const entries = [
    [join(appRoot, "src/native-worker.ts"), "service-worker.js"],
    [join(appRoot, "src/popup.ts"), "popup.js"],
    [join(appRoot, "src/connections.ts"), "connections.js"],
    [engine("setup-page"), "setup.js"],
    [engine("code-offscreen"), "code-offscreen.js"],
  ];
  await buildEntries(shared, output, entries);

  await copyFile(join(engine("setup-page"), "../../assets/setup.html"), join(output, "setup.html"));
  await Promise.all(
    STATIC_FILES.filter((file) => !file.startsWith("manifest.")).map((file) =>
      copyFile(join(appRoot, file), join(output, file)),
    ),
  );
  await writeManifest(output);
  await writeCursorPage(output);
  await writeAdBlockResources(output);
  await writeFile(join(output, "build-info.json"), buildInfo);
  process.stdout.write(`Built native extension at ${output}\n`);
}

// Local replacement resources for redirect filter rules (tiny no-op JS/text/image).
async function writeAdBlockResources(output) {
  const folder = join(output, "adblock");
  await mkdir(folder, { recursive: true });
  await Promise.all([
    writeFile(join(folder, "noop.js"), "/* Graft ad-block no-op */\n"),
    writeFile(join(folder, "noop.txt"), ""),
    writeFile(
      join(folder, "noop.gif"),
      Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64"),
    ),
  ]);
}

async function writeCursorPage(output) {
  const module = await import(pathToFileURL(engine("cursor-page")).href);
  // Graft's own pages load this file as a script; on web pages the engine injects it into the
  // extension's isolated world, so the painter and its globals never reach the page's world.
  await writeFile(join(output, module.CURSOR_SCRIPT_FILE), module.cursorScriptSource());
}

/** `graft:cursor-paint` is the painter as a function literal the worker injects; no page event. */
function cursorPaintPlugin(cursorPage) {
  const namespace = "graft-cursor-paint";
  return {
    name: namespace,
    setup(builder) {
      builder.onResolve({ filter: /^graft:cursor-paint$/ }, () => ({ path: namespace, namespace }));
      builder.onLoad({ filter: /.*/, namespace }, () => ({
        contents: "export const paintCursor = " + cursorPage.cursorFunctionSource() + ";",
        loader: "js",
      }));
    },
  };
}

function buildEntry(shared, output, entry, file) {
  return build({
    ...shared,
    entryPoints: [entry],
    outfile: join(output, file),
  });
}

// The service worker carries the boost engine; its content script is built beside it.
async function buildEntries(shared, output, entries) {
  const { boostEngineDefine, writeBoostContent } = await import(
    pathToFileURL(engine("boosts-build")).href
  );
  const boosts = await boostEngineDefine();
  await writeBoostContent(join(output, "boosts-content.js"));
  const worker = { ...shared, define: { ...shared.define, ...boosts } };
  await Promise.all(
    entries.map(([entry, file]) =>
      buildEntry(file === "service-worker.js" ? worker : shared, output, entry, file),
    ),
  );
}

// Which revision of Graft this build used, plus a stamp unique to this build: two builds of one
// revision (a dirty tree, a rebuilt dependency) must still differ, or a stale worker matches.
function buildInfoText() {
  let revision = null;
  try {
    revision = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: appRoot,
      encoding: "utf8",
    }).trim();
  } catch {
    // Not a git checkout.
  }
  return JSON.stringify({ graft: revision, build: randomUUID() }, null, 2) + "\n";
}

// Chrome keeps an extension's registered service worker across restarts while the manifest
// version is unchanged, so a rebuilt folder kept running the old worker. Every build gets its own
// version (0.1.<day>.<half-minute of the day>, rising); version_name keeps the readable one.
export function buildVersion(now = Date.now()) {
  const seconds = Math.floor(now / 1000);
  return `0.1.${Math.floor(seconds / 86_400) % 65_536}.${Math.floor((seconds % 86_400) / 2)}`;
}

async function writeManifest(output) {
  const manifest = JSON.parse(await readFile(join(appRoot, "manifest.native.json"), "utf8"));
  manifest.version_name ??= manifest.version;
  manifest.version = buildVersion();
  await writeFile(join(output, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
}
