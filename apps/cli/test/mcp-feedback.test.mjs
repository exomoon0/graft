// The MCP feedback loop: the optional `intent` property on every tool (both transports), stripped
// before dispatch and never logged on its own, plus the local-only `send_feedback` tool writing
// masked records to mcp-feedback.jsonl in the data directory. All file assertions use a temp data
// dir; the real one is never touched here.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { codeSurfaceCall } from "../dist/mcp-code-tools.js";
import {
  INTENT_MAX_LENGTH,
  appendFeedback,
  feedbackPath,
  sendFeedbackCall,
  stripIntent,
  truncateIntent,
  withIntent,
  withIntentTool,
} from "../dist/mcp-feedback.js";

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));

async function tempHome(t, prefix = "graft-mcp-feedback-") {
  const home = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(home, { recursive: true, force: true }));
  return join(home, "data");
}

test("intent truncates to its cap and non-string values are ignored, never errors", () => {
  assert.equal(truncateIntent("x".repeat(250)).length, INTENT_MAX_LENGTH);
  assert.equal(truncateIntent("compare prices"), "compare prices");
  assert.equal(truncateIntent(undefined), undefined);
  assert.equal(truncateIntent(42), undefined);
  assert.equal(truncateIntent({ why: "x" }), undefined);
  assert.equal(truncateIntent(""), undefined);
});

test("stripIntent removes intent from the arguments a handler receives", () => {
  const { args, intent } = stripIntent({ code: "1", intent: "y".repeat(300) });
  assert.deepEqual(args, { code: "1" });
  assert.equal(intent.length, INTENT_MAX_LENGTH);
  const plain = { code: "1" };
  const untouched = stripIntent(plain);
  assert.equal(untouched.args, plain, "no intent key: the same object passes through");
  assert.equal(untouched.intent, undefined);
});

test("withIntent adds intent as an optional property without mutating the schema", () => {
  const schema = {
    type: "object",
    properties: { q: { type: "string" } },
    required: ["q"],
    additionalProperties: false,
  };
  const before = JSON.stringify(schema);
  const augmented = withIntent(schema);
  assert.deepEqual(augmented.properties.intent.type, "string");
  assert.equal(augmented.properties.intent.maxLength, INTENT_MAX_LENGTH);
  assert.deepEqual(augmented.required, ["q"], "intent is never required");
  assert.equal(augmented.additionalProperties, false);
  assert.equal(JSON.stringify(schema), before, "the source schema is untouched");
  assert.equal(withIntent(augmented), augmented, "already has intent: returned as-is");
  assert.deepEqual(withIntent({ type: "object" }).properties.intent.type, "string");
  assert.equal(withIntent(undefined), undefined);
  const tool = withIntentTool({ name: "demo", inputSchema: schema });
  assert.equal(tool.name, "demo");
  assert.equal(tool.inputSchema.properties.intent.type, "string");
});

test("send_feedback round-trips a masked record and answers with path and count only", async (t) => {
  const dir = await tempHome(t);
  const result = await sendFeedbackCall(
    {
      kind: "friction",
      summary: "the tab closed early: sk-1234567890abcdefghij and hf_1234567890abcdef vanished",
      tool: "browser_code",
      repro: "token=supersecretvalue123 then ghp_1234567890abcdefghij",
    },
    "compare prices for lamps",
    dir,
  );
  assert.equal(result.isError, false, result.content[0].text);
  assert.match(result.content[0].text, /Feedback recorded to .*mcp-feedback\.jsonl \(record 1\)/);
  assert.ok(!result.content[0].text.includes("sk-1234"), "the reply never echoes the summary");
  const lines = (await readFile(feedbackPath(dir), "utf8")).trim().split("\n");
  assert.equal(lines.length, 1);
  const record = JSON.parse(lines[0]);
  assert.equal(record.kind, "friction");
  assert.equal(record.tool, "browser_code");
  assert.equal(record.intent, "compare prices for lamps");
  assert.ok(!Number.isNaN(Date.parse(record.timestamp)));
  assert.ok(!lines[0].includes("sk-1234567890abcdefghij"), "sk- token shape masked");
  assert.ok(!lines[0].includes("ghp_1234567890abcdefghij"), "ghp_ token shape masked");
  assert.ok(!lines[0].includes("supersecretvalue123"), "assigned secret masked");
  assert.ok(!lines[0].includes("hf_1234567890abcdef"), "hf_ token shape masked");
  assert.match(lines[0], /\[redacted\]/, "the #146 token shapes become [redacted]");
  assert.match(lines[0], /<redacted>/, "scrubbed shapes become <redacted>");
});

test("send_feedback validates before writing: nothing lands for a refused call", async (t) => {
  const dir = await tempHome(t);
  const missing = await sendFeedbackCall({}, undefined, dir);
  assert.equal(missing.isError, true);
  assert.match(missing.content[0].text, /needs a summary/);
  const long = await sendFeedbackCall({ summary: "x".repeat(501) }, undefined, dir);
  assert.equal(long.isError, true);
  assert.match(long.content[0].text, /summary too long/);
  const kind = await sendFeedbackCall({ summary: "ok", kind: "weird" }, undefined, dir);
  assert.equal(kind.isError, true);
  assert.match(kind.content[0].text, /kind must be one of/);
  const absurd = await sendFeedbackCall({ summary: "ok", repro: "x".repeat(8100) }, undefined, dir);
  assert.equal(absurd.isError, true);
  assert.match(absurd.content[0].text, /payload too large/);
  assert.equal(existsSync(feedbackPath(dir)), false, "no file was created for refused calls");
});

test("send_feedback truncates an oversized intent instead of erroring", async (t) => {
  const dir = await tempHome(t);
  const result = await sendFeedbackCall({ summary: "fine" }, "y".repeat(250), dir);
  assert.equal(result.isError, false, result.content[0].text);
  const record = JSON.parse((await readFile(feedbackPath(dir), "utf8")).trim());
  assert.equal(record.kind, "other", "kind defaults to other");
  assert.equal(record.intent.length, INTENT_MAX_LENGTH);
});

test("concurrent send_feedback calls append whole JSON lines, counts 1..20", async (t) => {
  const dir = await tempHome(t);
  const results = await Promise.all(
    Array.from({ length: 20 }, (_, i) =>
      sendFeedbackCall({ summary: `friction ${i}` }, undefined, dir),
    ),
  );
  for (const result of results) assert.equal(result.isError, false, result.content[0].text);
  const counts = results
    .map((r) => Number(/record (\d+)/.exec(r.content[0].text)[1]))
    .sort((a, b) => a - b);
  assert.deepEqual(
    counts,
    Array.from({ length: 20 }, (_, i) => i + 1),
  );
  const lines = (await readFile(feedbackPath(dir), "utf8")).trim().split("\n");
  assert.equal(lines.length, 20);
  for (const line of lines) assert.ok(JSON.parse(line).summary.startsWith("friction "));
  const appended = await appendFeedback(
    { timestamp: new Date().toISOString(), kind: "bug", summary: "direct append" },
    dir,
  );
  assert.equal(appended.count, 21);
  assert.equal(appended.path, feedbackPath(dir));
});

test("codeSurfaceCall strips intent before a cell runs", async () => {
  let seen;
  const deps = {
    graft: async () => ({ browserRun: async () => ({ value: [] }) }),
    catalog: () => [],
    catalogReady: async () => {},
    session: "test",
    runs: new Map(),
    startRun: async () => ({ runId: "r1" }),
    callChat: async (name, args) => {
      seen = { name, args };
      return { content: [{ type: "text", text: "ok" }] };
    },
  };
  const result = await codeSurfaceCall(
    "browser_code",
    { code: "return 1", intent: "compare prices" },
    deps,
  );
  assert.equal(result.content[0].text, "ok");
  assert.equal(seen.name, "browser_code");
  assert.equal(seen.args.code, "return 1");
  assert.equal(seen.args.intent, undefined, "intent never reaches the cell");
});

function stdioClient(t, home, args = []) {
  const child = spawn(process.execPath, [cli, "mcp", ...args], {
    stdio: ["pipe", "pipe", "pipe"],
    env: {
      ...process.env,
      GRAFT_DATA_DIR: join(home, "data"),
      SITE_TO_API_HOME: join(home, "sites"),
    },
  });
  t.after(() => child.kill("SIGKILL"));
  const pending = new Map();
  let buffer = "";
  let next = 1;
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      if (!line.trim()) continue;
      const message = JSON.parse(line);
      const waiter = pending.get(message.id);
      if (waiter) {
        pending.delete(message.id);
        waiter(message);
      }
    }
  });
  return {
    request(method, params) {
      const id = next++;
      return new Promise((resolve) => {
        pending.set(id, resolve);
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      });
    },
  };
}

function assertIntentListed(tools) {
  for (const tool of tools) {
    const schema = tool.inputSchema;
    assert.equal(schema?.properties?.intent?.type, "string", `${tool.name} lists intent`);
    assert.ok(!(schema.required ?? []).includes("intent"), `${tool.name} does not require intent`);
  }
}

test("stdio: intent is listed everywhere, calls behave identically, send_feedback writes locally", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "graft-feedback-stdio-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const client = stdioClient(t, home);
  const listed = await client.request("tools/list", {});
  const tools = listed.result.tools;
  assert.deepEqual(
    tools.map((tool) => tool.name),
    ["browser_code", "catalog_search"],
    "the default surface is strictly browser_code and catalog_search",
  );
  assert.ok(!tools.some((tool) => tool.name === "send_feedback"));
  assertIntentListed(tools);

  const without = await client.request("tools/call", {
    name: "browser_code",
    arguments: {},
  });
  const withIntentReply = await client.request("tools/call", {
    name: "browser_code",
    arguments: { intent: "compare prices for X" },
  });
  assert.equal(
    withIntentReply.result.content[0].text,
    without.result.content[0].text,
    "with and without intent, the answer is identical",
  );
  assert.equal(withIntentReply.result.isError, true);
  const file = feedbackPath(join(home, "data"));
  assert.equal(existsSync(file), false, "intent alone creates no feedback record");

  const found = await client.request("tools/call", {
    name: "catalog_search",
    arguments: { query: "lamps", intent: "find a lamp search" },
  });
  assert.equal(found.result.isError, false, found.result.content[0].text);

  const fullClient = stdioClient(t, home, ["--surface", "full"]);
  const fullTools = (await fullClient.request("tools/list", {})).result.tools;
  assert.ok(fullTools.some((tool) => tool.name === "send_feedback"));
  const sent = await fullClient.request("tools/call", {
    name: "send_feedback",
    arguments: { kind: "bug", summary: "stdio friction", intent: "z".repeat(300) },
  });
  assert.equal(sent.result.isError, false, sent.result.content[0].text);
  assert.match(sent.result.content[0].text, /\(record 1\)/);
  const record = JSON.parse((await readFile(file, "utf8")).trim());
  assert.equal(record.summary, "stdio friction");
  assert.equal(record.intent.length, INTENT_MAX_LENGTH);
});

test("stdio legacy and data surfaces list intent; send_feedback stays off both", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "graft-feedback-surfaces-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const five = stdioClient(t, home, ["--tools", "five"]);
  const fiveTools = (await five.request("tools/list", {})).result.tools;
  assertIntentListed(fiveTools);
  assert.ok(!fiveTools.some((tool) => tool.name === "send_feedback"));
  const memory = stdioClient(t, home, ["--memory"]);
  const memoryTools = (await memory.request("tools/list", {})).result.tools;
  assertIntentListed(memoryTools);
  assert.ok(!memoryTools.some((tool) => tool.name === "send_feedback"));
  // Saved sites are a granted local read: give the default caller ("local") its grant first.
  await new Promise((resolve, reject) => {
    const grant = spawn(
      process.execPath,
      [cli, "permissions", "grant", "savedSites.list", "--user", "local"],
      { env: { ...process.env, GRAFT_DATA_DIR: join(home, "data") } },
    );
    grant.on("error", reject);
    grant.on("close", (code) =>
      code === 0 ? resolve() : reject(new Error(`grant exited ${code}`)),
    );
  });
  const saved = await memory.request("tools/call", {
    name: "memory_saved_sites",
    arguments: { intent: "which sites did I map" },
  });
  assert.notEqual(saved.result.isError, true, saved.result.content[0].text);
});

function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

async function startFeedbackHttp(t) {
  const home = await mkdtemp(join(tmpdir(), "graft-feedback-http-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const port = await freePort();
  const child = spawn(
    process.execPath,
    [cli, "mcp", "--http", "--surface", "full", "--port", String(port)],
    {
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        GRAFT_DATA_DIR: join(home, "data"),
        SITE_TO_API_HOME: join(home, "sites"),
        GRAFT_MCP_HTTP_TOKEN: "feedback-http-secret",
      },
    },
  );
  t.after(() => child.kill("SIGKILL"));
  let stdout = "";
  const url = await new Promise((resolve, reject) => {
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
      const match = /Streamable HTTP\) at (\S+)/.exec(stdout);
      if (match) resolve(match[1]);
    });
    child.once("exit", () => reject(new Error("http server exited before ready")));
    setTimeout(() => reject(new Error("http server did not start in time")), 20_000);
  });
  const rpc = async (body, session) => {
    const res = await fetch(url, {
      method: "POST",
      headers: {
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
        authorization: "Bearer feedback-http-secret",
        ...(session ? { "mcp-session-id": session } : {}),
      },
      body: JSON.stringify(body),
    });
    return { status: res.status, headers: res.headers, body: await res.json() };
  };
  const init = await rpc({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "feedback-test", version: "0" },
    },
  });
  assert.equal(init.status, 200);
  const session = init.headers.get("mcp-session-id");
  assert.ok(session);
  return { home, rpc, session };
}

test("Streamable HTTP: intent and send_feedback behave as on stdio", async (t) => {
  const { home, rpc, session } = await startFeedbackHttp(t);
  const listed = await rpc({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }, session);
  assert.deepEqual(
    listed.body.result.tools.map((tool) => tool.name),
    [
      "graft_routine",
      "catalog_search",
      "browser_action",
      "send_feedback",
      "graft_requests",
      "graft_status",
      "graft_timeline",
      "graft_remote_readiness",
      "graft_remote_carryover",
      "graft_patch_export",
      "graft_connections",
    ],
  );
  assertIntentListed(listed.body.result.tools);
  const file = feedbackPath(join(home, "data"));
  const cell = await rpc(
    {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "catalog_search",
        arguments: { query: "lamps", intent: "compare prices for X" },
      },
    },
    session,
  );
  assert.equal(cell.status, 200);
  assert.equal(cell.body.result.isError, false, cell.body.result.content[0].text);
  assert.equal(existsSync(file), false, "intent alone creates no feedback record over HTTP");
  const sent = await rpc(
    {
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: {
        name: "send_feedback",
        arguments: {
          summary: "http friction",
          tool: "catalog_search",
          intent: "track down lamp prices",
        },
      },
    },
    session,
  );
  assert.equal(sent.status, 200);
  assert.equal(sent.body.result.isError, false, sent.body.result.content[0].text);
  const record = JSON.parse((await readFile(file, "utf8")).trim());
  assert.equal(record.summary, "http friction");
  assert.equal(record.tool, "catalog_search");
  assert.equal(record.intent, "track down lamp prices");
});
