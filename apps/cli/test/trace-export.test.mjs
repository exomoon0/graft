import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { runCellOn } from "../dist/cell-run.js";
import {
  appendExecutionEvent,
  eventsLogPath,
  executionEventPath,
  projectTimeline,
  remoteJournalPath,
} from "../dist/execution-timeline.js";

const exec = promisify(execFile);
const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const at = "2026-01-01T12:30:00.000Z";

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), "graft-export-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return {
    dir,
    run: (...args) =>
      exec(process.execPath, [cli, "trace", "export", ...args], {
        env: { ...process.env, GRAFT_DATA_DIR: dir },
      }),
  };
}

test("exports the exact run with read and checkpoint evidence; never emits raw data", async (t) => {
  const { dir, run } = await fixture(t);
  await writeFile(
    executionEventPath(dir),
    JSON.stringify({
      executionId: "private-run",
      ts: at,
      kind: "execution",
      source: "cli",
      phase: "completed",
      ok: true,
      observedPageRead: true,
      url: "https://user:UrlPassword@TenantSecret.example.com/private/PathToken?access_token=QueryToken#FragmentToken",
      summary: "Bearer HeaderToken <script>InjectedHtml</script>",
      session: "PrivateSession",
      browser: "PrivateProfile",
      requestId: "PrivateRequest",
      headers: { Authorization: "RawHeader", Cookie: "RawCookie" },
      value: { secret: "StoredSecret", actionReceipt: { verification: "satisfied" } },
      handoffCheckpoints: [
        { kind: "stop-before-payment", decision: "cancelled", at: Date.parse(at) - 2000 },
        { kind: "stop-before-write", decision: "handed-back" },
        { kind: "checkpoint", decision: "unknown", answer: "PrivateAnswer" },
      ],
    }) + "\n",
  );
  await appendExecutionEvent(
    {
      executionId: "other-run",
      ts: "2026-01-01T12:31:00.000Z",
      kind: "execution",
      source: "cli",
      phase: "completed",
      url: "https://elsewhere.org",
    },
    dir,
  );
  for (const format of ["md", "html"]) {
    const { stdout } = await run("private-run", "--format", format);
    assert.match(stdout, /example\.com/);
    assert.match(stdout, /observed \(browser returned a page snapshot\)/);
    assert.match(stdout, /unknown \(no conclusive readback\)/);
    assert.match(stdout, /2026-01-01T12:29:58.000Z \| Stop before payment \/ approval: cancelled/);
    assert.match(stdout, /Stop before write \/ approval: handed back by human/);
    assert.doesNotMatch(
      stdout,
      /urlpassword|tenantsecret|pathtoken|querytoken|fragmenttoken|headertoken|injectedhtml|private(session|profile|run|request|answer)|private-run|rawheader|rawcookie|storedsecret|elsewhere\.org|<script/i,
    );
    if (format === "html") assert.match(stdout, /<!doctype html>.*<html/s);
    else assert.match(stdout, /^# Graft run receipt\n/);
  }
});

test("reads checked journal evidence without mistaking a later uncertain operation for success", async (t) => {
  const { dir, run } = await fixture(t);
  const row = {
    version: 1,
    ts: at,
    kind: "tab.action",
    phase: "result",
    remote: "private-device",
    requestId: "9bd2070c-bbd3-41fa-a3d2-9edfed97dfe1",
    taskId: "verified",
    actionReceipt: {
      effect: "confirmed",
      verification: "satisfied",
      delta: "SecretReadback",
    },
  };
  await writeFile(
    remoteJournalPath(dir),
    [
      row,
      { ...row, taskId: "uncertain", phase: "dispatched", actionReceipt: undefined },
      {
        ...row,
        taskId: "unobserved",
        actionReceipt: { effect: "confirmed", verification: "not_observed" },
      },
      {
        ...row,
        taskId: "unverifiable",
        actionReceipt: { effect: "unverifiable", verification: "satisfied" },
      },
      {
        ...row,
        taskId: "preexisting",
        actionReceipt: { effect: "confirmed", verification: "preexisting" },
      },
      {
        ...row,
        taskId: "unknown-effect",
        actionReceipt: { effect: "confirmed", verification: "satisfied", outcome: "unknown" },
      },
      { ...row, taskId: "rechecked" },
      {
        ...row,
        ts: "2026-01-01T12:32:00.000Z",
        taskId: "rechecked",
        requestId: "93a7a275-e88c-47d0-9a51-1d3286b74f6f",
        phase: "outcome-unknown",
        actionReceipt: undefined,
      },
    ]
      .map((item) => JSON.stringify(item))
      .join("\n") + "\n",
  );
  const { stdout } = await run("verified");
  assert.match(stdout, /observed \(recorded postconditions satisfied\)/);
  assert.doesNotMatch(stdout, /SecretReadback|private-device/);
  for (const name of [
    "uncertain",
    "unobserved",
    "unverifiable",
    "preexisting",
    "unknown-effect",
    "rechecked",
  ]) {
    const result = await run(name);
    assert.match(result.stdout, /unknown \(one or more operations/);
    assert.doesNotMatch(result.stdout, /postconditions satisfied/);
  }
});

test("latest skips notification-only events and --out creates without overwriting", async (t) => {
  const { dir, run } = await fixture(t);
  await appendExecutionEvent(
    {
      executionId: "known",
      ts: at,
      kind: "execution",
      source: "cli",
      phase: "completed",
      url: "https://example.org",
    },
    dir,
  );
  await writeFile(
    eventsLogPath(dir),
    Array.from({ length: 205 }, (_, cursor) =>
      JSON.stringify({ cursor, firedAt: "2026-01-01T13:00:00.000Z", kind: "notification" }),
    ).join("\n"),
  );
  const out = join(dir, "receipt.html");
  assert.equal((await run("latest", "--format", "html", "--out", out)).stdout, "");
  assert.match(await readFile(out, "utf8"), /example\.org/);
  await assert.rejects(run("latest", "--out", out), /EEXIST/);
  assert.match(await readFile(out, "utf8"), /<!doctype html>/);
  await assert.rejects(run("missing"), /No recorded execution found/);
  await assert.rejects(run("known", "--format", "pdf"), /Usage: graft trace export/);
});

test("a CLI cell persists envelope evidence before returning, never from its value", async (t) => {
  const { dir } = await fixture(t);
  const previous = process.env.GRAFT_DATA_DIR;
  process.env.GRAFT_DATA_DIR = dir;
  t.after(() => {
    if (previous === undefined) delete process.env.GRAFT_DATA_DIR;
    else process.env.GRAFT_DATA_DIR = previous;
  });
  await runCellOn(
    {
      browserRun: async () => ({
        observedPageRead: true,
        handoffCheckpoints: [{ kind: "checkpoint", decision: "choice-recorded" }],
        value: { handoffCheckpoints: [{ kind: "stop-before-payment", decision: "handed-back" }] },
      }),
    },
    "ignored",
  );
  const timeline = await projectTimeline({ dataDir: dir });
  assert.equal(timeline.events.length, 1);
  assert.equal(timeline.events[0].observedPageRead, true);
  assert.deepEqual(timeline.events[0].handoffCheckpoints, [
    { kind: "checkpoint", decision: "choice-recorded" },
  ]);
});
