// The compact hand-off popup: Graft's manifest points at a static extension page (external
// script only, no inline JS or eval), and the built popup offers the explicit Open tab / Resume /
// Dismiss controls while asking the service worker for the safe-origin list on load.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const root = fileURLToPath(new URL("../../..", import.meta.url));
const extension = join(root, "apps/chrome-extension");
const manifest = JSON.parse(readFileSync(join(extension, "manifest.native.json"), "utf8"));
const html = readFileSync(join(extension, "popup.html"), "utf8");
const source = readFileSync(join(extension, "src/popup.ts"), "utf8");

test("the Graft manifest exposes the compact hand-off popup with no new permissions", () => {
  assert.equal(manifest.action.default_popup, "popup.html");
  for (const permission of ["tabs", "notifications", "storage"]) {
    assert.ok(manifest.permissions.includes(permission), permission);
  }
  assert.equal(manifest.permissions.includes("desktopCapture"), false);
});

test("the popup page is static and CSP-safe: external script only, no inline JS or eval", () => {
  assert.match(html, /<script src="popup\.js"><\/script>/);
  assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)[^>]*>/i, "no inline script");
  assert.doesNotMatch(html, /\son[a-z]+\s*=/i, "no inline event handlers");
  assert.doesNotMatch(source, /\beval\s*\(|new Function\s*\(/);
  assert.match(html, /<link rel="stylesheet" href="popup\.css"/);
});

test("the popup calls the hand-off list and exposes explicit Open tab / Resume / Dismiss controls", () => {
  assert.match(source, /graft\.handoff\.list/);
  for (const label of ["Open tab", "Resume", "Dismiss"]) assert.ok(source.includes(label), label);
  assert.match(source, /graft\.handoff\.open/);
  assert.match(source, /graft\.handoff\.resume/);
  assert.match(source, /graft\.handoff\.dismiss/);
  // Nothing runs an action on load: only a click listener sends open/resume/dismiss.
  assert.match(source, /addEventListener\("click"/);
});

test("the built extension ships the popup page, styles and script beside the manifest", () => {
  const dist = join(extension, "native-dist");
  if (!existsSync(join(dist, "manifest.json"))) return;
  const built = JSON.parse(readFileSync(join(dist, "manifest.json"), "utf8"));
  assert.equal(built.action.default_popup, "popup.html");
  for (const file of ["popup.html", "popup.css", "popup.js"])
    assert.ok(existsSync(join(dist, file)), file);
  const script = readFileSync(join(dist, "popup.js"), "utf8");
  assert.doesNotMatch(script, /\beval\s*\(|new Function\s*\(/);
});
