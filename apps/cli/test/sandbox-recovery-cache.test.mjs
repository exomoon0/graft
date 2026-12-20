// ASTRA queue features: the sandbox profile, sleep/Wi-Fi session recovery, and the ordinary
// HTTP cache. Chrome, sockets and clocks are fakes; the only real things are temp dirs, the
// cache file, and a loopback stub sender behind the auth proxy.
import assert from "node:assert/strict";
import { access, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parseArgs } from "browserkit/dist/args.js";
import { isSandboxName, runSandbox, sandboxProfileName } from "../dist/sandbox-cmd.js";
import { ProfileManager } from "../dist/profile-manager.js";
import {
  createHeartbeat,
  isWakeGap,
  nextBackoffMs,
  ReconnectingSocket,
} from "../dist/session-recovery.js";
import { cacheableResponse, cacheKeyFor, FileHttpCache, ttlMsFor } from "../dist/http-cache.js";
import { parseAllowlist, startAuthProxy } from "../dist/auth-proxy.js";

const args = (argv) => parseArgs(argv);

async function tempDir(t, prefix) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

// --- graft sandbox -------------------------------------------------------------

function fakeSandboxManager(behavior = {}) {
  const calls = [];
  let running = true;
  let launchedName = "sandbox-x";
  return {
    calls,
    setRunning(value) {
      running = value;
    },
    async create(name) {
      calls.push(["create", name]);
      return { name, userDataDir: `/tmp/${name}`, port: 21001, createdAt: 0, status: "stopped" };
    },
    async launch(name, options) {
      calls.push(["launch", name, options]);
      launchedName = name;
      return {
        name,
        userDataDir: `/tmp/${name}`,
        port: 21001,
        pid: 4242,
        createdAt: 0,
        status: "running",
      };
    },
    async list() {
      return running
        ? [
            {
              name: launchedName,
              userDataDir: `/tmp/${launchedName}`,
              port: 21001,
              pid: 4242,
              createdAt: 0,
              status: "running",
            },
          ]
        : [
            {
              name: launchedName,
              userDataDir: `/tmp/${launchedName}`,
              port: 21001,
              createdAt: 0,
              status: "stopped",
            },
          ];
    },
    async remove(name) {
      calls.push(["remove", name]);
      return { name, wasRunning: running, stopped: true, removed: true };
    },
    ...behavior,
  };
}

test("sandbox names are generated under the reserved prefix", () => {
  assert.match(sandboxProfileName("AbC123"), /^sandbox-abc123$/);
  assert.ok(isSandboxName("sandbox-0123abcd"));
  assert.ok(!isSandboxName("eval"));
  assert.ok(!isSandboxName(undefined));
});

test("runSandbox launches without the extension, then destroys the profile when Chrome exits", async () => {
  const manager = fakeSandboxManager();
  const io = { stdout: "", stderr: "" };
  let sleeps = 0;
  const code = await runSandbox(args(["https://example.com/x", "--json"]), {
    stdout: (text) => (io.stdout += text),
    stderr: (text) => (io.stderr += text),
    manager,
    nextName: () => "sandbox-deadbeef",
    sleep: async () => {
      if (++sleeps === 2) manager.setRunning(false);
    },
  });
  assert.equal(code, 0, io.stderr);
  const launch = manager.calls.find((call) => call[0] === "launch");
  assert.equal(
    launch[2].loadExtension,
    false,
    "no extension (and so no daily-session reach) in the sandbox",
  );
  assert.equal(launch[2].startUrl, "https://example.com/x");
  assert.deepEqual(JSON.parse(io.stdout), {
    sandbox: "sandbox-deadbeef",
    name: "sandbox-deadbeef",
    pid: 4242,
    port: 21001,
    userDataDir: "/tmp/sandbox-deadbeef",
    url: "https://example.com/x",
  });
  assert.deepEqual(manager.calls.at(-1), ["remove", "sandbox-deadbeef"]);
  assert.match(io.stderr, /Destroyed sandbox profile sandbox-deadbeef/);
});

test("runSandbox --ttl destroys even while Chrome stays open; stop refuses daily profiles", async () => {
  const manager = fakeSandboxManager();
  const io = { stdout: "", stderr: "" };
  let clock = 0;
  const code = await runSandbox(args(["--ttl", "5"]), {
    stdout: (text) => (io.stdout += text),
    stderr: (text) => (io.stderr += text),
    manager,
    nextName: () => "sandbox-ttl1",
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
  });
  assert.equal(code, 0, io.stderr);
  assert.deepEqual(manager.calls.at(-1), ["remove", "sandbox-ttl1"]);
  assert.match(io.stdout, /Sandbox sandbox-ttl1 open/);

  const refused = { stdout: "", stderr: "" };
  const refusedCode = await runSandbox(args(["stop", "eval"]), {
    stdout: (text) => (refused.stdout += text),
    stderr: (text) => (refused.stderr += text),
    manager: fakeSandboxManager(),
  });
  assert.equal(refusedCode, 2);
  assert.match(refused.stderr, /sandbox stop <sandbox-name>/);
});

test("ProfileManager: startUrl/loadExtension launch options and remove() deletes dir + state", async (t) => {
  const dir = await tempDir(t, "graft-sandbox-profile-");
  const spawned = [];
  const alive = new Set();
  let pid = 5000;
  let clock = 1_700_000_000_000;
  let nextGuardPid = 6000;
  let nextGuardPort = 45_000;
  const manager = new ProfileManager({
    dataDir: dir,
    spawnGuardProxy: async () => {
      const guardPid = nextGuardPid++;
      const guardPort = nextGuardPort++;
      return { pid: guardPid, port: guardPort, attachChrome() {} };
    },
    stopGuardProxy: async () => undefined,
    spawnChrome: (file, spawnArgs) => {
      const spawnedPid = pid++;
      alive.add(spawnedPid);
      spawned.push(spawnArgs);
      return { pid: spawnedPid, unref() {} };
    },
    isAlive: (candidate) => alive.has(candidate),
    killPid: (candidate, signal) => {
      if (signal === "SIGKILL") alive.delete(candidate);
    },
    probePort: async () => true,
    findChrome: async () => "/fake/chrome",
    extensionDir: async () => "/fake/extension",
    readInstanceId: async () => undefined,
    fetchJson: async () => ({}),
    gracefulClose: async () => false,
    sleep: async (ms) => {
      clock += ms;
    },
    now: () => clock,
  });
  const entry = await manager.launch("sandbox-test1", {
    startUrl: "https://example.com/",
    loadExtension: false,
  });
  assert.equal(entry.status, "running");
  assert.ok(
    spawned[0].includes("--user-data-dir=" + join(dir, "chrome-profiles", "sandbox-test1")),
  );
  assert.ok(spawned[0].includes("https://example.com/"));
  assert.ok(!spawned[0].some((arg) => arg.startsWith("--load-extension")), "extension skipped");

  await assert.rejects(
    manager.launch("sandbox-test2", { startUrl: "file:///etc/passwd" }),
    /--url must be http/,
  );

  const removed = await manager.remove("sandbox-test1");
  assert.equal(removed.removed, true);
  await assert.rejects(access(join(dir, "chrome-profiles", "sandbox-test1")));
  const state = JSON.parse(await readFile(join(dir, "profiles.json"), "utf8"));
  assert.equal(state.profiles["sandbox-test1"], undefined);
  // Only the failed second launch's created-but-never-started entry remains.
  assert.deepEqual(
    (await manager.list()).map((entry) => entry.name),
    ["sandbox-test2"],
  );
});

// --- sleep / Wi-Fi recovery ------------------------------------------------------

test("nextBackoffMs caps exponentially with injected jitter; isWakeGap spots a sleep", () => {
  const noJitter = { random: () => 0 };
  assert.equal(nextBackoffMs(0, noJitter), 500);
  assert.equal(nextBackoffMs(1, noJitter), 1_000);
  assert.equal(nextBackoffMs(10, noJitter), 15_000, "capped at maxMs/2 with zero jitter");
  assert.equal(nextBackoffMs(0, { random: () => 1 }), 1_000);
  assert.equal(nextBackoffMs(3, { baseMs: 100, maxMs: 250, random: () => 1 }), 250);
  assert.equal(isWakeGap(0, 5_000, 1_000), true);
  assert.equal(isWakeGap(0, 1_500, 1_000), false);
});

test("createHeartbeat fires onWake before the beat after a clock jump (fake scheduler)", () => {
  let clock = 0;
  let beatCallback;
  const events = [];
  const heartbeat = createHeartbeat({
    intervalMs: 1_000,
    now: () => clock,
    setIntervalFn: (callback) => {
      beatCallback = callback;
      return "timer";
    },
    clearIntervalFn: () => undefined,
    onHeartbeat: () => events.push("beat"),
    onWake: () => events.push("wake"),
  });
  beatCallback(); // on time: just a beat
  clock += 10_000; // the laptop slept through nine beats
  beatCallback();
  heartbeat.stop();
  beatCallback(); // stopped: nothing
  assert.deepEqual(events, ["beat", "wake", "beat"]);
  assert.equal(heartbeat.lastBeatAt(), 10_000);
});

class FakeSocket {
  constructor() {
    this.listeners = new Map();
    this.sent = [];
    this.closed = false;
  }
  on(event, listener) {
    const list = this.listeners.get(event) ?? [];
    list.push(listener);
    this.listeners.set(event, list);
    return this;
  }
  emit(event) {
    for (const listener of this.listeners.get(event) ?? []) listener();
  }
  send(data) {
    this.sent.push(data);
  }
  terminate() {
    this.close();
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    this.emit("close");
  }
  drop() {
    this.emit("error");
    this.close();
  }
}

test("ReconnectingSocket reconnects after a drop with backoff, and stops on abort (fake sockets)", async () => {
  const sockets = [];
  const reconnects = [];
  const sleeps = [];
  const controller = new globalThis.AbortController();
  const client = new ReconnectingSocket({
    connect: async () => {
      const socket = new FakeSocket();
      sockets.push(socket);
      return socket;
    },
    onSocket: (socket) => {
      if (sockets.length === 1) globalThis.queueMicrotask(() => socket.drop()); // Wi-Fi switch
      if (sockets.length === 2) controller.abort(); // user stops us on the second socket
    },
    onReconnect: (attempt, delayMs) => reconnects.push([attempt, delayMs]),
    signal: controller.signal,
    backoff: { baseMs: 1_000, maxMs: 30_000, random: () => 0 },
    sleep: async (ms) => {
      sleeps.push(ms);
    },
  });
  await client.start();
  assert.equal(sockets.length, 2, "one reconnect after the drop");
  assert.deepEqual(reconnects, [[1, 500]]);
  assert.deepEqual(sleeps, [500]);
  client.stop();
});

// --- ordinary HTTP cache -----------------------------------------------------------

test("cache policy: only clean 200s cache; max-age wins over the default TTL", () => {
  assert.equal(cacheableResponse(200, { "content-type": "application/json" }), true);
  assert.equal(cacheableResponse(500, {}), false);
  assert.equal(cacheableResponse(200, { "set-cookie": "s=1" }), false);
  assert.equal(cacheableResponse(200, { "cache-control": "no-store" }), false);
  assert.equal(cacheableResponse(200, { "cache-control": "private" }), false);
  assert.equal(ttlMsFor({ "cache-control": "max-age=7" }, 60_000), 7_000);
  assert.equal(ttlMsFor({}, 60_000), 60_000);
  assert.equal(cacheKeyFor("get", "https://a.test/x"), "GET https://a.test/x");
});

test("FileHttpCache: fresh hit, stale ETag entry, refresh, origin invalidation, eviction", async (t) => {
  const dir = await tempDir(t, "graft-http-cache-");
  let clock = 1_000_000;
  const cache = new FileHttpCache({
    filePath: join(dir, "cache.json"),
    now: () => clock,
    defaultTtlMs: 60_000,
    maxEntries: 2,
  });
  const entry = (url, body, extra = {}) => ({
    key: cacheKeyFor("GET", url),
    url,
    host: "a.test",
    status: 200,
    headers: { "content-type": "text/plain", ...(extra.headers ?? {}) },
    bodyBase64: Buffer.from(body).toString("base64"),
    ...(extra.etag ? { etag: extra.etag } : {}),
  });
  await cache.set(entry("https://a.test/1", "one", { etag: '"v1"' }));
  clock += 1_000;
  await cache.set(entry("https://a.test/2", "two"));
  assert.equal(cacheKeyFor("GET", "https://a.test/1") in {}, false);
  const fresh = await cache.getFresh(cacheKeyFor("GET", "https://a.test/1"));
  assert.equal(Buffer.from(fresh.bodyBase64, "base64").toString(), "one");

  clock += 120_000; // both entries stale now
  assert.equal(await cache.getFresh(cacheKeyFor("GET", "https://a.test/1")), undefined);
  const stale = await cache.getStale(cacheKeyFor("GET", "https://a.test/1"));
  assert.equal(stale.etag, '"v1"');
  await cache.refresh(cacheKeyFor("GET", "https://a.test/1"), { "cache-control": "max-age=30" });
  assert.ok(await cache.getFresh(cacheKeyFor("GET", "https://a.test/1")));

  // Eviction: adding a third entry drops the oldest (only /2 is besides the refreshed /1... the
  // refreshed /1 stored at the later clock, so /2 goes).
  await cache.set(entry("https://a.test/3", "three"));
  assert.equal(await cache.size(), 2);
  assert.equal(await cache.getStale(cacheKeyFor("GET", "https://a.test/2")), undefined);

  assert.equal(await cache.invalidateOrigin("https://a.test"), 2);
  assert.equal(await cache.size(), 0);
  assert.equal(await cache.invalidateOrigin("https://a.test"), 0);
});

test("auth proxy cache: miss -> hit -> ETag 304 revalidates -> write invalidates the origin", async (t) => {
  const dir = await tempDir(t, "graft-http-cache-proxy-");
  let clock = 2_000_000;
  const cache = new FileHttpCache({
    filePath: join(dir, "cache.json"),
    now: () => clock,
    defaultTtlMs: 60_000,
  });
  const calls = [];
  let version = 0;
  const send = async (request) => {
    calls.push(request);
    if (request.method !== "GET") return { status: 200, headers: {}, text: "written" };
    if (request.headers["if-none-match"] === '"v1"')
      return { status: 304, headers: { etag: '"v1"', "cache-control": "max-age=60" } };
    version++;
    return {
      status: 200,
      headers: { "content-type": "application/json", etag: '"v1"', "cache-control": "max-age=60" },
      text: JSON.stringify({ version }),
    };
  };
  const server = await startAuthProxy({
    allow: parseAllowlist("example.com"),
    allowWrite: true,
    send,
    authorize: async (token) => token === "good",
    port: 0,
    cache,
    // Cache entries are scoped by browser identity; this stub resolves one fixed account.
    browserIdentity: async () => ({
      identity: "cache-test-browser",
      clientInstanceId: "cache-test-browser",
    }),
  });
  t.after(() => server.close());
  const get = () =>
    fetch(`${server.url}/https://example.com/api`, { headers: { authorization: "Bearer good" } });

  const first = await get();
  assert.equal(first.headers.get("x-graft-cache"), "miss");
  assert.deepEqual(await first.json(), { version: 1 });
  const second = await get();
  assert.equal(second.headers.get("x-graft-cache"), "hit");
  assert.deepEqual(await second.json(), { version: 1 });
  assert.equal(calls.length, 1, "the repeat read never reached upstream");

  clock += 120_000; // stale: conditional request, upstream says 304
  const third = await get();
  assert.equal(third.headers.get("x-graft-cache"), "revalidated");
  assert.deepEqual(await third.json(), { version: 1 });
  assert.equal(calls.at(-1).headers["if-none-match"], '"v1"');

  const write = await fetch(`${server.url}/https://example.com/api`, {
    method: "POST",
    headers: { authorization: "Bearer good", "content-type": "application/json" },
    body: "{}",
  });
  assert.equal(write.status, 200);
  await write.text();
  const afterWrite = await get();
  assert.equal(afterWrite.headers.get("x-graft-cache"), "miss", "the write cleared the origin");
  assert.deepEqual(await afterWrite.json(), { version: 2 });
});
