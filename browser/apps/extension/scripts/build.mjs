import { copyFile, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { boostEngineDefine, writeBoostContent } from "@browserkit/engine/boosts-build";

// Builds the unpacked extension into apps/extension/build.
const root = fileURLToPath(new URL("../", import.meta.url));
const engine = fileURLToPath(new URL("../../../packages/engine/", import.meta.url));
const output = join(root, "build");
await rm(output, { recursive: true, force: true });
await mkdir(output, { recursive: true });
const entries = [
  [join(root, "src/service-worker.ts"), "service-worker.js"],
  [join(root, "src/welcome.ts"), "welcome.js"],
  [join(engine, "src/code-offscreen.ts"), "code-offscreen.js"],
  [join(engine, "src/setup-page.ts"), "setup.js"],
];
// The service worker carries the boost engine; its content script is built beside it.
const boosts = await boostEngineDefine();
await writeBoostContent(join(output, "boosts-content.js"));
await Promise.all(
  entries.map(([entry, file]) =>
    build({
      ...(file === "service-worker.js" ? { define: boosts } : {}),
      entryPoints: [entry],
      outfile: join(output, file),
      bundle: true,
      platform: "browser",
      format: "iife",
      target: "chrome116",
      logLevel: "warning",
    }),
  ),
);
const copies = [
  [join(root, "manifest.json"), "manifest.json"],
  [join(root, "welcome.html"), "welcome.html"],
  [join(engine, "assets/code-offscreen.html"), "code-offscreen.html"],
  [join(engine, "assets/setup.html"), "setup.html"],
  ...[16, 32, 48, 128].map((size) => [join(root, `assets/icon-${size}.png`), `icon-${size}.png`]),
];
await Promise.all(copies.map(([from, to]) => copyFile(from, join(output, to))));
// The cursor painter the engine injects into the extension's isolated world on web pages.
const cursorPage = await import("@browserkit/engine/cursor-page");
await writeFile(join(output, cursorPage.CURSOR_SCRIPT_FILE), cursorPage.cursorScriptSource());
// Local replacement resources for redirect filter rules.
const adblock = join(output, "adblock");
await mkdir(adblock, { recursive: true });
await Promise.all([
  writeFile(join(adblock, "noop.js"), "/* Graft ad-block no-op */\n"),
  writeFile(join(adblock, "noop.txt"), ""),
  writeFile(
    join(adblock, "noop.gif"),
    Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64"),
  ),
]);
process.stdout.write(`Built the extension at ${output}\n`);
