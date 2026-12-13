import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { existsSync } from "node:fs";
import { build } from "esbuild";

async function load(source, directory) {
  const outfile = join(directory, source + ".mjs");
  await build({
    // Graft's own modules live in src; browser modules come from the engine package.
    entryPoints: [
      [
        new URL("../src/" + source + ".ts", import.meta.url),
        new URL("../node_modules/@browserkit/engine/src/" + source + ".ts", import.meta.url),
      ]
        .map((url) => url.pathname.replace(/^\/(\w:)/, "$1"))
        .find((path) => existsSync(path)),
    ],
    outfile,
    bundle: true,
    platform: "node",
    format: "esm",
    define: { __GRAFT_NATIVE_TRANSPORT__: "true" },
  });
  return import(pathToFileURL(outfile).href);
}
test("extension prepares on worker load and on Chrome startup or activation", async () => {
  const directory = await mkdtemp(join(tmpdir(), "graft-native-startup-"));
  const previous = globalThis.chrome;
  const listeners = {},
    event = (name) => ({
      addListener: (listener) => {
        listeners[name] = listener;
      },
    });
  try {
    globalThis.chrome = {
      runtime: { onStartup: event("startup"), onInstalled: event("installed") },
      tabs: { onActivated: event("activated") },
      windows: { onFocusChanged: event("focus"), WINDOW_ID_NONE: -1 },
    };
    const { installNativeStartup } = await load("native-executor-lifecycle", directory);
    let calls = 0,
      retries = 0;
    installNativeStartup(
      async () => {
        calls++;
      },
      () => {
        retries++;
      },
    );
    assert.equal(calls, 1);
    listeners.startup();
    listeners.activated();
    listeners.focus(1);
    listeners.focus(-1);
    assert.equal(calls, 4);
    assert.equal(retries, 0);
  } finally {
    globalThis.chrome = previous;
    await rm(directory, { recursive: true, force: true });
  }
});
