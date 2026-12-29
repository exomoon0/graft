import assert from "node:assert/strict";
import test from "node:test";
import { parseArgs } from "browserkit/dist/args.js";
import { runPatchesExport } from "../dist/patches-export-cmd.js";
import { buildPatchExportCode } from "../dist/mcp-patch-export.js";
import { WATCHERS_HELP } from "../dist/watchers-cmd.js";

function makeDeps(result = { ok: true }) {
  const stdout = [];
  const stderr = [];
  const calls = [];
  return {
    stdout,
    stderr,
    calls,
    deps: {
      stdout: (text) => stdout.push(text),
      stderr: (text) => stderr.push(text),
      runInBrowser: async (code) => {
        calls.push(code);
        return result;
      },
    },
  };
}

test("graft patches export dispatches list/grant/revoke/read/ack with strict scope", async () => {
  const h = makeDeps({ entries: [] });
  assert.equal(
    await runPatchesExport(parseArgs(["export", "list", "--profile", "work"]), h.deps),
    0,
  );
  assert.equal(h.calls.at(-1), 'return await browser.boosts.exportList("work")');

  assert.equal(
    await runPatchesExport(
      parseArgs([
        "export",
        "grant",
        "demo-inbox-x",
        "--export",
        "pending-entries",
        "--profile",
        "work",
        "--json",
      ]),
      h.deps,
    ),
    0,
  );
  assert.equal(
    h.calls.at(-1),
    'return await browser.boosts.exportGrant({"profile":"work","patchId":"demo-inbox-x","exportName":"pending-entries"})',
  );

  assert.equal(
    await runPatchesExport(
      parseArgs([
        "export",
        "read",
        "demo-inbox-x",
        "--export",
        "pending-entries",
        "--profile",
        "work",
      ]),
      h.deps,
    ),
    0,
  );
  assert.equal(
    h.calls.at(-1),
    'return await browser.boosts.exportRead({"profile":"work","patchId":"demo-inbox-x","exportName":"pending-entries"})',
  );

  const entries = JSON.stringify([{ postId: "123", savedAt: "2026-12-29T00:00:00.000Z" }]);
  assert.equal(
    await runPatchesExport(
      parseArgs([
        "export",
        "ack",
        "demo-inbox-x",
        "--export",
        "pending-entries",
        "--profile",
        "work",
        "--entries",
        entries,
      ]),
      h.deps,
    ),
    0,
  );
  assert.equal(
    h.calls.at(-1),
    `return await browser.boosts.exportAck({"profile":"work","patchId":"demo-inbox-x","exportName":"pending-entries","entries":${entries}})`,
  );

  assert.equal(
    await runPatchesExport(
      parseArgs(["export", "revoke", "demo-inbox-x", "--profile", "work"]),
      h.deps,
    ),
    0,
  );
  assert.equal(
    h.calls.at(-1),
    'return await browser.boosts.exportRevoke({"profile":"work","patchId":"demo-inbox-x"})',
  );
});

test("graft patches export rejects missing scope flags and malformed entries", async () => {
  const h = makeDeps();
  assert.equal(
    await runPatchesExport(
      parseArgs(["export", "read", "demo-inbox-x", "--export", "pending-entries"]),
      h.deps,
    ),
    1,
  );
  assert.match(h.stderr.join(""), /--profile/);

  const h2 = makeDeps();
  assert.equal(
    await runPatchesExport(
      parseArgs([
        "export",
        "ack",
        "demo-inbox-x",
        "--export",
        "pending-entries",
        "--profile",
        "work",
        "--entries",
        "not-json",
      ]),
      h2.deps,
    ),
    1,
  );
  assert.match(h2.stderr.join(""), /JSON array/);
});

test("MCP graft_patch_export builds scoped browser calls and rejects missing fields", () => {
  assert.equal(
    buildPatchExportCode({
      action: "read",
      profile: "work",
      patchId: "demo-inbox-x",
      exportName: "pending-entries",
    }),
    'return await browser.boosts.exportRead({"profile":"work","patchId":"demo-inbox-x","exportName":"pending-entries"})',
  );
  assert.throws(() => buildPatchExportCode({ action: "read", patchId: "demo-inbox-x" }), /profile/);
  assert.throws(
    () =>
      buildPatchExportCode({
        action: "ack",
        profile: "work",
        patchId: "demo-inbox-x",
        exportName: "pending-entries",
        entries: [{ postId: "1" }],
      }),
    /savedAt/,
  );
});

test("WATCHERS_HELP documents .json for JSON browser.fetch responses", () => {
  assert.match(WATCHERS_HELP, /json \| text/);
  assert.match(WATCHERS_HELP, /JSON responses come back in \.json/);
  assert.doesNotMatch(WATCHERS_HELP, /Read the response from \.text instead of \.body/);
});
