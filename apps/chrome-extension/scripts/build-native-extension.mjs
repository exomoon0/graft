import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { buildExtension } from "./build-extension.mjs";

const appRoot = fileURLToPath(new URL("../", import.meta.url));
const output = join(appRoot, "native-dist");

await buildExtension();
await buildNotificationScripts();

// Page tools that stay: the web-notification hook (page world) and its isolated relay. The
// orb and the side-panel page tools are gone with the in-browser UI.
async function buildNotificationScripts() {
  const shared = {
    bundle: true,
    platform: "browser",
    format: "iife",
    target: "chrome116",
    jsx: "automatic",
  };
  await Promise.all(
    [
      ["page-tools/notification-hook.ts", "notification-hook.js"],
      ["page-tools/notification-relay.ts", "notification-relay.js"],
    ].map(([entry, file]) =>
      build({
        ...shared,
        entryPoints: [join(appRoot, "src", entry)],
        outfile: join(output, file),
      }),
    ),
  );
}
