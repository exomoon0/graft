import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import {
  AgentDispatcher,
  DispatcherError,
  DispatcherGuard,
  createGuardedFetch,
  networkFingerprint,
} from "../dist/dispatcher-guard.js";
function listening(server) {
  return new Promise((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(0, "127.0.0.1", () => {
      resolveListen(server.address().port);
    });
  });
}
function closeServer(server) {
  return new Promise((resolveClose) => {
    server.close(() => resolveClose());
  });
}
class FakeDispatcher {
  generation;
  closed = false;
  requests = 0;
  constructor(generation) {
    this.generation = generation;
  }
  async request() {
    this.requests += 1;
    throw new Error("fake dispatcher has no transport");
  }
  stats() {
    return {
      generation: this.generation,
      requests: this.requests,
      errors: 0,
      activeSockets: 0,
      createdAt: 0,
      closed: this.closed,
    };
  }
  async close() {
    this.closed = true;
  }
}
test("agent dispatcher performs a loopback request and reuses its pool", async () => {
  const server = createServer((request, response) => {
    response.writeHead(200, { "content-type": "text/plain", "x-path": request.url ?? "" });
    response.end(`ok ${request.method} ${request.url}`);
  });
  const port = await listening(server);
  const dispatcher = new AgentDispatcher(1, { maxSockets: 2 });
  try {
    const first = await dispatcher.request({ url: `http://127.0.0.1:${port}/a` });
    const second = await dispatcher.request({ url: `http://127.0.0.1:${port}/b`, method: "GET" });
    assert.equal(first.status, 200);
    assert.equal(first.body.toString(), "ok GET /a");
    assert.equal(second.body.toString(), "ok GET /b");
    assert.equal(first.headers["x-path"], "/a");
    assert.equal(dispatcher.stats().requests, 2);
    assert.equal(dispatcher.stats().closed, false);
  } finally {
    await dispatcher.close();
    await closeServer(server);
  }
  assert.equal(dispatcher.stats().closed, true);
});
test("agent dispatcher maps a stalled socket to a typed timeout", async () => {
  const sockets = new Set();
  const server = createServer(() => {
    // Intentionally never respond.
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
  });
  const port = await listening(server);
  const dispatcher = new AgentDispatcher(1);
  try {
    await assert.rejects(
      dispatcher.request({ url: `http://127.0.0.1:${port}/slow`, timeoutMs: 150 }),
      (error) => error instanceof DispatcherError && error.code === "DISPATCHER_TIMEOUT",
    );
  } finally {
    await dispatcher.close();
    for (const socket of sockets) socket.destroy();
    await closeServer(server);
  }
});
test("agent dispatcher enforces its response size cap", async () => {
  const server = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/plain" });
    response.end("x".repeat(4096));
  });
  const port = await listening(server);
  const dispatcher = new AgentDispatcher(1);
  try {
    await assert.rejects(
      dispatcher.request({ url: `http://127.0.0.1:${port}/big`, maxBodyBytes: 64 }),
      (error) => error instanceof DispatcherError && error.code === "DISPATCHER_BODY_LIMIT",
    );
  } finally {
    await dispatcher.close();
    await closeServer(server);
  }
});
test("network fingerprint is stable and ignores internal interfaces", () => {
  const fingerprint = networkFingerprint({
    eth0: [
      {
        address: "100.64.1.2",
        netmask: "255.255.255.0",
        family: "IPv4",
        mac: "aa:bb:cc:dd:ee:ff",
        internal: false,
        cidr: "100.64.1.2/24",
      },
      {
        address: "fe80::1",
        netmask: "ffff:ffff:ffff:ffff::",
        family: "IPv6",
        mac: "aa:bb:cc:dd:ee:ff",
        internal: true,
        cidr: "fe80::1/64",
        scopeid: 1,
      },
    ],
    lo: [
      {
        address: "127.0.0.1",
        netmask: "255.0.0.0",
        family: "IPv4",
        mac: "00:00:00:00:00:00",
        internal: true,
        cidr: "127.0.0.1/8",
      },
    ],
  });
  assert.equal(fingerprint, "eth0|IPv4|100.64.1.2|100.64.1.2/24");
  assert.equal(networkFingerprint({}), "");
});
test("guard resets after a wall-clock sleep jump and swaps the dispatcher", async () => {
  let now = 1_000_000;
  let monotonic = 5_000;
  const created = [];
  const events = [];
  const guard = new DispatcherGuard({
    clock: () => now,
    monotonic: () => monotonic,
    networkFingerprint: () => "stable",
    createDispatcher: (generation) => {
      const dispatcher = new FakeDispatcher(generation);
      created.push(dispatcher);
      return dispatcher;
    },
    onReset: (event) => events.push(event),
  });
  await guard.checkNow();
  assert.equal(guard.generationCount, 1);
  now += 65_000;
  monotonic += 1_000;
  const event = await guard.checkNow();
  assert.ok(event);
  assert.equal(event.reason, "sleep-jump");
  assert.equal(event.generation, 2);
  assert.equal(event.previousGeneration, 1);
  assert.equal(guard.generationCount, 2);
  assert.equal(created[0]?.closed, true);
  assert.equal(created[1]?.closed, false);
  assert.equal(events.length, 1);
  await guard.stop();
});
test("guard resets on NIC and proxy exit changes", async () => {
  let network = "a";
  let proxy = "exit-1";
  const reasons = [];
  const guard = new DispatcherGuard({
    clock: () => 1,
    monotonic: () => 1,
    networkFingerprint: () => network,
    proxyFingerprint: () => proxy,
    createDispatcher: (generation) => new FakeDispatcher(generation),
    onReset: (event) => reasons.push(event.reason),
  });
  await guard.checkNow();
  network = "b";
  let event = await guard.checkNow();
  assert.equal(event?.reason, "network-change");
  proxy = "exit-2";
  event = await guard.checkNow();
  assert.equal(event?.reason, "proxy-change");
  assert.deepEqual(reasons, ["network-change", "proxy-change"]);
  await guard.stop();
});
test("manual reset notifies subscribers and stop closes the pool", async () => {
  const created = [];
  const guard = new DispatcherGuard({
    networkFingerprint: () => "stable",
    createDispatcher: (generation) => {
      const dispatcher = new FakeDispatcher(generation);
      created.push(dispatcher);
      return dispatcher;
    },
  });
  let seen = null;
  const unsubscribe = guard.subscribe((event) => {
    seen = event;
  });
  const event = await guard.reset("manual", "test");
  assert.equal(event.reason, "manual");
  assert.equal(seen?.generation, 2);
  unsubscribe();
  await guard.reset("manual", "second");
  assert.equal(created[0]?.closed, true);
  assert.equal(created[1]?.closed, true);
  await guard.stop();
  assert.equal(created.at(-1)?.closed, true);
});
test("guarded fetch uses the current pool and returns a real Response", async () => {
  const server = createServer((request, response) => {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ method: request.method, path: request.url }));
  });
  const port = await listening(server);
  const guard = new DispatcherGuard({ networkFingerprint: () => "stable" });
  try {
    const guardedFetch = createGuardedFetch(guard);
    const response = await guardedFetch(`http://127.0.0.1:${port}/items`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { method: "POST", path: "/items" });
  } finally {
    await guard.stop();
    await closeServer(server);
  }
});
test("shared guarded fetch reuses one guard and stops cleanly", async () => {
  const { sharedGuardedFetch, sharedDispatcherGuard, stopSharedDispatcherGuard } =
    await import("../dist/dispatcher-guard.js");
  const server = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/plain" });
    response.end("shared ok");
  });
  const port = await listening(server);
  try {
    const first = sharedGuardedFetch();
    const second = sharedGuardedFetch();
    assert.equal(first, second);
    assert.equal(sharedDispatcherGuard(), sharedDispatcherGuard());
    const response = await first(`http://127.0.0.1:${port}/ping`);
    assert.equal(response.status, 200);
    assert.equal(await response.text(), "shared ok");
  } finally {
    await stopSharedDispatcherGuard();
    await closeServer(server);
  }
});

test("guarded fetch honours an abort signal", async () => {
  const sockets = new Set();
  const server = createServer(() => {
    // Intentionally never respond.
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
  });
  const port = await listening(server);
  const guard = new DispatcherGuard({ networkFingerprint: () => "stable" });
  try {
    const controller = new globalThis.AbortController();
    const pending = createGuardedFetch(guard)(`http://127.0.0.1:${port}/slow`, {
      signal: controller.signal,
    });
    setTimeout(() => controller.abort(), 50);
    await assert.rejects(
      pending,
      (error) => error instanceof DispatcherError || error instanceof Error,
    );
  } finally {
    await guard.stop();
    for (const socket of sockets) socket.destroy();
    await closeServer(server);
  }
});

test("guard records a failed fingerprint probe without crashing", async () => {
  const errors = [];
  const guard = new DispatcherGuard({
    clock: () => 1,
    monotonic: () => 1,
    networkFingerprint: () => {
      throw new Error("probe failed");
    },
    createDispatcher: (generation) => new FakeDispatcher(generation),
    onError: (error) => errors.push(error),
  });
  const event = await guard.checkNow();
  assert.equal(event, null);
  assert.equal(errors.length, 1);
  assert.match(errors[0]?.message ?? "", /probe failed/);
  await guard.stop();
});

test("sleep threshold is strictly over 30s and refreshes network baseline", async () => {
  let now = 1_000_000;
  let monotonic = 5_000;
  let network = "eth0";
  const reasons = [];
  const guard = new DispatcherGuard({
    clock: () => now,
    monotonic: () => monotonic,
    networkFingerprint: () => network,
    createDispatcher: (generation) => new FakeDispatcher(generation),
    onReset: (event) => reasons.push(event.reason),
  });
  await guard.checkNow();
  now += 30_000;
  assert.equal(await guard.checkNow(), null);
  now += 30_001;
  network = "eth1";
  const event = await guard.checkNow();
  assert.equal(event?.reason, "sleep-jump");
  assert.equal(await guard.checkNow(), null, "one wake is one reset, not a second network reset");
  assert.deepEqual(reasons, ["sleep-jump"]);
  await guard.stop();
});

test("reset awaits async listeners, contains errors, logs structured JSON, and reports status", async () => {
  const logs = [];
  const errors = [];
  const seen = [];
  const guard = new DispatcherGuard({
    clock: () => 42,
    monotonic: () => 7,
    networkFingerprint: () => "stable",
    createDispatcher: (generation) => new FakeDispatcher(generation),
    log: (line) => logs.push(line),
    onError: (error) => errors.push(error),
  });
  guard.subscribe(async (event) => {
    await new Promise((done) => setTimeout(done, 5));
    seen.push(event.generation);
  });
  guard.subscribe(() => {
    throw new Error("listener failed");
  });
  await guard.checkNow();
  const event = await guard.reset("manual", "test reset");
  assert.equal(event.generation, 2);
  assert.deepEqual(seen, [2]);
  assert.equal(errors.length, 1);
  assert.match(errors[0]?.message ?? "", /listener failed/);
  const line = JSON.parse(logs[0] ?? "{}");
  assert.equal(line.type, "wake-reset");
  assert.equal(line.reason, "manual");
  assert.equal(line.generation, 2);
  const status = guard.status();
  assert.equal(status.generation, 2);
  assert.equal(status.checks, 1);
  assert.equal(status.resets, 1);
  assert.equal(status.lastCheckAt, 42);
  assert.equal(status.lastReset?.reason, "manual");
  assert.equal(status.running, false);
  assert.equal(status.dispatcher.generation, 2);
  await guard.stop();
});
