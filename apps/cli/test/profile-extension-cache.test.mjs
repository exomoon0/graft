import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  clearStaleServiceWorkerCache,
  EXTENSION_BUILD_MARKER_FILE,
} from "../dist/profile-extension-cache.js";

test("clearStaleServiceWorkerCache removes only ScriptCache when build stamp changes", async () => {
  const root = mkdtempSync(join(tmpdir(), "graft-sw-cache-"));
  const profileDir = join(root, "profile");
  const extDir = join(root, "ext");
  const scriptCache = join(profileDir, "Default", "Service Worker", "ScriptCache");
  const cookiesFile = join(profileDir, "Default", "Cookies");
  try {
    mkdirSync(scriptCache, { recursive: true });
    mkdirSync(extDir, { recursive: true });
    writeFileSync(join(scriptCache, "stale-sw.bin"), "stale");
    writeFileSync(cookiesFile, "keep-me");
    writeFileSync(join(extDir, "build-info.json"), JSON.stringify({ build: "build-v1" }));

    const first = await clearStaleServiceWorkerCache(profileDir, extDir);
    assert.equal(first.cleared, true);
    assert.equal(first.currentBuild, "build-v1");
    assert.equal(existsSync(scriptCache), false);
    assert.equal(existsSync(cookiesFile), true);
    assert.equal(
      readFileSync(join(profileDir, EXTENSION_BUILD_MARKER_FILE), "utf8").trim(),
      "build-v1",
    );

    // Same build stamp: do not clear ScriptCache again.
    mkdirSync(scriptCache, { recursive: true });
    writeFileSync(join(scriptCache, "fresh-sw.bin"), "fresh");
    const second = await clearStaleServiceWorkerCache(profileDir, extDir);
    assert.equal(second.cleared, false);
    assert.equal(second.previousBuild, "build-v1");
    assert.equal(existsSync(join(scriptCache, "fresh-sw.bin")), true);

    // New build stamp: clear ScriptCache again while preserving Cookies.
    writeFileSync(join(extDir, "build-info.json"), JSON.stringify({ build: "build-v2" }));
    const third = await clearStaleServiceWorkerCache(profileDir, extDir);
    assert.equal(third.cleared, true);
    assert.equal(third.previousBuild, "build-v1");
    assert.equal(third.currentBuild, "build-v2");
    assert.equal(existsSync(scriptCache), false);
    assert.equal(existsSync(cookiesFile), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("clearStaleServiceWorkerCache is a no-op when build-info.json is missing", async () => {
  const root = mkdtempSync(join(tmpdir(), "graft-sw-missing-"));
  const profileDir = join(root, "profile");
  const extDir = join(root, "ext");
  const scriptCache = join(profileDir, "Default", "Service Worker", "ScriptCache");
  try {
    mkdirSync(scriptCache, { recursive: true });
    mkdirSync(extDir, { recursive: true });
    writeFileSync(join(scriptCache, "keep.bin"), "keep");
    const result = await clearStaleServiceWorkerCache(profileDir, extDir);
    assert.equal(result.cleared, false);
    assert.equal(existsSync(join(scriptCache, "keep.bin")), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
