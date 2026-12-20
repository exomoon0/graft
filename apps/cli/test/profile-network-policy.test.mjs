// Per-profile network-policy flags and manager wiring: parsing, persistence/reuse, stop-first
// mismatch, guard-proxy spawning/stopping, failure to start (no Chrome launched), and help.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parseArgs } from "browserkit/dist/args.js";
import { graftCommands } from "../dist/commands.js";
import { networkPolicyFromArgs } from "../dist/browsers.js";
import { exitCodeFor } from "../dist/exit-codes.js";
import { ProfileManager } from "../dist/profile-manager.js";
import { ProfileUsageError } from "../dist/profile-proxy.js";

const INSTANCE_ID = "123e4567-e89b-42d3-a456-426614174000";
const PAC = "https://example.com/proxy.pac";

function fakeChrome() {
  const alive = new Set();
  const killed = [];
  const spawned = [];
  const guards = [];
  const stoppedGuards = [];
  let nextPid = 4000;
  let nextGuardPid = 6000;
  let nextGuardPort = 45_000;
  let clock = 1_700_000_000_000;
  const state = { failGuard: false, ready: true, launching: false };
  const deps = (dataDir) => ({
    dataDir,
    spawnGuardProxy: async (config) => {
      if (state.failGuard) throw new Error("guard proxy failed to start");
      const pid = nextGuardPid++;
      const port = nextGuardPort++;
      guards.push({ pid, port, config });
      return { pid, port, attachChrome() {} };
    },
    stopGuardProxy: async (pid) => {
      stoppedGuards.push(pid);
    },
    spawnChrome: (file, args) => {
      const pid = nextPid++;
      alive.add(pid);
      spawned.push({ file, args, pid });
      return { pid, unref() {} };
    },
    isAlive: (pid) => alive.has(pid),
    killPid: (pid, signal) => {
      killed.push({ pid, signal });
      if (signal === "SIGKILL") alive.delete(pid);
    },
    probePort: async () => true,
    findChrome: async () => "/fake/chrome",
    extensionDir: async () => "/fake/extension",
    readInstanceId: async () => INSTANCE_ID,
    fetchJson: async (url) => {
      if (url.includes("/json/version") && !state.launching && !state.ready)
        throw new Error("ECONNREFUSED");
      return { webSocketDebuggerUrl: "ws://127.0.0.1/x" };
    },
    gracefulClose: async () => false,
    sleep: async (ms) => {
      clock += ms;
    },
    now: () => clock,
  });
  const launch = async (manager, name, options) => {
    state.launching = true;
    try {
      return await manager.launch(name, options);
    } finally {
      state.launching = false;
    }
  };
  return { alive, killed, spawned, guards, stoppedGuards, state, deps, launch };
}

async function withManager(run) {
  const dir = await mkdtemp(join(tmpdir(), "graft-profile-policy-"));
  const fake = fakeChrome();
  const manager = new ProfileManager(fake.deps(dir));
  try {
    await run({ dir, manager, ...fake });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const readState = async (dir) => JSON.parse(await readFile(join(dir, "profiles.json"), "utf8"));

test("networkPolicyFromArgs parses true/false, bare, negative and both syntaxes", () => {
  assert.deepEqual(networkPolicyFromArgs({ positional: [], flags: {} }), {});
  assert.deepEqual(
    networkPolicyFromArgs(parseArgs(["launch", "eval", "--allow-loopback", "false"])),
    { allowLoopback: false },
  );
  assert.deepEqual(
    networkPolicyFromArgs(parseArgs(["launch", "eval", "--allow-private-network=false"])),
    { allowPrivateNetwork: false },
  );
  assert.deepEqual(networkPolicyFromArgs(parseArgs(["launch", "eval", "--no-allow-loopback"])), {
    allowLoopback: false,
  });
  assert.deepEqual(
    networkPolicyFromArgs(parseArgs(["launch", "eval", "--no-allow-private-network"])),
    { allowPrivateNetwork: false },
  );
  assert.deepEqual(
    networkPolicyFromArgs(parseArgs(["launch", "eval", "--allow-private-network"])),
    { allowPrivateNetwork: true },
  );
  assert.deepEqual(
    networkPolicyFromArgs(
      parseArgs(["ensure", "eval", "--allow-private-network", "false", "--allow-loopback=false"]),
    ),
    { allowPrivateNetwork: false, allowLoopback: false },
  );
});

test("invalid, conflicting or bare negative policy flags are usage errors (exit 2)", () => {
  for (const argv of [
    ["launch", "eval", "--allow-loopback", "maybe"],
    ["launch", "eval", "--allow-private-network="],
    ["launch", "eval", "--no-allow-loopback=false"],
    ["launch", "eval", "--allow-loopback", "--no-allow-loopback"],
    ["launch", "eval", "--allow-private-network", "false", "--no-allow-private-network"],
  ]) {
    assert.throws(
      () => networkPolicyFromArgs(parseArgs(argv)),
      (error) =>
        error instanceof ProfileUsageError &&
        exitCodeFor(error, "failed") === 2 &&
        /allow-(private-network|loopback)/.test(error.message),
      argv.join(" "),
    );
  }
});

test("graft browsers --help documents the policy flags and always-blocked endpoints", () => {
  const command = graftCommands({}).find((item) => item.name === "browsers");
  assert.match(command.help, /--allow-private-network <true\|false>/);
  assert.match(command.help, /--allow-loopback <true\|false>/);
  assert.match(command.help, /metadata\.google\.internal/);
  assert.match(command.help, /metadata\.goog/);
  assert.match(command.help, /169\.254\.169\.254/);
  assert.match(command.help, /169\.254\.170\.2/);
  assert.match(command.help, /default to true/);
  assert.match(command.help, /fail closed/);
  assert.match(command.help, /chains through that upstream proxy/);
});

test("launch routes Chrome through a guard proxy with default permissive policy", async () => {
  await withManager(async ({ dir, manager, spawned, guards, launch }) => {
    const entry = await launch(manager, "eval");
    assert.equal(guards.length, 1);
    assert.deepEqual(guards[0].config, {
      allowPrivateNetwork: true,
      allowLoopback: true,
    });
    assert.equal(entry.allowPrivateNetwork, true);
    assert.equal(entry.allowLoopback, true);
    assert.equal(entry.guardProxyPid, guards[0].pid);
    assert.equal(entry.guardProxyPort, guards[0].port);
    assert.ok(
      spawned[0].args.includes(`--proxy-server=http://127.0.0.1:${guards[0].port}`),
      "Chrome gets the loopback guard as its proxy",
    );
    assert.ok(spawned[0].args.includes("--proxy-bypass-list=<-loopback>"));
    const stored = (await readState(dir)).profiles.eval;
    assert.equal(stored.allowPrivateNetwork, true);
    assert.equal(stored.allowLoopback, true);
    assert.equal(stored.guardProxyPort, guards[0].port);
  });
});

test("launch persists false policy flags and reuses them when omitted across managers", async () => {
  await withManager(async ({ dir, manager, spawned, guards, deps, launch }) => {
    const entry = await launch(manager, "eval", {
      allowPrivateNetwork: false,
      allowLoopback: false,
    });
    assert.equal(entry.allowPrivateNetwork, false);
    assert.equal(entry.allowLoopback, false);
    assert.deepEqual(guards[0].config, {
      allowPrivateNetwork: false,
      allowLoopback: false,
    });
    let stored = (await readState(dir)).profiles.eval;
    assert.equal(stored.allowPrivateNetwork, false);
    assert.equal(stored.allowLoopback, false);

    await manager.stop("eval", 0);
    const again = new ProfileManager(deps(dir));
    const relaunched = await launch(again, "eval");
    assert.equal(relaunched.allowPrivateNetwork, false);
    assert.equal(relaunched.allowLoopback, false);
    assert.equal(guards.length, 2);
    assert.deepEqual(guards[1].config, {
      allowPrivateNetwork: false,
      allowLoopback: false,
    });
    assert.ok(spawned[1].args.includes(`--proxy-server=http://127.0.0.1:${guards[1].port}`));
    stored = (await readState(dir)).profiles.eval;
    assert.equal(stored.allowPrivateNetwork, false);
    assert.equal(stored.allowLoopback, false);
  });
});

test("passing one policy flag keeps the other stored/default value and replaces on relaunch", async () => {
  await withManager(async ({ dir, manager, guards, launch }) => {
    await launch(manager, "eval", { allowLoopback: false });
    assert.deepEqual(guards[0].config, {
      allowPrivateNetwork: true,
      allowLoopback: false,
    });
    await manager.stop("eval", 0);
    await launch(manager, "eval", { allowPrivateNetwork: false });
    assert.deepEqual(guards[1].config, {
      allowPrivateNetwork: false,
      allowLoopback: false,
    });
    const stored = (await readState(dir)).profiles.eval;
    assert.equal(stored.allowPrivateNetwork, false);
    assert.equal(stored.allowLoopback, false);
  });
});

test("reuse with matching policy succeeds; mismatched policy fails stop-first with nothing spawned", async () => {
  await withManager(async ({ manager, spawned, guards, launch }) => {
    const first = await launch(manager, "eval", {
      allowPrivateNetwork: false,
      allowLoopback: true,
    });
    const same = await launch(manager, "eval", {
      allowPrivateNetwork: false,
      allowLoopback: true,
    });
    assert.equal(same.reused, true);
    assert.equal(same.pid, first.pid);
    assert.equal(
      (await manager.ensureRunning("eval", { allowPrivateNetwork: false })).reused,
      true,
    );
    const mismatch =
      /Profile eval is already running with different network policy; stop it first: graft browsers stop eval$/;
    await assert.rejects(() => manager.launch("eval", { allowPrivateNetwork: true }), mismatch);
    await assert.rejects(() => manager.launch("eval", { allowLoopback: false }), mismatch);
    await assert.rejects(() => manager.ensureRunning("eval", { allowLoopback: false }), mismatch);
    assert.equal(spawned.length, 1);
    assert.equal(guards.length, 1);
  });
});

test("guard proxy start failure aborts launch before spawning Chrome", async () => {
  await withManager(async ({ manager, spawned, state }) => {
    state.failGuard = true;
    await assert.rejects(() => manager.launch("eval"), /guard proxy failed to start/);
    assert.equal(spawned.length, 0);
  });
});

test("stop and remove stop the profile's guard proxy and clear its live fields", async () => {
  await withManager(async ({ dir, manager, guards, stoppedGuards, alive, launch }) => {
    const entry = await launch(manager, "eval");
    const guardPid = entry.guardProxyPid;
    assert.equal(guardPid, guards[0].pid);
    const stopped = await manager.stop("eval", 0);
    assert.equal(stopped.stopped, true);
    assert.ok(stoppedGuards.includes(guardPid));
    const stored = (await readState(dir)).profiles.eval;
    assert.equal(stored.guardProxyPid, undefined);
    assert.equal(stored.guardProxyPort, undefined);

    const second = await launch(manager, "eval");
    alive.delete(second.pid);
    await manager.remove("eval");
    assert.ok(stoppedGuards.includes(second.guardProxyPid));
  });
});

test("a PAC route keeps Chrome's PAC flag and starts no guard proxy", async () => {
  await withManager(async ({ manager, spawned, guards, launch }) => {
    const entry = await launch(manager, "eval", { proxyPacUrl: PAC });
    assert.equal(entry.proxyPacUrl, PAC);
    assert.equal(guards.length, 0);
    assert.ok(spawned[0].args.includes(`--proxy-pac-url=${PAC}`));
    assert.equal(
      spawned[0].args.some((arg) => arg.startsWith("--proxy-server=")),
      false,
    );
  });
});
