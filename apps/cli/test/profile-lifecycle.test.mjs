// Managed-profile lifecycle safety: remove() fails closed when stop fails, only the
// managed folder for the name is ever touched (no traversal/symlink/user-owned paths),
// pid ownership is verified before anything is signalled, lifecycle operations serialize
// per profile, and ensureRunning() reuses/restarts quietly (zero focus calls). All Chrome,
// pid and clock behaviour is faked; the only real things are temp dirs and state files.
import assert from "node:assert/strict";
import { access, mkdir, readFile, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ProfileManager } from "../dist/profile-manager.js";

const INSTANCE_ID = "123e4567-e89b-42d3-a456-426614174000";

function fakeChrome(overrides = {}) {
  const alive = new Set();
  const killed = [];
  const spawned = [];
  const fetchUrls = [];
  let nextPid = 4000;
  let nextGuardPid = 6000;
  let nextGuardPort = 45_000;
  let clock = 1_700_000_000_000;
  const state = {
    killKills: true, // SIGKILL removes the pid unless a test flips this off
    startedAt: new Map(),
    ready: true, // the /json/version readiness answer (after launch)
    launching: false, // while true, readiness always answers (waitForChrome)
    gracefulGate: null, // optional promise gracefulClose waits on (concurrency tests)
    extensionConnected: true, // the extension's service worker answers with an instance id
    controlReady: undefined, // optional daemon control-channel check result
    ...overrides,
  };
  const deps = (dataDir) => ({
    dataDir,
    spawnGuardProxy: async () => {
      const pid = nextGuardPid++;
      const port = nextGuardPort++;
      return { pid, port, attachChrome() {} };
    },
    stopGuardProxy: async () => undefined,
    spawnChrome: (file, args) => {
      const pid = nextPid++;
      alive.add(pid);
      spawned.push({ file, args, pid });
      return { pid, unref() {} };
    },
    isAlive: (pid) => alive.has(pid),
    killPid: (pid, signal) => {
      killed.push({ pid, signal });
      if (signal === "SIGKILL" && state.killKills) alive.delete(pid);
    },
    probePort: async () => true,
    findChrome: async () => "/fake/chrome",
    extensionDir: async () => "/fake/extension",
    readInstanceId: async () => (state.extensionConnected ? INSTANCE_ID : undefined),
    controlReady: async () => state.controlReady === true,
    fetchJson: async (url) => {
      fetchUrls.push(url);
      if (url.includes("/json/version") && !state.launching && !state.ready)
        throw new Error("ECONNREFUSED");
      return { webSocketDebuggerUrl: "ws://127.0.0.1/x" };
    },
    gracefulClose: async () => {
      if (state.gracefulGate) await state.gracefulGate;
      return false;
    },
    startedAtOfPid: (pid) => state.startedAt.get(pid),
    sleep: async (ms) => {
      clock += ms;
    },
    now: () => clock,
  });
  // Launch must pass waitForChrome even when a test later marks the profile unready.
  const launch = async (manager, name, options) => {
    state.launching = true;
    try {
      return await manager.launch(name, options);
    } finally {
      state.launching = false;
    }
  };
  return { alive, killed, spawned, fetchUrls, state, deps, launch };
}

async function withManager(run, overrides) {
  const { mkdtemp } = await import("node:fs/promises");
  const dir = await mkdtemp(join(tmpdir(), "graft-profile-lifecycle-"));
  const fake = fakeChrome(overrides);
  const manager = new ProfileManager(fake.deps(dir));
  try {
    await run({ dir, manager, ...fake });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const readState = async (dir) => JSON.parse(await readFile(join(dir, "profiles.json"), "utf8"));

test("remove fails closed when stop fails: folder, state entry and pidfile are retained", async () => {
  await withManager(async ({ dir, manager, state, launch }) => {
    state.killKills = false; // Chrome ignores SIGTERM and SIGKILL (unkillable fake)
    const entry = await launch(manager, "eval");
    await assert.rejects(() => manager.remove("eval"), /still running after stop/);
    await access(entry.userDataDir); // folder retained
    await access(join(entry.userDataDir, "graft-chrome.pid")); // pidfile retained
    const after = (await readState(dir)).profiles.eval;
    assert.equal(after.pid, entry.pid, "state still records the running pid");
    assert.equal(after.name, "eval");
  });
});

test("stop reports stopped:false and keeps the pid in state when the process survives", async () => {
  await withManager(async ({ dir, manager, state, launch }) => {
    state.killKills = false;
    const entry = await launch(manager, "eval");
    const result = await manager.stop("eval", 0);
    assert.deepEqual(result, { name: "eval", wasRunning: true, stopped: false });
    assert.equal((await readState(dir)).profiles.eval.pid, entry.pid);
  });
});

test("ownership: a pid whose start time no longer matches is never signalled", async () => {
  await withManager(async ({ dir, manager, killed, state, launch }) => {
    state.startedAt.set(4000, 111); // the first fake pid's start time, recorded at launch
    const entry = await launch(manager, "eval");
    assert.equal(entry.pid, 4000);
    state.startedAt.set(entry.pid, 999); // pid reused by another process since launch
    await assert.rejects(() => manager.stop("eval", 0), /could not be verified/);
    assert.deepEqual(killed, [], "nothing was signalled");
    assert.equal((await readState(dir)).profiles.eval.pid, entry.pid, "state retained");
    await access(entry.userDataDir);
  });
});

test("ownership: a pidfile that disagrees with state refuses stop and remove", async () => {
  await withManager(async ({ dir, manager, alive, killed, launch }) => {
    const entry = await launch(manager, "eval");
    alive.add(7777);
    await writeFile(join(entry.userDataDir, "graft-chrome.pid"), "7777\n");
    await assert.rejects(() => manager.stop("eval", 0), /pidfile says 7777/);
    await assert.rejects(() => manager.remove("eval"), /could not be verified/);
    assert.equal(
      killed.some((call) => call.pid === 7777),
      false,
    );
    assert.equal((await readState(dir)).profiles.eval.pid, entry.pid);
    await access(entry.userDataDir);
  });
});

test("remove refuses a profile whose folder points outside the managed root (user-owned)", async () => {
  await withManager(async ({ dir, manager, launch }) => {
    const entry = await launch(manager, "eval");
    await manager.stop("eval", 0).catch(() => undefined);
    // Re-point the state entry at a "user-owned" folder with a marker file in it.
    const userDir = join(dir, "user-owned");
    await mkdir(userDir, { recursive: true });
    await writeFile(join(userDir, "keep-me.txt"), "mine");
    const state = await readState(dir);
    state.profiles.eval = { ...state.profiles.eval, userDataDir: userDir, pid: undefined };
    await writeFile(join(dir, "profiles.json"), JSON.stringify(state));
    await assert.rejects(() => manager.remove("eval"), /not a Graft-managed profile/);
    assert.equal(await readFile(join(userDir, "keep-me.txt"), "utf8"), "mine");
    assert.ok((await readState(dir)).profiles.eval, "state entry retained");
    assert.ok(entry.userDataDir.length > 0);
  });
});

test("remove refuses a symlinked profile folder instead of deleting through the link", async () => {
  await withManager(async ({ dir, manager, launch }) => {
    const entry = await launch(manager, "eval");
    await manager.stop("eval", 0);
    const target = join(dir, "elsewhere");
    await mkdir(target, { recursive: true });
    await writeFile(join(target, "keep-me.txt"), "mine");
    await rm(entry.userDataDir, { recursive: true, force: true });
    await symlink(target, entry.userDataDir);
    await assert.rejects(() => manager.remove("eval"), /symlink/);
    assert.equal(await readFile(join(target, "keep-me.txt"), "utf8"), "mine");
    assert.ok((await readState(dir)).profiles.eval, "state entry retained");
  });
});

test("concurrent remove + launch serialize: launch runs after remove, nothing races", async () => {
  await withManager(async ({ dir, manager, spawned, state, launch }) => {
    const first = await launch(manager, "eval");
    let releaseGate;
    state.gracefulGate = new Promise((done) => {
      releaseGate = done;
    });
    const removing = manager.remove("eval");
    const launching = manager.launch("eval", { headless: true });
    releaseGate();
    const [removed, relaunched] = await Promise.all([removing, launching]);
    assert.equal(removed.removed, true);
    assert.equal(spawned.length, 2, "launch spawned a fresh Chrome after remove finished");
    assert.notEqual(relaunched.pid, first.pid);
    const stateNow = await readState(dir);
    assert.equal(stateNow.profiles.eval.pid, relaunched.pid, "final state is the new launch");
    await access(relaunched.userDataDir);
    await assert.rejects(access(join(dir, "chrome-profiles", "eval.lock")), "lock released");
  });
});

test("concurrent remove (failed stop) + launch: no delete, launch reuses the survivor", async () => {
  await withManager(async ({ dir, manager, spawned, state, launch }) => {
    state.killKills = false;
    const first = await launch(manager, "eval");
    let releaseGate;
    state.gracefulGate = new Promise((done) => {
      releaseGate = done;
    });
    const removing = manager.remove("eval");
    const launching = manager.launch("eval", { headless: true });
    releaseGate();
    await assert.rejects(removing, /still running after stop/);
    const reused = await launching;
    assert.equal(reused.reused, true);
    assert.equal(reused.pid, first.pid);
    assert.equal(spawned.length, 1, "no second Chrome was launched");
    await access(first.userDataDir);
    assert.equal((await readState(dir)).profiles.eval.pid, first.pid);
  });
});

test("a lifecycle lock held by a live other process makes remove busy, changing nothing", async () => {
  await withManager(async ({ dir, manager, launch }) => {
    const entry = await launch(manager, "eval");
    const lockPath = join(dir, "chrome-profiles", "eval.lock");
    await writeFile(lockPath, `${process.pid}:other-holder\n`);
    let busyNow = 1_700_000_000_000;
    const busy = new ProfileManager({
      dataDir: dir,
      lockTimeoutMs: 200,
      spawnChrome: () => ({ pid: 1, unref() {} }),
      isAlive: () => true,
      killPid: () => undefined,
      probePort: async () => true,
      findChrome: async () => "/fake/chrome",
      extensionDir: async () => undefined,
      readInstanceId: async () => undefined,
      fetchJson: async () => ({}),
      gracefulClose: async () => false,
      sleep: async (ms) => {
        busyNow += ms;
      },
      now: () => busyNow,
    });
    await assert.rejects(() => busy.remove("eval"), /busy/);
    await access(entry.userDataDir);
    assert.equal((await readState(dir)).profiles.eval.pid, entry.pid);
    assert.match(await readFile(lockPath, "utf8"), /other-holder/, "foreign lock untouched");
  });
});

test("ensureRunning reuses a ready profile with zero focus calls", async () => {
  await withManager(async ({ manager, spawned, fetchUrls, launch }) => {
    const first = await launch(manager, "eval", { headless: true });
    fetchUrls.length = 0;
    const entry = await manager.ensureRunning("eval", { headless: true });
    assert.equal(entry.reused, true);
    assert.equal(entry.restarted, undefined);
    assert.equal(entry.pid, first.pid);
    assert.equal(spawned.length, 1, "no relaunch");
    assert.ok(fetchUrls.length >= 1 && fetchUrls.every((url) => url.includes("/json/version")));
    assert.equal(
      fetchUrls.some((url) => url.includes("/json/activate")),
      false,
      "zero focus",
    );
    assert.equal(
      fetchUrls.some((url) => url.includes("/json/list")),
      false,
      "zero focus",
    );
  });
});

test("ensureRunning restarts a crashed profile", async () => {
  await withManager(async ({ manager, alive, spawned, launch }) => {
    const first = await launch(manager, "eval", { headless: true });
    alive.delete(first.pid); // crashed
    const entry = await manager.ensureRunning("eval", { headless: true });
    assert.equal(entry.restarted, true);
    assert.equal(spawned.length, 2);
    assert.notEqual(entry.pid, first.pid);
    assert.equal(entry.status, "running");
  });
});

test("ensureRunning restarts an unresponsive (alive but not answering) profile", async () => {
  await withManager(async ({ manager, killed, spawned, state, launch }) => {
    const first = await launch(manager, "eval", { headless: true });
    state.ready = false;
    const entry = await manager.ensureRunning("eval", { headless: true });
    assert.equal(entry.restarted, true);
    assert.ok(
      killed.some((call) => call.pid === first.pid),
      "only the managed pid stopped",
    );
    assert.equal(spawned.length, 2);
    assert.notEqual(entry.pid, first.pid);
  });
});

test("ensureRunning and stop never touch a user-owned (outside-root) profile", async () => {
  await withManager(async ({ dir, manager, killed, spawned, alive }) => {
    const userDir = join(dir, "user-owned");
    await mkdir(userDir, { recursive: true });
    alive.add(31337);
    const state = {
      profiles: {
        eval: {
          name: "eval",
          userDataDir: userDir,
          port: 21001,
          pid: 31337,
          createdAt: 1,
        },
      },
    };
    await writeFile(join(dir, "profiles.json"), JSON.stringify(state));
    await assert.rejects(() => manager.ensureRunning("eval"), /never stopped or relaunched/);
    await assert.rejects(() => manager.stop("eval", 0), /not a Graft-managed profile/);
    await assert.rejects(() => manager.remove("eval"), /not a Graft-managed profile/);
    assert.deepEqual(killed, [], "user-owned process never signalled");
    assert.deepEqual(spawned, [], "nothing launched into the user-owned folder");
    assert.ok(alive.has(31337));
  });
});

test("ensureRunning distinguishes process_started from extension_connected and control_ready", async () => {
  await withManager(async ({ manager, spawned, killed, state, launch }) => {
    state.extensionConnected = false;
    const launched = await launch(manager, "eval", { headless: true });
    assert.equal(launched.readiness, "process_started");
    assert.equal(launched.extensionConnected, false);
    assert.match(launched.nextStep, /Graft extension is not connected/);
    assert.match(launched.nextStep, /graft browsers ensure eval/);
    const ensured = await manager.ensureRunning("eval", { headless: true });
    assert.equal(ensured.readiness, "process_started");
    assert.equal(ensured.reused, true);
    assert.equal(ensured.extensionConnected, false);
    assert.match(ensured.nextStep, /chrome:\/\/extensions/);
    assert.equal(spawned.length, 1, "a live process is not silently killed or relaunched");
    assert.deepEqual(killed, []);
  });
});

test("ensureRunning reports extension_connected with a daemon next step when control is not ready", async () => {
  await withManager(async ({ manager, spawned, state, launch }) => {
    state.controlReady = false;
    const launched = await launch(manager, "eval", { headless: true });
    assert.equal(launched.readiness, "extension_connected");
    assert.equal(launched.controlReady, false);
    assert.match(launched.nextStep, /graft status/);
    const ensured = await manager.ensureRunning("eval", { headless: true });
    assert.equal(ensured.readiness, "extension_connected");
    assert.equal(ensured.extensionConnected, true);
    assert.equal(ensured.controlReady, false);
    assert.match(ensured.nextStep, /Graft daemon does not list it as control-ready/);
    assert.equal(spawned.length, 1);
  });
});

test("ensureRunning reports control_ready when the daemon sees the extension instance", async () => {
  await withManager(async ({ manager, state, launch }) => {
    state.controlReady = true;
    const launched = await launch(manager, "eval", { headless: true });
    assert.equal(launched.readiness, "control_ready");
    assert.equal(launched.extensionConnected, true);
    assert.equal(launched.controlReady, true);
    assert.equal(launched.nextStep, undefined);
    const ensured = await manager.ensureRunning("eval", { headless: true });
    assert.equal(ensured.readiness, "control_ready");
    assert.equal(ensured.reused, true);
  });
});

test("managed profile listing shows the readiness level for a running profile", async () => {
  const { formatProfile } = await import("../dist/browsers.js");
  const line = formatProfile({
    name: "eval",
    userDataDir: "/tmp/eval",
    port: 21000,
    pid: 123,
    status: "running",
    readiness: "process_started",
    createdAt: 1,
  });
  assert.match(line, /^eval\s+running \(process_started\) pid 123/);
});

test("a stale lock from a dead pid is reclaimed so teardown can finish", async () => {
  await withManager(async ({ dir, manager, launch }) => {
    const entry = await launch(manager, "eval");
    const lockPath = join(dir, "chrome-profiles", "eval.lock");
    await writeFile(lockPath, "999999:stale-holder\n");
    const removed = await manager.remove("eval");
    assert.equal(removed.removed, true);
    await assert.rejects(access(entry.userDataDir));
    await assert.rejects(access(lockPath));
  });
});

test("an old corrupt lock file is reclaimed, never a fresh one", async () => {
  await withManager(async ({ dir, manager, launch }) => {
    const entry = await launch(manager, "eval");
    const lockPath = join(dir, "chrome-profiles", "eval.lock");
    await writeFile(lockPath, "corrupt\n");
    const old = new Date(Date.now() - 60_000);
    await utimes(lockPath, old, old);
    const removed = await manager.remove("eval");
    assert.equal(removed.removed, true);
    await assert.rejects(access(entry.userDataDir));
    await assert.rejects(access(lockPath));
  });
});
