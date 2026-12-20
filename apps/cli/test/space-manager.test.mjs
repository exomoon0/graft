import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  SpaceLockedError,
  SpaceManager,
  SpaceUsageError,
  SHARED_SPACE,
  spaceProfileName,
} from "../dist/space-manager.js";

function fakeProfiles() {
  const created = [];
  const ensured = [];
  const stopped = [];
  const removed = [];
  const entries = new Map();
  return {
    created,
    ensured,
    stopped,
    removed,
    entries,
    manager: {
      async create(name) {
        created.push(name);
        entries.set(name, { name, status: "stopped" });
        return { name, userDataDir: `/fake/${name}` };
      },
      async ensureRunning(name, options) {
        ensured.push({ name, options });
        entries.set(name, { name, status: "running", readiness: "control_ready" });
        return { name, status: "running", readiness: "control_ready", pid: 4321, port: 23000 };
      },
      async stop(name) {
        stopped.push(name);
        entries.set(name, { name, status: "stopped" });
        return { name, wasRunning: false, stopped: false };
      },
      async remove(name) {
        removed.push(name);
        entries.delete(name);
        return { name, removed: true, wasRunning: false, stopped: false };
      },
      async list() {
        return [...entries.values()];
      },
    },
  };
}

async function withSpace(run, options = {}) {
  const dataDir = await mkdtemp(join(tmpdir(), "graft-space-test-"));
  let now = 1_700_000_000_000;
  const alive = new Set([process.pid]);
  const profiles = options.profiles ?? fakeProfiles();
  const make = (overrides = {}) =>
    new SpaceManager({
      dataDir,
      profiles: profiles.manager,
      now: () => now,
      isAlive: (pid) => alive.has(pid),
      ...overrides,
    });
  const manager = make();
  try {
    await run({
      dataDir,
      manager,
      make,
      profiles,
      alive,
      advance: (ms) => {
        now += ms;
      },
      setNow: (value) => {
        now = value;
      },
      getNow: () => now,
    });
  } finally {
    manager.close();
    await rm(dataDir, { recursive: true, force: true });
  }
}

test("shared Space is the default and creates no duplicate Chrome profile", async () => {
  await withSpace(async ({ manager, profiles }) => {
    const listed = await manager.list();
    assert.equal(listed.length, 1);
    assert.equal(listed[0].name, SHARED_SPACE);
    assert.equal(listed[0].kind, "shared");
    assert.equal(listed[0].profile, undefined);
    const used = await manager.use();
    assert.equal(used.space.kind, "shared");
    assert.equal(used.browser, null);
    assert.equal(used.profile, null);
    assert.equal(used.session, "space-shared");
    assert.equal(used.lease.owner, `pid:${process.pid}`);
    assert.equal(profiles.created.length, 0);
    assert.equal(profiles.ensured.length, 0);
    const named = await manager.create("quiet");
    assert.equal(named.kind, "shared");
    assert.equal(named.profile, undefined);
    assert.equal(profiles.created.length, 0);
  });
});

test("isolated Space is automatic with --proxy or --isolated and binds a managed profile", async () => {
  await withSpace(async ({ manager, profiles }) => {
    const proxied = await manager.create("research", {
      proxyServer: "socks5://127.0.0.1:1080",
      timezone: "Asia/Kolkata",
      locale: "en_IN",
    });
    assert.equal(proxied.kind, "isolated");
    assert.equal(proxied.profile, "space-research");
    assert.equal(proxied.proxyServer, "socks5://127.0.0.1:1080");
    assert.equal(proxied.timezone, "Asia/Kolkata");
    assert.equal(proxied.locale, "en-IN");
    const viaAlias = await manager.create("alias", { proxy: "http://127.0.0.1:8080" });
    assert.equal(viaAlias.kind, "isolated");
    assert.equal(viaAlias.proxyServer, "http://127.0.0.1:8080");
    const plain = await manager.create("isolation", { isolated: true });
    assert.equal(plain.kind, "isolated");
    assert.equal(plain.profile, "space-isolation");
    assert.deepEqual(profiles.created, ["space-research", "space-alias", "space-isolation"]);
    const used = await manager.use("research");
    assert.equal(used.browser, "space-research");
    assert.equal(used.session, "space-research");
    assert.deepEqual(profiles.ensured[0], {
      name: "space-research",
      options: {
        proxyServer: "socks5://127.0.0.1:1080",
        timezone: "Asia/Kolkata",
        locale: "en-IN",
      },
    });
    assert.equal(used.profileEntry.readiness, "control_ready");
    assert.equal(spaceProfileName("a-very-long-space-name-12345678").length <= 32, true);
  });
});

test("shared Space lease is exclusive, renewed by owner/same owner, and released by stop", async () => {
  await withSpace(async ({ manager, advance, make }) => {
    const first = await manager.use("shared", {
      owner: "worker-a",
      session: "lane-a",
      ttlMs: 10_000,
      ownerPid: process.pid,
    });
    assert.equal(first.renewed, false);
    await assert.rejects(
      () => manager.use("shared", { owner: "worker-b", ownerPid: process.pid }),
      (error) => {
        assert.ok(error instanceof SpaceLockedError);
        assert.equal(error.code, "SPACE_LOCKED");
        assert.equal(error.holder, "worker-a");
        assert.equal(error.session, "lane-a");
        return true;
      },
    );
    advance(1000);
    const renewed = await manager.use("shared", {
      owner: "worker-a",
      session: "lane-a",
      ttlMs: 10_000,
      ownerPid: process.pid,
    });
    assert.equal(renewed.renewed, true);
    assert.equal(renewed.lease.token, first.lease.token);
    const stopped = await manager.stop("shared");
    assert.equal(stopped.lockCleared, true);
    assert.equal(stopped.released, true);
    const next = await manager.use("shared", { owner: "worker-b", ownerPid: process.pid });
    assert.equal(next.lease.owner, "worker-b");
    assert.equal(next.takeover, false);
    const list = await make().list();
    assert.equal(list[0].locked, true);
    assert.equal(list[0].lock.owner, "worker-b");
  });
});

test("heartbeat extends TTL, rejects stale tokens, and expiry allows clean takeover", async () => {
  await withSpace(async ({ manager, advance }) => {
    const lease = await manager.use("shared", {
      owner: "worker-a",
      ttlMs: 1000,
      ownerPid: process.pid,
    });
    advance(600);
    const beat = await manager.heartbeat("shared", { token: lease.lease.token, ttlMs: 1000 });
    assert.equal(beat.expiresAt, lease.lease.acquiredAt + 600 + 1000);
    advance(500);
    await assert.rejects(
      () => manager.use("shared", { owner: "worker-b", ownerPid: process.pid }),
      /SPACE_LOCKED/,
    );
    advance(600);
    await assert.rejects(
      () => manager.heartbeat("shared", { token: lease.lease.token, ttlMs: 1000 }),
      /SPACE_LEASE_EXPIRED/,
    );
    const taken = await manager.use("shared", { owner: "worker-b", ownerPid: process.pid });
    assert.equal(taken.takeover, true);
    assert.equal(taken.lease.owner, "worker-b");
    await assert.rejects(
      () => manager.release("shared", { token: lease.lease.token }),
      /SPACE_LEASE_LOST/,
    );
  });
});

test("a dead owner process is reclaimed before TTL as a crash takeover", async () => {
  await withSpace(async ({ manager, alive }) => {
    const deadPid = 987654;
    alive.add(deadPid);
    const first = await manager.use("shared", {
      owner: "crashed-worker",
      ttlMs: 60_000,
      ownerPid: deadPid,
    });
    assert.ok(first.lease.token);
    alive.delete(deadPid);
    const taken = await manager.use("shared", {
      owner: "next-worker",
      ttlMs: 60_000,
      ownerPid: process.pid,
    });
    assert.equal(taken.takeover, true);
    assert.equal(taken.lease.owner, "next-worker");
    assert.ok(alive.has(process.pid));
  });
});

test("isolated use release on launch failure and stop/remove delegate to ProfileManager", async () => {
  await withSpace(async ({ manager, profiles }) => {
    await manager.create("work", { isolated: true });
    const realEnsure = profiles.manager.ensureRunning.bind(profiles.manager);
    let failOnce = true;
    profiles.manager.ensureRunning = async (name, options) => {
      profiles.ensured.push({ name, options });
      if (failOnce) {
        failOnce = false;
        throw new Error("Chrome failed to start");
      }
      return realEnsure(name, options);
    };
    await assert.rejects(() => manager.use("work", { owner: "a" }), /Chrome failed to start/);
    const afterFailure = await manager.use("work", { owner: "b" });
    assert.equal(afterFailure.lease.owner, "b");

    const stopped = await manager.stop("work");
    assert.equal(stopped.stoppedProfile, true);
    assert.equal(stopped.lockCleared, true);
    assert.deepEqual(profiles.stopped, ["space-work"]);

    const removed = await manager.remove("work");
    assert.equal(removed.removed, true);
    assert.equal(removed.profileRemoved, true);
    assert.deepEqual(profiles.removed, ["space-work"]);
    assert.equal(await manager.get("work"), undefined);
  });
});

test("remove refuses live lease unless forced, keeps default shared Space, and validates names/proxy", async () => {
  await withSpace(async ({ manager, profiles }) => {
    await manager.create("team");
    assert.equal((await manager.get("team")).kind, "shared");
    await assert.rejects(() => manager.remove("shared"), /default Shared Space cannot be removed/);
    await manager.use("team", { owner: "a", ttlMs: 60_000, ownerPid: process.pid });
    await assert.rejects(() => manager.remove("team"), /SPACE_LOCKED/);
    const forced = await manager.remove("team", { force: true });
    assert.equal(forced.leaseCleared, true);
    await assert.rejects(() => manager.use("missing"), /No Space named missing/);
    await assert.rejects(
      () => manager.create("Bad Name"),
      (error) => error instanceof SpaceUsageError,
    );
    await assert.rejects(
      () => manager.create("both", { proxyServer: "http://a:1", proxyPacUrl: "https://b/x.pac" }),
      /cannot be used together/,
    );
    assert.deepEqual(profiles.created, []);
  });
});
