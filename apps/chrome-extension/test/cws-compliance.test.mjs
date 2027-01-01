// Chrome Web Store rules for both extensions (Graft and browserkit): MV3, no sandbox pages, no
// unsafe-eval, unsafe-inline or remote origins in the CSP, no code-sandbox artifact in a build,
// no eval or new Function in a built bundle, and a written reason for every permission.
import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const read = (path) => JSON.parse(readFileSync(join(root, path), "utf8"));
const reasons = read("apps/chrome-extension/permission-justifications.json");
// Sensitive permissions stay optional and are asked for on use. browserkit omits "privacy":
// its only chrome.privacy caller lives in the Graft extension (password-saving), not the engine.
const MANIFESTS = [
  {
    manifest: "apps/chrome-extension/manifest.native.json",
    dist: "apps/chrome-extension/native-dist",
    optional: [
      "history",
      "bookmarks",
      "clipboardRead",
      "contentSettings",
      "privacy",
      "tabCapture",
      "topSites",
      "webAuthenticationProxy",
    ],
  },
  {
    manifest: "browser/apps/extension/manifest.json",
    dist: "browser/apps/extension/build",
    optional: [
      "history",
      "bookmarks",
      "clipboardRead",
      "contentSettings",
      "tabCapture",
      "topSites",
      "webAuthenticationProxy",
    ],
  },
];

function files(directory) {
  if (!existsSync(directory)) return [];
  return readdirSync(directory).flatMap((name) => {
    const path = join(directory, name);
    return statSync(path).isDirectory() ? files(path) : [path];
  });
}

function cspValues(manifest) {
  const csp = manifest.content_security_policy;
  if (!csp) return [];
  return typeof csp === "string" ? [csp] : Object.values(csp).map(String);
}

for (const { manifest: path, dist, optional } of MANIFESTS) {
  const manifest = read(path);

  test(`${path}: MV3 with no sandbox pages and a strict CSP`, () => {
    assert.equal(manifest.manifest_version, 3);
    assert.equal(manifest.sandbox, undefined, "no sandbox pages");
    for (const policy of cspValues(manifest)) {
      assert.doesNotMatch(policy, /unsafe-eval|unsafe-inline|wasm-unsafe-eval/);
      assert.doesNotMatch(policy, /https?:\/\/|\*/, "no remote origins");
    }
  });

  test(`${path}: every permission has a written reason`, () => {
    const declared = [
      ...(manifest.permissions ?? []),
      ...(manifest.optional_permissions ?? []),
      ...(manifest.host_permissions ?? []).map((host) => `host_permissions:${host}`),
      ...(manifest.optional_host_permissions ?? []).map((host) => `host_permissions:${host}`),
    ];
    for (const permission of declared)
      assert.ok(reasons[permission]?.length > 20, `${permission} needs a justification`);
  });

  test(`${path}: sensitive permissions are optional and asked for on use`, () => {
    for (const permission of optional) {
      assert.ok(!manifest.permissions?.includes(permission), `${permission} is not install-time`);
      assert.ok(manifest.optional_permissions?.includes(permission), `${permission} is optional`);
    }
    assert.ok(manifest.description.length <= 132, "store descriptions fit 132 characters");
  });

  test(`${path}: the build has no code sandbox and evaluates no strings`, () => {
    const built = files(join(root, dist));
    if (!built.length) return;
    assert.ok(!built.some((file) => /code-sandbox/.test(file)), "no code-sandbox artifact");
    for (const file of built.filter((name) => name.endsWith(".html")))
      assert.doesNotMatch(readFileSync(file, "utf8"), /code-sandbox/);
    const builtManifest = JSON.parse(readFileSync(join(root, dist, "manifest.json"), "utf8"));
    assert.equal(builtManifest.sandbox, undefined);
    // Graft's compact hand-off popup is a static extension page; browserkit keeps no popup.
    assert.equal(builtManifest.action?.default_popup, manifest.action?.default_popup ?? undefined);
    for (const file of built.filter((name) => name.endsWith(".js"))) {
      const source = readFileSync(file, "utf8");
      assert.doesNotMatch(source, /\bnew Function\s*\(/, `${file} builds a function from a string`);
      assert.doesNotMatch(source, /\(0,\s*eval\)|[^.\w$]eval\s*\(/, `${file} calls eval`);
    }
  });
}

test("the justification table names no permission that no manifest declares", () => {
  const all = new Set();
  for (const { manifest: path } of MANIFESTS) {
    const manifest = read(path);
    for (const permission of manifest.permissions ?? []) all.add(permission);
    for (const permission of manifest.optional_permissions ?? []) all.add(permission);
    for (const host of manifest.host_permissions ?? []) all.add(`host_permissions:${host}`);
  }
  for (const permission of Object.keys(reasons)) assert.ok(all.has(permission), permission);
});

test("the Graft manifest needs Chrome 138+ for Allow User Scripts", () => {
  const manifest = read("apps/chrome-extension/manifest.native.json");
  assert.ok(Number(manifest.minimum_chrome_version) >= 138);
});

test("the built extension ships the setup page its code points to", () => {
  const dist = join(root, "apps/chrome-extension/native-dist");
  if (!existsSync(dist)) return;
  assert.ok(existsSync(join(dist, "setup.html")), "setup.html is packaged");
  assert.ok(existsSync(join(dist, "setup.js")), "setup.js is packaged");
  const html = readFileSync(join(dist, "setup.html"), "utf8");
  assert.match(html, /<script src="setup\.js">/);
  assert.doesNotMatch(html, /<script>[^<]/, "no inline script");
  const setup = readFileSync(join(dist, "setup.js"), "utf8");
  assert.match(setup, /permissions\.request/);
  assert.match(setup, /permissions\.remove/);
});

test("the background never asks for an optional permission", () => {
  const source = readFileSync(
    join(root, "browser/packages/engine/src/native-browser-optional.ts"),
    "utf8",
  );
  assert.doesNotMatch(source.replace(/\/\/.*$/gm, ""), /\.request\(/);
  assert.match(source, /PERMISSION_NEEDED/);
  assert.match(source, /setupUrl/);
});
