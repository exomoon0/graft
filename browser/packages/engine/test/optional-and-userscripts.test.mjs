import assert from "node:assert/strict";
import test from "node:test";
import { needPermission, permissionRecovery } from "../dist/native-browser-optional.js";
import { chromeMajorFrom, diagnoseUserScripts } from "../dist/user-scripts-diagnostics.js";

function fakeChrome(held) {
  const calls = [];
  globalThis.chrome = {
    runtime: { getURL: (path) => `chrome-extension://abc/${path}` },
    permissions: {
      contains: async ({ permissions }) => held.has(permissions[0]),
      request: async () => {
        calls.push("request");
        return true;
      },
    },
  };
  return calls;
}

test("a missing optional permission fails with a structured recovery and never prompts", async () => {
  const calls = fakeChrome(new Set());
  await assert.rejects(needPermission("history"), (error) => {
    assert.match(error.message, /^PERMISSION_NEEDED: allow "history"/);
    assert.equal(error.recovery.code, "PERMISSION_NEEDED");
    assert.equal(error.recovery.setupUrl, "chrome-extension://abc/setup.html#permission=history");
    return true;
  });
  assert.deepEqual(calls, []);
  assert.equal(permissionRecovery("tabCapture").permission, "tabCapture");
});

test("a held optional permission resolves without a prompt", async () => {
  const calls = fakeChrome(new Set(["bookmarks"]));
  await needPermission("bookmarks");
  assert.deepEqual(calls, []);
});

test("userScripts diagnostics name the recovery for each failure", () => {
  assert.equal(chromeMajorFrom("Mozilla/5.0 Chrome/141.0.0.0 Safari/537.36"), 141);
  const old = diagnoseUserScripts({ chromeMajor: 130, hasApi: true, hasExecute: false });
  assert.equal(old.reason, "chrome_too_old");
  const missing = diagnoseUserScripts({ chromeMajor: 140, hasApi: false, hasExecute: false });
  assert.equal(missing.reason, "api_missing");
  const off = diagnoseUserScripts({
    chromeMajor: 140,
    hasApi: true,
    hasExecute: true,
    getScriptsError: new Error("off"),
  });
  assert.equal(off.reason, "user_scripts_disabled");
  assert.match(off.recovery, /Allow User Scripts/);
  const ok = diagnoseUserScripts({ chromeMajor: 140, hasApi: true, hasExecute: true });
  assert.deepEqual([ok.available, ok.canExecute, ok.reason], [true, true, "ok"]);
});
