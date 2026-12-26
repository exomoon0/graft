/* global AbortController, AbortSignal */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { runRegisteredCli } from "../dist/cli-mcp-process.js";
import { CliCommandQueue } from "../dist/cli-mcp-bridge.js";

test("Pi CLI bridge reads explicit registrations and preserves argv boundaries", async (t) => {
  const { root, registryPath, bridgePath } = await prepareCliMcpBridgeCase1Stage1();
  const { child, responses } = await verifyCliMcpBridgeCase1Stage2(
    t,
    root,
    registryPath,
    bridgePath,
  );
  await verifyCliMcpBridgeCase1Stage3(child, responses);
});

async function prepareCliMcpBridgeCase1Stage1() {
  const root = await mkdtemp(join(tmpdir(), "graft-cli-bridge-"));
  const registryPath = join(root, "capabilities.json");
  const fixturePath = join(root, "fixture-cli.mjs");
  const bridgePath = fileURLToPath(new URL("../dist/cli-mcp-bridge.js", import.meta.url));
  await writeFile(
    fixturePath,
    `process.stdout.write(JSON.stringify(process.argv.slice(2)));\n`,
    "utf8",
  );
  await writeFile(
    registryPath,
    `${JSON.stringify({
      schemaVersion: 1,
      revision: 1,
      capabilities: [
        {
          id: "cap_fixture",
          kind: "cli",
          displayName: "Fixture CLI",
          description: "Test command.",
          configReference: "registry",
          credentialReference: null,
          relatedSkillIds: [],
          verification: { state: "needs_check", checkedAt: null, summary: null },
          launcher: { executable: process.execPath, workingDirectory: root },
        },
      ],
    })}\n`,
    "utf8",
  );
  return { root, registryPath, bridgePath };
}

async function verifyCliMcpBridgeCase1Stage2(t, root, registryPath, bridgePath) {
  const child = spawn(process.execPath, [bridgePath, "--registry", registryPath], {
    cwd: root,
    shell: false,
    windowsHide: true,
    stdio: ["pipe", "pipe", "pipe"],
  });
  const childClosed = new Promise((resolve) => child.once("close", resolve));
  const responses = new Map();
  const output = createInterface({ input: child.stdout, crlfDelay: Infinity });
  output.on("line", (line) => {
    const response = JSON.parse(line);
    const resolveResponse = responses.get(response.id);
    if (resolveResponse) {
      responses.delete(response.id);
      resolveResponse(response);
    }
  });
  t.after(async () => {
    child.stdin.end();
    const forceKill = setTimeout(() => child.kill(), 1_000);
    await childClosed;
    clearTimeout(forceKill);
    output.close();
    await rm(root, { recursive: true, force: true });
  });
  return { child, responses };
}

async function verifyCliMcpBridgeCase1Stage3(child, responses) {
  const request = (id, method, params = {}) =>
    new Promise((resolveResponse, reject) => {
      const timer = setTimeout(() => {
        responses.delete(id);
        reject(new Error(`MCP request '${method}' timed out.`));
      }, 5_000);
      responses.set(id, (response) => {
        clearTimeout(timer);
        resolveResponse(response);
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  const initialized = await request(1, "initialize", { protocolVersion: "2025-06-18" });
  assert.equal(initialized.result.serverInfo.name, "graft-cli");
  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
  const catalog = await request(2, "tools/call", {
    name: "cli_catalog",
    arguments: {},
  });
  assert.match(catalog.result.content[0].text, /cap_fixture/);
  assert.doesNotMatch(catalog.result.content[0].text, /cap_not_registered/);
  const execution = await request(3, "tools/call", {
    name: "cli_run",
    arguments: { capabilityId: "cap_fixture", args: ["fixture-cli.mjs", "two words"] },
  });
  const result = JSON.parse(execution.result.content[0].text);
  assert.equal(result.exitCode, 0);
  assert.deepEqual(JSON.parse(result.stdout), ["two words"]);
}

test("the CLI bridge speaks 2026-07-28 discover and _meta without breaking initialize", async (t) => {
  const { root, registryPath, bridgePath } = await prepareCliMcpBridgeCase1Stage1();
  const { child, responses } = await verifyCliMcpBridgeCase1Stage2(
    t,
    root,
    registryPath,
    bridgePath,
  );
  const send = (id, method, params = {}) =>
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
  const wait = (id, ms = 5000) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        responses.delete(id);
        reject(new Error(`MCP request ${id} timed out.`));
      }, ms);
      responses.set(id, (response) => {
        clearTimeout(timer);
        resolve(response);
      });
    });

  // A 2026-07-28 client probes with server/discover: no initialize needed.
  send(101, "server/discover", {});
  const discovered = (await wait(101)).result;
  assert.equal(discovered.resultType, "complete");
  assert.match(discovered.supportedVersions.join(","), /2026-07-28/);
  assert.equal(discovered._meta["io.modelcontextprotocol/serverInfo"].name, "graft-cli");

  const modern = { _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28" } };
  send(102, "tools/list", modern);
  const listed = (await wait(102)).result;
  assert.equal(listed.resultType, "complete", "modern list carries resultType");
  assert.equal(listed.ttlMs, 0);
  assert.equal(listed.cacheScope, "private");
  assert.ok(listed.tools.some((tool) => tool.name === "cli_run"));

  send(103, "tools/call", { ...modern, name: "cli_catalog", arguments: {} });
  const called = (await wait(103)).result;
  assert.equal(called.resultType, "complete", "modern call carries resultType");

  // An old client still initializes and gets the old shape (no resultType).
  send(1, "initialize", { protocolVersion: "2025-06-18" });
  const initialized = await wait(1);
  assert.equal(initialized.result.serverInfo.name, "graft-cli");
  send(104, "tools/list", {});
  const oldListed = (await wait(104)).result;
  assert.equal(oldListed.resultType, undefined, "older clients keep the old result shape");
});

test("notifications/cancelled aborts a running call and sends no reply", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "graft-cli-cancel-"));
  // A long-running CLI: cancellation must stop it, and no result may be written for the request.
  await writeFile(join(root, "sleep.mjs"), `setInterval(() => {}, 1000);\n`, "utf8");
  const registryPath = join(root, "capabilities.json");
  await writeFile(
    registryPath,
    `${JSON.stringify({
      schemaVersion: 1,
      revision: 1,
      capabilities: [
        {
          id: "cap_sleep",
          kind: "cli",
          displayName: "Sleep",
          description: "Long command.",
          configReference: "registry",
          credentialReference: null,
          relatedSkillIds: [],
          verification: { state: "needs_check", checkedAt: null, summary: null },
          launcher: { executable: process.execPath, workingDirectory: root },
        },
      ],
    })}\n`,
    "utf8",
  );
  const bridgePath = fileURLToPath(new URL("../dist/cli-mcp-bridge.js", import.meta.url));
  const child = spawn(process.execPath, [bridgePath, "--registry", registryPath], {
    cwd: root,
    shell: false,
    windowsHide: true,
    stdio: ["pipe", "pipe", "pipe"],
  });
  const childClosed = new Promise((resolve) => child.once("close", resolve));
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const seen = [];
  lines.on("line", (line) => seen.push(JSON.parse(line)));
  t.after(async () => {
    child.stdin.end();
    const forceKill = setTimeout(() => child.kill(), 1_000);
    await childClosed;
    clearTimeout(forceKill);
    lines.close();
    // Remove the folder only after the bridge (and its CLI) closed: Windows keeps a cwd busy.
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  child.stdin.write(
    `${JSON.stringify({
      jsonrpc: "2.0",
      id: 9,
      method: "tools/call",
      params: {
        _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28" },
        name: "cli_run",
        arguments: { capabilityId: "cap_sleep", args: ["sleep.mjs"] },
      },
    })}\n`,
  );
  // Give the CLI a moment to start, then cancel the request by its JSON-RPC id.
  await new Promise((resolve) => setTimeout(resolve, 200));
  child.stdin.write(
    `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 9 } })}\n`,
  );
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.ok(
    !seen.some((line) => line.id === 9),
    "a cancelled call gets no reply, so it is not replayed",
  );
});

const WORK_FIXTURE = `import { appendFileSync } from "node:fs";
const [log, label, delay] = process.argv.slice(2);
appendFileSync(log, "start:" + label + "\\n");
await new Promise((done) => setTimeout(done, Number(delay)));
appendFileSync(log, "finish:" + label + "\\n");
process.stdout.write(JSON.stringify({ label }));
`;

async function queueSetup(t) {
  const root = await mkdtemp(join(tmpdir(), "graft-cli-queue-"));
  const registryPath = join(root, "capabilities.json");
  const workPath = join(root, "work.mjs");
  const logPath = join(root, "log.txt");
  const bridgePath = fileURLToPath(new URL("../dist/cli-mcp-bridge.js", import.meta.url));
  await writeFile(workPath, WORK_FIXTURE, "utf8");
  await writeFile(
    registryPath,
    `${JSON.stringify({
      schemaVersion: 1,
      revision: 1,
      capabilities: [
        {
          id: "cap_work",
          kind: "cli",
          displayName: "Work CLI",
          description: "Queue fixture.",
          configReference: "registry",
          credentialReference: null,
          relatedSkillIds: [],
          verification: { state: "needs_check", checkedAt: null, summary: null },
          launcher: { executable: process.execPath, workingDirectory: root },
        },
      ],
    })}\n`,
    "utf8",
  );
  const child = spawn(process.execPath, [bridgePath, "--registry", registryPath], {
    cwd: root,
    shell: false,
    windowsHide: true,
    stdio: ["pipe", "pipe", "pipe"],
  });
  const childClosed = new Promise((resolve) => child.once("close", resolve));
  const messages = [];
  const output = createInterface({ input: child.stdout, crlfDelay: Infinity });
  output.on("line", (line) => messages.push(JSON.parse(line)));
  t.after(async () => {
    child.stdin.end();
    const forceKill = setTimeout(() => child.kill(), 1_500);
    await childClosed;
    clearTimeout(forceKill);
    output.close();
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  return { child, messages, logPath };
}

async function queueFixture(t) {
  const { child, messages, logPath } = await queueSetup(t);
  const send = (message) => child.stdin.write(`${JSON.stringify(message)}\n`);
  const callMessage = (id, label, delay) => ({
    jsonrpc: "2.0",
    id,
    method: "tools/call",
    params: {
      _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28" },
      name: "cli_run",
      arguments: { capabilityId: "cap_work", args: ["work.mjs", logPath, label, String(delay)] },
    },
  });
  const call = (id, label, delay, cancelImmediately = false) => {
    if (cancelImmediately)
      child.stdin.write(
        `${JSON.stringify(callMessage(id, label, delay))}\n${JSON.stringify({
          jsonrpc: "2.0",
          method: "notifications/cancelled",
          params: { requestId: id },
        })}\n`,
      );
    else send(callMessage(id, label, delay));
  };
  const status = (id) =>
    send({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: {
        _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28" },
        name: "cli_status",
        arguments: {},
      },
    });
  const log = async () => readFile(logPath, "utf8").catch(() => "");
  const waitLog = async (needle, timeoutMs = 10_000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if ((await log()).includes(needle)) return;
      await new Promise((done) => setTimeout(done, 5));
    }
    throw new Error(`Timed out waiting for log '${needle}': ${await log()}`);
  };
  const waitFor = async (predicate, label, timeoutMs = 5_000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (predicate()) return;
      await new Promise((done) => setTimeout(done, 10));
    }
    throw new Error(`Timed out waiting for ${label}`);
  };
  const waitMessage = (id, count = 1) =>
    waitFor(
      () => messages.filter((message) => message.id === id).length >= count,
      `message id ${id}`,
    );
  const payloadOf = (id, index = 0) => {
    const message = messages.filter((item) => item.id === id)[index];
    return JSON.parse(message.result.content[0].text);
  };
  return {
    child,
    send,
    call,
    status,
    log,
    waitLog,
    logPath,
    waitFor,
    waitMessage,
    payloadOf,
    messages,
  };
}
test("concurrent CLI calls queue FIFO instead of racing, and cli_status shows the queue", async (t) => {
  const fx = await queueFixture(t);
  fx.call(1, "one", 1_000);
  await fx.waitLog("start:one");
  fx.call(2, "two", 30);
  // Poll cli_status until the queued request has reached the queue (it reads the registry first).
  let snapshot;
  for (let attempt = 0; attempt < 20; attempt++) {
    const id = 300 + attempt;
    fx.status(id);
    await fx.waitMessage(id);
    snapshot = JSON.parse(fx.messages.find((message) => message.id === id).result.content[0].text);
    if (snapshot.queued.length) break;
    await new Promise((done) => setTimeout(done, 5));
  }
  assert.match(snapshot.active.label, /cli_run:cap_work/);
  assert.equal(snapshot.queued.length, 1);
  assert.equal(snapshot.queued[0].requestId, 2);
  await fx.waitMessage(1);
  await fx.waitMessage(2);
  assert.equal(fx.payloadOf(1).exitCode, 0);
  assert.equal(fx.payloadOf(2).exitCode, 0);
  assert.ok(fx.payloadOf(2).queueWaitMs > 0, "the second call reports its queue wait");
  const log = await fx.log();
  assert.ok(log.indexOf("start:one") < log.indexOf("finish:one"));
  assert.ok(log.indexOf("finish:one") < log.indexOf("start:two"));
  assert.ok(log.indexOf("start:two") < log.indexOf("finish:two"));
});

test("a queued CLI call can be cancelled without running or replying, and its id can be reused", async (t) => {
  const fx = await queueFixture(t);
  fx.call(10, "ten", 1_000);
  await fx.waitLog("start:ten");
  fx.call(11, "queued", 10);
  // Poll until the queued call has reached the queue before cancelling it.
  for (let attempt = 0; attempt < 20; attempt++) {
    const id = 120 + attempt;
    fx.status(id);
    await fx.waitMessage(id);
    const queued = JSON.parse(
      fx.messages.find((message) => message.id === id).result.content[0].text,
    ).queued.length;
    if (queued === 1) break;
    await new Promise((done) => setTimeout(done, 5));
  }
  fx.send({
    jsonrpc: "2.0",
    method: "notifications/cancelled",
    params: { requestId: 11 },
  });
  await new Promise((done) => setTimeout(done, 50));
  fx.status(13);
  await fx.waitMessage(13);
  const afterCancel = JSON.parse(
    fx.messages.find((message) => message.id === 13).result.content[0].text,
  );
  assert.equal(afterCancel.queued.length, 0);
  assert.equal(
    fx.messages.filter((message) => message.id === 11).length,
    0,
    "a cancelled call gets no reply",
  );
  // A stale cancel for an unknown id must not poison a later request that reuses that id.
  fx.send({
    jsonrpc: "2.0",
    method: "notifications/cancelled",
    params: { requestId: 77 },
  });
  fx.call(77, "stale", 10);
  fx.call(11, "reused", 10);
  await fx.waitMessage(77);
  await fx.waitMessage(11);
  assert.equal(fx.payloadOf(77).exitCode, 0);
  assert.equal(fx.payloadOf(11).exitCode, 0);
  assert.equal(fx.messages.filter((message) => message.id === 11).length, 1);
  const log = await fx.log();
  assert.doesNotMatch(log, /start:queued/);
  assert.match(log, /start:reused/);
  assert.match(log, /finish:reused/);
  await fx.waitMessage(10);
});

test("a duplicate in-flight request id is refused and a pre-cancelled call never spawns", async (t) => {
  const fx = await queueFixture(t);
  fx.call(20, "dup-one", 600);
  await fx.waitLog("start:dup-one");
  fx.call(20, "dup-two", 10);
  await fx.waitMessage(20, 2);
  const responses = fx.messages.filter((message) => message.id === 20);
  assert.equal(responses.filter((message) => message.error).length, 1);
  assert.match(responses.find((message) => message.error).error.message, /MCP_DUPLICATE_REQUEST/);
  assert.equal(responses.filter((message) => message.result).length, 1);
  assert.doesNotMatch(await fx.log(), /start:dup-two/);

  // Cancel lands while the request is still reading its registry: it must never spawn the CLI.
  fx.call(21, "ghost", 10, true);
  await new Promise((done) => setTimeout(done, 250));
  assert.equal(fx.messages.filter((message) => message.id === 21).length, 0);
  assert.doesNotMatch(await fx.log(), /start:ghost/);
  await fx.waitMessage(20, 2);
});

test("the bounded CLI queue exposes its state, rejects when full, and expires or cancels waiters", async () => {
  const queue = new CliCommandQueue({ maxQueue: 1, waitMs: 40 });
  const first = await queue.acquire(1, "first", new AbortController().signal);
  assert.deepEqual(queue.snapshot().active.label, "first");
  assert.equal(first.queueWaitMs, 0);

  const waitingController = new AbortController();
  const waiting = queue.acquire(2, "second", waitingController.signal);
  assert.equal(queue.snapshot().queued.length, 1);
  assert.equal(queue.snapshot().queued[0].requestId, 2);
  await assert.rejects(
    () => queue.acquire(3, "third", new AbortController().signal),
    /CLI_BRIDGE_QUEUE_FULL: active=first .*queued=1\/1/,
  );

  const waitStarted = Date.now();
  await assert.rejects(() => waiting, /CLI_BRIDGE_QUEUE_TIMEOUT: waited 40 ms behind first/);
  assert.ok(Date.now() - waitStarted < 1_000);
  assert.equal(queue.snapshot().queued.length, 0);

  const cancelController = new AbortController();
  const cancelled = queue.acquire(4, "fourth", cancelController.signal);
  cancelController.abort();
  await assert.rejects(
    () => cancelled,
    /MCP_REQUEST_CANCELLED: the queued CLI command was cancelled/,
  );
  assert.equal(queue.snapshot().queued.length, 0);

  const nextController = new AbortController();
  const next = queue.acquire(5, "fifth", nextController.signal);
  first.release();
  const lease = await next;
  assert.equal(lease.queueWaitMs >= 0, true);
  assert.equal(queue.snapshot().active.requestId, 5);
  lease.release();
  assert.equal(queue.snapshot().active, null);
});

test("a pre-aborted runRegisteredCli returns cancelled without spawning the command", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "graft-cli-abort-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const marker = join(root, "ran.txt");
  const script = join(root, "marker.mjs");
  await writeFile(
    script,
    `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(marker)}, "ran");\n`,
    "utf8",
  );
  const result = await runRegisteredCli({
    executable: process.execPath,
    args: [script],
    workingDirectory: root,
    timeoutMs: 1_000,
    signal: AbortSignal.abort(),
  });
  assert.equal(result.cancelled, true);
  assert.equal(result.timedOut, false);
  await assert.rejects(() => readFile(marker, "utf8"), /ENOENT/);
});

test("cancelling a running CLI command kills its tree and leaves no trailing write", async (t) => {
  const fx = await queueFixture(t);
  fx.call(30, "run-cancel", 1_000);
  await fx.waitLog("start:run-cancel");
  fx.send({
    jsonrpc: "2.0",
    method: "notifications/cancelled",
    params: { requestId: 30 },
  });
  await new Promise((done) => setTimeout(done, 1_400));
  assert.equal(fx.messages.filter((message) => message.id === 30).length, 0);
  assert.doesNotMatch(await fx.log(), /finish:run-cancel/);
});
