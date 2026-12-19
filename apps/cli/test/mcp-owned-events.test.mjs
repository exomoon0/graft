import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { appendEventLog } from "@graft/location";
import { serveMcpHttp } from "../dist/mcp-http.js";
import { startMcpServer } from "../dist/mcp.js";

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), "graft-mcp-owned-events-"));
  const before = process.env.GRAFT_DATA_DIR;
  const beforePoll = process.env.GRAFT_EVENTS_POLL_MS;
  process.env.GRAFT_DATA_DIR = directory;
  process.env.GRAFT_EVENTS_POLL_MS = "10000"; // push should be filesystem-driven, not polling
  let aliceActive = true;
  let endpoint;
  const session = await startMcpServer({ surface: "full", dataDir: directory }, (message) =>
    endpoint.broadcast(message),
  );
  endpoint = await serveMcpHttp({
    host: "127.0.0.1",
    port: 0,
    verify: async (value) =>
      value === "alice" && aliceActive ? "alice" : value === "bob" ? "bob" : undefined,
    receive: (message, send, _client, caller) => session.receive(message, send, caller),
  });
  const abort = new globalThis.AbortController();
  t.after(async () => {
    abort.abort();
    await endpoint.close();
    await session.close();
    if (before === undefined) delete process.env.GRAFT_DATA_DIR;
    else process.env.GRAFT_DATA_DIR = before;
    if (beforePoll === undefined) delete process.env.GRAFT_EVENTS_POLL_MS;
    else process.env.GRAFT_EVENTS_POLL_MS = beforePoll;
    await rm(directory, { recursive: true, force: true });
  });
  let serial = 0;
  const headers = (token, sessionId) => ({
    authorization: "Bearer " + token,
    ...(sessionId ? { "mcp-session-id": sessionId } : {}),
  });
  const post = async (token, sessionId, method, params = {}) => {
    const response = await fetch(endpoint.url, {
      method: "POST",
      headers: { ...headers(token, sessionId), "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++serial, method, params }),
    });
    return { response, json: await response.json() };
  };
  const init = async (name) => {
    const { response } = await post(name, null, "initialize", { protocolVersion: "2025-06-18" });
    assert.equal(response.status, 200);
    const id = response.headers.get("mcp-session-id");
    assert.ok(id);
    return id;
  };
  return {
    directory,
    post,
    init,
    open: (token, id) => openReader(endpoint, abort.signal, headers, token, id),
    expire: () => {
      aliceActive = false;
    },
  };
}

async function openReader(endpoint, signal, headers, token, id) {
  const response = await fetch(endpoint.url, { headers: headers(token, id), signal });
  assert.equal(response.status, 200);
  const reader = response.body.getReader();
  assert.match(Buffer.from((await reader.read()).value).toString(), /: open/);
  return reader;
}

test("Streamable HTTP pushes scoped watcher and verified handoff events, then rechecks expiry", async (t) => {
  const { directory, post, init, open, expire } = await fixture(t);
  const alice = await init("alice");
  const bob = await init("bob");
  const reader = await open("alice", alice);
  const sub = async (token, id, name) => {
    const { json } = await post(token, id, "events/subscribe", { name });
    assert.ok(json.result?.subscriptionId, JSON.stringify(json));
    return json.result.subscriptionId;
  };
  const watcher = await sub("alice", alice, "graft/watcher.fired");
  const handoff = await sub("alice", alice, "graft/handoff.completed");
  const foreign = await post("bob", bob, "events/poll", { subscriptionId: watcher });
  assert.match(foreign.json.error.message, /Unknown subscriptionId/);
  const record = (kind, person, routineId) =>
    appendEventLog(directory, {
      kind,
      ownerPrincipal: "mcp:http:client:" + person,
      routineId,
      site: "example.test",
      title: routineId,
      value: { count: 2, password: "never-emit-plaintext" },
      firedAt: new Date().toISOString(),
    });
  const bounded = (promise) =>
    Promise.race([
      promise,
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error("push timed out")), 4000).unref(),
      ),
    ]);
  await record("watcher", "bob", "foreign");
  await record("watcher", "alice", "own");
  await record("handoff-completed", "alice", "verified-sign-in");
  let wire = "";
  while (!wire.includes("verified-sign-in"))
    wire += Buffer.from((await bounded(reader.read())).value).toString();
  assert.match(wire, new RegExp(watcher));
  assert.match(wire, new RegExp(handoff));
  assert.doesNotMatch(wire, /never-emit-plaintext|foreign|ownerPrincipal/);
  const isolated = await post("bob", bob, "events/poll", {
    name: "graft/watcher.fired",
    cursor: "0",
  });
  assert.deepEqual(
    isolated.json.result.events.map((item) => item.data.routineId),
    ["foreign"],
  );
  expire();
  await record("watcher", "alice", "after-expiry");
  assert.equal(
    (await bounded(reader.read())).done,
    true,
    "an expired stream gets no further payload",
  );
  assert.equal(
    (await post("alice", alice, "events/poll", { subscriptionId: watcher })).response.status,
    401,
  );
});
