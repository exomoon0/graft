// Explicit --browser identity end to end for mapped execution: two isolated fixture profiles
// returning different records from the same operation (MCP mapped-read, SQL sync, stream --op),
// a disconnect between authorization and execution refusing without running anything, and the
// scheduled-watcher create payload carrying its pinned browser. Pure node: fake connected
// browsers and fake mapped calls, temp SQLite shelf; no browser ever launches here.
/* global AbortController */
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { grantMappedRead } from "@graft/location";
import { parseArgs } from "browserkit/dist/args.js";
import { mappedReadCall, mappedReadToolName } from "../dist/mcp-mapped.js";
import { callMappedOperation, resolveMappedBrowser } from "../dist/mapped-call.js";
import { runSql } from "../dist/sql-cmd.js";
import { queryRows } from "../dist/sql-store.js";
import { runStream } from "../dist/stream-cmd.js";
import { graftCommands } from "../dist/commands.js";

const PROFILE_A = { clientInstanceId: "11111111-aaaa-4111-8111-111111111111", name: "profile-a" };
const PROFILE_B = { clientInstanceId: "22222222-bbbb-4222-8222-222222222222", name: "profile-b" };
const CONNECTED = [PROFILE_A, PROFILE_B];

const BOUNDS = {
  allowedKeys: ["orderId"],
  params: { orderId: { type: "string", maxLength: 16 } },
};
const TOOL = mappedReadToolName("shop.example.com", "orderStatus");

async function tempDir(t, prefix = "graft-browser-identity-") {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function seedGrant(dir) {
  await grantMappedRead(
    {
      user: "agent1",
      site: "shop.example.com",
      operation: "orderStatus",
      effect: "read",
      paramBounds: BOUNDS,
    },
    dir,
  );
}

function mappedDeps(dir, overrides = {}) {
  const calls = [];
  const deps = {
    dataDir: dir,
    trustedPrincipal: "agent1",
    effectOf: async () => "read",
    runOperation: async (site, operation, params, browser) => {
      calls.push({ site, operation, params, browser });
      // Two isolated profiles, same op, different records — keyed by the resolved identity.
      return { profile: browser?.name, identity: browser?.identity };
    },
    ...overrides,
  };
  return { calls, deps };
}

test("mapped-read: the resolved identity flows to execution and two profiles return different records", async (t) => {
  const dir = await tempDir(t);
  await seedGrant(dir);
  for (const [name, profile] of [
    ["profile-a", PROFILE_A],
    ["profile-b", PROFILE_B],
  ]) {
    const { calls, deps } = mappedDeps(dir, {
      browser: name,
      connectedBrowsers: async () => CONNECTED,
    });
    const result = await mappedReadCall(TOOL, { orderId: "A-1" }, deps);
    assert.equal(result.isError, false, result.content[0].text);
    const record = JSON.parse(result.content[0].text);
    assert.equal(record.profile, name);
    assert.equal(record.identity, profile.clientInstanceId);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].browser.identity, profile.clientInstanceId);
    assert.equal(calls[0].browser.name, name);
  }
});

test("mapped-read: a disconnect between the grant check and execution refuses without running", async (t) => {
  const dir = await tempDir(t);
  await seedGrant(dir);
  let lookups = 0;
  const { calls, deps } = mappedDeps(dir, {
    browser: "profile-b",
    connectedBrowsers: async () => {
      lookups += 1;
      // First gate: both profiles connected. By execution time, profile-b is gone.
      return lookups === 1 ? CONNECTED : [PROFILE_A];
    },
  });
  const result = await mappedReadCall(TOOL, { orderId: "A-1" }, deps);
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /BROWSER_UNAVAILABLE/);
  assert.deepEqual(calls, [], "nothing ran in another profile after the disconnect");
});

test("mapped-read: an unknown --browser refuses before execution", async (t) => {
  const dir = await tempDir(t);
  await seedGrant(dir);
  const { calls, deps } = mappedDeps(dir, {
    browser: "profile-z",
    connectedBrowsers: async () => CONNECTED,
  });
  const result = await mappedReadCall(TOOL, { orderId: "A-1" }, deps);
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /BROWSER_UNAVAILABLE/);
  assert.deepEqual(calls, []);
});

test("sql sync: --browser scopes the sync to that profile's records (per-profile shelves differ)", async (t) => {
  const db = join(await tempDir(t), "web.sqlite");
  const seen = [];
  const deps = {
    stdout: () => undefined,
    stderr: () => undefined,
    listReadOperations: async () => ["listOrders"],
    assertReadOperation: async () => undefined,
    browser: "profile-b",
    connectedBrowsers: async () => CONNECTED,
    callOperation: async (site, operation, params, options) => {
      seen.push(options?.resolvedBrowser);
      return [{ id: 1, owner: options?.resolvedBrowser?.name }];
    },
  };
  const code = await runSql(parseArgs(["sync", "shop.test", "--db", db]), deps);
  assert.equal(code, 0);
  assert.equal(seen[0].identity, PROFILE_B.clientInstanceId);
  assert.deepEqual(queryRows(db, "SELECT owner FROM shop_test_list_orders"), [
    { owner: "profile-b" },
  ]);
});

test("sql sync: a named browser that cannot be established refuses before any call", async (t) => {
  const db = join(await tempDir(t), "web.sqlite");
  let called = 0;
  const deps = {
    stdout: () => undefined,
    stderr: () => undefined,
    listReadOperations: async () => ["listOrders"],
    assertReadOperation: async () => undefined,
    connectedBrowsers: async () => [PROFILE_A],
    callOperation: async () => {
      called += 1;
      return [];
    },
  };
  const code = await runSql(
    parseArgs(["sync", "shop.test", "--db", db, "--browser", "profile-b"]),
    deps,
  );
  assert.equal(code, 1);
  assert.equal(called, 0, "the sync never ran in the wrong profile");
});

test("stream --op: polls run scoped to the named profile and a mid-stream disconnect stops it", async () => {
  // Happy path scoped to profile-a.
  {
    const controller = new AbortController();
    const io = { stdout: "", stderr: "" };
    let polls = 0;
    const code = await runStream(
      parseArgs(["shop.test", "--op", "listOrders", "--browser", "profile-a"]),
      {
        stdout: (text) => (io.stdout += text),
        stderr: (text) => (io.stderr += text),
        signal: controller.signal,
        sleep: async () => undefined,
        now: () => Date.parse("2026-01-02T03:04:05.000Z"),
        assertReadOperation: async () => undefined,
        connectedBrowsers: async () => CONNECTED,
        callOperation: async (site, operation, params, options) => {
          polls += 1;
          if (polls >= 2) controller.abort();
          return [{ id: polls, profile: options?.resolvedBrowser?.name }];
        },
      },
    );
    assert.equal(code, 0, io.stderr);
    const lines = io.stdout
      .trimEnd()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    assert.ok(lines.length >= 1 && lines.every((line) => line.data.profile === "profile-a"));
  }
  // Disconnect between the auth gate and the first poll: nothing is emitted or called.
  {
    const controller = new AbortController();
    const io = { stdout: "", stderr: "" };
    let lookups = 0;
    let called = 0;
    const code = await runStream(
      parseArgs(["shop.test", "--op", "listOrders", "--browser", "profile-a"]),
      {
        stdout: (text) => (io.stdout += text),
        stderr: (text) => (io.stderr += text),
        signal: controller.signal,
        sleep: async () => undefined,
        now: () => Date.parse("2026-01-02T03:04:05.000Z"),
        assertReadOperation: async () => undefined,
        connectedBrowsers: async () => {
          lookups += 1;
          return lookups === 1 ? CONNECTED : [];
        },
        callOperation: async () => {
          called += 1;
          return [];
        },
      },
    );
    assert.equal(code, 1);
    assert.equal(called, 0, "no poll ran after the disconnect");
    assert.equal(io.stdout, "");
  }
});

test("mapped call: a --browser whose identity cannot be established refuses before loading the site API", async () => {
  await assert.rejects(
    () => resolveMappedBrowser({ browser: "profile-a" }),
    /identity cannot be established/,
  );
  await assert.rejects(
    () => callMappedOperation("shop.example.com", "orderStatus", {}, { browser: "profile-a" }),
    /identity cannot be established/,
  );
});

test("scheduled watcher create: the pinned --browser flows into the routine payload", async () => {
  const sent = [];
  const fakeClient = {
    tool: async (request) => {
      sent.push(request);
      return { content: [{ text: JSON.stringify({ routineId: "r-1", title: "Watch" }) }] };
    },
  };
  const host = { connect: async () => fakeClient };
  const commands = graftCommands(host);
  const automation = commands.find((command) => command.name === "automation");
  assert.ok(automation, "automation command exists");
  const out = [];
  const originalWrite = process.stdout.write.bind(process.stdout);
  process.stdout.write = (chunk) => {
    out.push(String(chunk));
    return true;
  };
  try {
    const code = await automation.run(
      parseArgs([
        "create",
        "watch the price",
        "--check",
        "return true",
        "--browser",
        "profile-b",
        "--json",
      ]),
    );
    assert.equal(code, 0);
  } finally {
    process.stdout.write = originalWrite;
  }
  assert.equal(sent.length, 1);
  assert.equal(sent[0].tool, "routine");
  assert.equal(sent[0].arguments.browser, "profile-b", "the watcher is pinned to profile-b");
});
