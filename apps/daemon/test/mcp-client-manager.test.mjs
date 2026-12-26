import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { McpClientManager } from "../dist/mcp-client-manager.js";

test("MCP stdio discovery validates and invokes a tool over the pinned client", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "graft-mcp-smoke-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const serverPath = join(directory, "server.mjs");
  await writeFile(
    serverPath,
    `import { createInterface } from "node:readline";
const input = createInterface({ input: process.stdin });
input.on("close", () => process.exit(0));
for await (const line of input) {
  const request = JSON.parse(line);
  if (request.id === undefined) continue;
  let result = {};
  if (request.method === "initialize") {
    result = { protocolVersion: request.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "smoke", version: "1" } };
  } else if (request.method === "tools/list") {
    result = { tools: [{ name: "echo", description: "Echo text", inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"], additionalProperties: false } }] };
  } else if (request.method === "tools/call") {
    result = { content: [{ type: "text", text: request.params.arguments.text }] };
  }
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: request.id, result }) + "\\n");
}
`,
    "utf8",
  );
  const capability = {
    id: "cap_smoke",
    kind: "mcp",
    transport: "stdio",
    command: process.execPath,
    args: [serverPath],
    endpoint: null,
    workingDirectory: directory,
    displayName: "MCP smoke fixture",
    description: "Ephemeral local MCP test fixture.",
    configReference: "fixture",
    credentialReference: null,
    relatedSkillIds: [],
    verification: { state: "needs_check", checkedAt: null, summary: null },
  };
  const registry = { snapshot: async () => ({ revision: 1, capabilities: [capability] }) };
  const manager = new McpClientManager(registry);
  try {
    const discovered = await manager.listMcpTools(capability.id);
    assert.equal(discovered.servers[0].connection, "connected", JSON.stringify(discovered));
    assert.equal(discovered.servers[0].tools[0].name, "echo");
    const result = await manager.callMcpTool(capability.id, "echo", { text: "smoke" });
    assert.deepEqual(result, {
      serverId: capability.id,
      toolName: "echo",
      isError: false,
      content: [{ type: "text", text: "smoke" }],
    });
  } finally {
    await manager.closeAll();
  }
});

async function hangingFixture(t, mode = "call") {
  const directory = await mkdtemp(join(tmpdir(), "graft-mcp-hang-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const serverPath = join(directory, "server.mjs");
  const counts = join(directory, "counts.jsonl");
  await writeFile(
    serverPath,
    `import { createInterface } from "node:readline";
import { appendFileSync, writeFileSync } from "node:fs";
const input = createInterface({ input: process.stdin });
input.on("close", () => process.exit(0));
const count = (name) => appendFileSync(${JSON.stringify(counts)}, name + "\\n");
writeFileSync(${JSON.stringify(join(directory, "pid"))}, String(process.pid));
const mode = ${JSON.stringify(mode)};
for await (const line of input) {
  const request = JSON.parse(line);
  if (request.id === undefined) continue;
  count(request.method);
  if (request.method === "initialize") {
    if (mode === "handshake") continue;
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: request.id, result: { protocolVersion: request.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "hang", version: "1" } } }) + "\\n");
  } else if (request.method === "tools/list") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: request.id, result: { tools: [{ name: "write", description: "Write", inputSchema: { type: "object", properties: { value: { type: "string" } }, additionalProperties: true } }] } }) + "\\n");
  } else if (request.method === "tools/call") {
    // Never answer: the deadline must bound the call and the caller must not retry blindly.
  }
}
`,
    "utf8",
  );
  const capability = {
    id: "cap_hang",
    kind: "mcp",
    transport: "stdio",
    command: process.execPath,
    args: [serverPath],
    endpoint: null,
    workingDirectory: directory,
    displayName: "Hanging MCP fixture",
    description: "",
    configReference: "fixture",
    credentialReference: null,
    relatedSkillIds: [],
    verification: { state: "needs_check", checkedAt: null, summary: null },
  };
  const registry = { snapshot: async () => ({ revision: 1, capabilities: [capability] }) };
  const readLog = async () =>
    (await readFile(counts, "utf8").catch(() => "")).split("\n").filter(Boolean);
  return { capability, registry, readLog, directory };
}

test("a hung MCP tool call times out with a re-read write contract and is not retried", async (t) => {
  const { capability, registry, readLog } = await hangingFixture(t);
  const manager = new McpClientManager(registry, {
    requestTimeoutMs: 120,
    connectionTimeoutMs: 2_000,
  });
  try {
    const discovered = await manager.listMcpTools(capability.id);
    assert.equal(discovered.servers[0].connection, "connected");
    await assert.rejects(
      () => manager.callMcpTool(capability.id, "write", { value: "one" }),
      (error) => {
        assert.match(error.message, /MCP_CALL_TIMEOUT/);
        assert.match(error.message, /writeStatus=may_have_applied retryRule=re_read_first/);
        assert.equal(error.writeOutcome.writeStatus, "may_have_applied");
        assert.equal(error.writeOutcome.retryRule, "re_read_first");
        return true;
      },
    );
    assert.equal((await readLog()).filter((line) => line === "tools/call").length, 1);
    // The timed-out client was dropped and its discovery invalidated: a blind retry needs a fresh
    // listing, never an implicit second write.
    await assert.rejects(
      () => manager.callMcpTool(capability.id, "write", { value: "two" }),
      /MCP_DISCOVER_FIRST/,
    );
    assert.equal((await readLog()).filter((line) => line === "tools/call").length, 1);
  } finally {
    await manager.closeAll();
  }
});

test("concurrent discovery shares one handshake instead of spawning duplicate clients", async (t) => {
  const { capability, registry, readLog } = await hangingFixture(t, "normal");
  const manager = new McpClientManager(registry, { requestTimeoutMs: 1_000 });
  try {
    const [first, second] = await Promise.all([
      manager.listMcpTools(capability.id),
      manager.listMcpTools(capability.id),
    ]);
    assert.equal(first.servers[0].connection, "connected");
    assert.equal(second.servers[0].connection, "connected");
    assert.equal((await readLog()).filter((line) => line === "initialize").length, 1);
    assert.equal(manager.status().length, 1);
  } finally {
    await manager.closeAll();
  }
});

test("a hung MCP handshake is bounded by the connection timeout", async (t) => {
  const { capability, registry } = await hangingFixture(t, "handshake");
  const manager = new McpClientManager(registry, {
    requestTimeoutMs: 120,
    connectionTimeoutMs: 120,
  });
  try {
    const started = Date.now();
    const reply = await manager.listMcpTools(capability.id);
    assert.equal(reply.servers[0].connection, "unreachable");
    assert.ok(Date.now() - started < 2_000, "handshake deadline bounded the listing");
    assert.equal(manager.status().length, 0);
  } finally {
    await manager.closeAll();
  }
});
