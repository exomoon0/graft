// graft trace: one allowlisted JSONL line per tool call — roundtrip, redaction (a URL query
// or an extra input field must never reach the file), 7-day pruning and session sanitising.
import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  appendTrace,
  buildTraceRecord,
  listTraceSessions,
  pruneTraceText,
  readTrace,
  sanitizeSession,
  sanitizeTraceUrl,
  traceFieldsOfResult,
  traceFilePath,
  tracesDirectory,
} from "../dist/trace-log.js";

async function tempDataDir() {
  return join(await mkdtemp(join(tmpdir(), "graft-trace-")), "data");
}

test("append then read returns the allowlisted fields only", async () => {
  const dataDir = await tempDataDir();
  await appendTrace(
    "work",
    {
      op: "browser_code",
      durationMs: 123,
      ok: true,
      tabId: 9,
      url: "https://shop.example/cart?x=1",
      actionsCompleted: true,
    },
    { dataDir },
  );
  const rows = await readTrace("work", 20, dataDir);
  assert.equal(rows.length, 1);
  assert.deepEqual(Object.keys(rows[0]).sort(), [
    "actionsCompleted",
    "durationMs",
    "ok",
    "op",
    "session",
    "tabId",
    "ts",
    "url",
  ]);
  assert.equal(rows[0].op, "browser_code");
  assert.equal(rows[0].tabId, 9);
  assert.equal(rows[0].url, "https://shop.example/cart");
  assert.deepEqual(await listTraceSessions(dataDir), ["work"]);
});

test("secrets never reach the line: URL query dropped, extra fields ignored", async () => {
  const dataDir = await tempDataDir();
  await appendTrace(
    "s",
    {
      op: "browser_code",
      durationMs: 5,
      ok: false,
      url: "https://example.test/login?token=SUPERSECRET&next=/home#frag",
      password: "SUPERSECRET",
      arguments: { code: "fill password SUPERSECRET" },
    },
    { dataDir },
  );
  const text = await readFile(traceFilePath("s", dataDir), "utf8");
  assert.equal(text.includes("SUPERSECRET"), false);
  assert.equal(text.includes("token"), false);
  const record = buildTraceRecord("s", {
    op: "x",
    durationMs: 1,
    ok: true,
    url: "https://example.test/a?session=abc",
    secret: "nope",
  });
  assert.equal(record.url, "https://example.test/a");
  assert.equal("secret" in record, false);
  assert.equal(sanitizeTraceUrl("not a url?token=abc"), "not a url");
  assert.equal(sanitizeTraceUrl(undefined), null);
});

test("traceFieldsOfResult reads the daemon-derived fields, never the cell value", () => {
  // The daemon's core.browser.result shape: fields at top level, value carrying lookalikes.
  assert.deepEqual(
    traceFieldsOfResult({
      tabId: 42,
      url: "https://x.test/home?token=SUPERSECRET",
      actions_completed: true,
      value: { tabId: 999, url: "https://evil.test/steal", code: "fill SUPERSECRET" },
    }),
    { tabId: 42, url: "https://x.test/home?token=SUPERSECRET", actionsCompleted: true },
  );
  // Envelope fallbacks for a raw browser.code.result.
  assert.deepEqual(
    traceFieldsOfResult({
      opened: [{ tabId: 7 }, { tabId: 8 }],
      tabStats: { mine: [8, 9] },
      completedActions: [{ op: "click" }],
    }),
    { tabId: 8, actionsCompleted: true },
  );
  assert.deepEqual(traceFieldsOfResult({ tabStats: { mine: [3] }, completedSteps: 0 }), {
    tabId: 3,
    actionsCompleted: false,
  });
  assert.deepEqual(traceFieldsOfResult(null), {});
  assert.deepEqual(traceFieldsOfResult({ value: { tabId: 5 } }), {});
});

test("a browser_code trace line carries tabId, origin+path and actionsCompleted only", async () => {
  const dataDir = await tempDataDir();
  const fields = traceFieldsOfResult({
    tabId: 42,
    url: "https://x.test/home?token=SUPERSECRET#frag",
    actions_completed: false,
    value: { code: "SUPERSECRET" },
  });
  await appendTrace(
    "cells",
    { op: "browser_code", durationMs: 77, ok: true, ...fields },
    { dataDir },
  );
  const text = await readFile(traceFilePath("cells", dataDir), "utf8");
  assert.equal(text.includes("SUPERSECRET"), false);
  const rows = await readTrace("cells", 20, dataDir);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].tabId, 42);
  assert.equal(rows[0].url, "https://x.test/home");
  assert.equal(rows[0].actionsCompleted, false);
});

test("pruning keeps the last 7 days and drops torn lines", () => {
  const now = new Date("2026-12-15T12:00:00.000Z");
  const fresh = { ts: "2026-12-14T12:00:00.000Z", session: "s", op: "x", ok: true };
  const old = { ts: "2026-12-01T12:00:00.000Z", session: "s", op: "x", ok: true };
  const text = `${JSON.stringify(old)}\nnot json\n${JSON.stringify(fresh)}\n`;
  const kept = pruneTraceText(text, now);
  assert.equal(kept.includes("2026-12-01"), false);
  assert.equal(kept.includes("2026-12-14"), true);
  assert.equal(kept.includes("not json"), false);
});

test("a hostile session name stays inside the traces directory", async () => {
  const dataDir = await tempDataDir();
  const clean = sanitizeSession("../../../etc/passwd");
  assert.equal(clean.includes("/"), false);
  assert.equal(clean.startsWith("."), false);
  assert.notEqual(clean, "..");
  assert.equal(
    join(tracesDirectory(dataDir), `${clean}.jsonl`),
    traceFilePath("../../../etc/passwd", dataDir),
  );
  await appendTrace("../../../etc/passwd", { op: "x", durationMs: 1, ok: true }, { dataDir });
  assert.deepEqual(await listTraceSessions(dataDir), [clean]);
});
