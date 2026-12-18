import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { projectTimeline } from "../dist/execution-timeline.js";

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "graft-timeline-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const data = join(root, "data");
  await mkdir(data, { recursive: true });
  await writeFile(
    join(data, "cli-journal.jsonl"),
    JSON.stringify({
      ts: "2026-12-18T10:00:00.000Z",
      session: "cli",
      isError: false,
      durationMs: 12,
      resultPreview: "ok",
    }) +
      "\n" +
      JSON.stringify({
        ts: "2026-12-18T10:01:00.000Z",
        session: "cli",
        executionId: "exec-explicit",
        isError: true,
        durationMs: 20,
        resultPreview: "BROWSER_OFFLINE",
      }) +
      "\n",
  );
  await writeFile(
    join(data, "execution-events.jsonl"),
    JSON.stringify({
      executionId: "exec-explicit",
      ts: "2026-12-18T10:01:00.000Z",
      kind: "execution",
      phase: "failed",
      source: "cli",
      ok: false,
      durationMs: 20,
      session: "cli",
      summary: "BROWSER_OFFLINE",
    }) + "\n",
  );
  await writeFile(
    join(data, "mcp-events.jsonl"),
    JSON.stringify({
      cursor: 1,
      kind: "watcher",
      routineId: "w1",
      site: "shop.test",
      title: "Price drop",
      value: 1,
      firedAt: "2026-12-18T10:02:00.000Z",
    }) +
      "\n" +
      JSON.stringify({
        cursor: 2,
        kind: "handoff",
        routineId: "",
        site: "bank.test",
        title: "Sign in",
        value: {},
        firedAt: "2026-12-18T10:03:00.000Z",
      }) +
      "\n",
  );
  await writeFile(
    join(data, "remote-task-journal.jsonl"),
    JSON.stringify({
      version: 1,
      ts: "2026-12-18T10:04:00.000Z",
      taskId: "task-1",
      kind: "tab.send",
      phase: "result",
      remote: "remote-a",
      requestId: "11111111-1111-4111-8111-111111111111",
      actionReceipt: { effect: "confirmed", verification: "satisfied" },
    }) + "\n",
  );
  return { root, data };
}

test("timeline projects CLI cells, watcher/handoff events and remote task receipts", async (t) => {
  const { data } = await fixture(t);
  const timeline = await projectTimeline({ dataDir: data, limit: 20 });
  const ids = timeline.executions.map((item) => item.executionId);
  assert.ok(ids.includes("exec-explicit"));
  assert.ok(ids.some((id) => id.startsWith("cell-cli-2026-12-18T10:00:00.000Z")));
  assert.ok(ids.includes("event-1"));
  assert.ok(ids.includes("event-2"));
  assert.ok(ids.includes("task-1"));
  const explicit = timeline.executions.find((item) => item.executionId === "exec-explicit");
  assert.equal(explicit.status, "failed");
  assert.equal(explicit.events, 1, "explicit event replaces the duplicate journal line");
  const remote = timeline.events.find((event) => event.executionId === "task-1");
  assert.equal(remote.kind, "receipt");
  assert.match(remote.summary, /confirmed\/satisfied/);
});

test("timeline filters to one execution and status prints it without a daemon", async (t) => {
  const { root, data } = await fixture(t);
  const one = await projectTimeline({ dataDir: data, executionId: "exec-explicit" });
  assert.equal(one.events.length, 1);
  assert.equal(one.events[0].phase, "failed");

  const env = { ...process.env, GRAFT_DATA_DIR: data };
  const result = await run([cli, "status", "exec-explicit", "--json"], env);
  assert.equal(result.code, 0, result.stderr);
  const parsed = JSON.parse(result.stdout);
  assert.equal(parsed.events[0].executionId, "exec-explicit");
  const missing = await run([cli, "status", "exec-nope"], env);
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /No execution exec-nope/);
  assert.ok(root);
});

test("MCP full surface exposes graft_timeline as a projection", async (t) => {
  const { data } = await fixture(t);
  const child = spawn(process.execPath, [cli, "mcp", "--surface", "full"], {
    stdio: ["pipe", "pipe", "pipe"],
    env: {
      ...process.env,
      GRAFT_DATA_DIR: data,
      SITE_TO_API_HOME: join(data, "sites"),
    },
  });
  t.after(() => child.kill("SIGKILL"));
  const replies = [];
  let buffer = "";
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf("\n")) >= 0) {
      replies.push(JSON.parse(buffer.slice(0, index)));
      buffer = buffer.slice(index + 1);
    }
  });
  child.stdin.write(
    JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }) + "\n",
  );
  child.stdin.write(
    JSON.stringify({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "graft_timeline", arguments: { executionId: "exec-explicit" } },
    }) + "\n",
  );
  for (let i = 0; i < 100 && replies.length < 2; i += 1)
    await new Promise((done) => setTimeout(done, 50));
  const listed = replies.find((reply) => reply.id === 1);
  assert.ok(listed.result.tools.some((tool) => tool.name === "graft_timeline"));
  const called = replies.find((reply) => reply.id === 2);
  const projection = JSON.parse(called.result.content[0].text);
  assert.equal(projection.events[0].executionId, "exec-explicit");
});

function run(args, env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, { env });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}
