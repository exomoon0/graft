// Generic per-profile proxy routing: --proxy-server / --proxy-pac-url on launch and ensure.
// Routing persists on the profile's profiles.json entry, is passed to Chrome verbatim, is
// reused when later launches omit the flags, and a running profile is reused only when the
// requested routing matches. All Chrome, pid and clock behaviour is faked; no Chrome starts.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parseArgs } from "browserkit/dist/args.js";
import { graftCommands } from "../dist/commands.js";
import { proxyRoutingFromArgs } from "../dist/browsers.js";
import { exitCodeFor } from "../dist/exit-codes.js";
import { ProfileManager } from "../dist/profile-manager.js";
import {
  ProfileUsageError,
  sameProxyRouting,
  validateProxyPacUrl,
  validateProxyServer,
} from "../dist/profile-proxy.js";

const SERVER_A = "socks5://127.0.0.1:1080";
const SERVER_B = "http://127.0.0.1:8080";
const PAC = "https://example.com/proxy.pac?mode=full";
const INSTANCE_ID = "123e4567-e89b-42d3-a456-426614174000";

function fakeChrome() {
  const alive = new Set();
  const killed = [];
  const spawned = [];
  const guards = [];
  let nextPid = 4000;
  let nextGuardPid = 6000;
  let nextGuardPort = 45_000;
  let clock = 1_700_000_000_000;
  const state = { ready: true, launching: false };
  const deps = (dataDir) => ({
    dataDir,
    spawnGuardProxy: async (config) => {
      const pid = nextGuardPid++;
      const port = nextGuardPort++;
      guards.push({ pid, port, config });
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
  return { alive, killed, spawned, guards, state, deps, launch };
}

async function withManager(run) {
  const dir = await mkdtemp(join(tmpdir(), "graft-profile-proxy-"));
  const fake = fakeChrome();
  const manager = new ProfileManager(fake.deps(dir));
  try {
    await run({ dir, manager, ...fake });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const readState = async (dir) => JSON.parse(await readFile(join(dir, "profiles.json"), "utf8"));

test("validateProxyServer accepts http/https/socks4/socks5 with an explicit port", () => {
  for (const ok of [
    "http://127.0.0.1:8080",
    "https://proxy.example.com:8443",
    "socks5://127.0.0.1:1080",
    "socks4://10.0.0.2:1080",
    "http://[::1]:3128",
    "http://proxy.example.com:80",
  ])
    assert.equal(validateProxyServer(ok), ok, ok);
  assert.equal(validateProxyServer(`  ${SERVER_A}  `), SERVER_A, "trimmed");
});

test("validateProxyServer rejects bad schemes, missing ports, paths and credentials", () => {
  for (const bad of [
    "",
    "127.0.0.1:8080",
    "ftp://127.0.0.1:21",
    "socks5h://127.0.0.1:1080",
    "socks5://127.0.0.1",
    "http://127.0.0.1:0",
    "http://127.0.0.1:70000",
    "http://127.0.0.1:notaport",
    "http://user:pass@127.0.0.1:8080",
    "http://127.0.0.1:8080/path",
    "http://127.0.0.1:8080?x=1",
    "not a url",
  ]) {
    assert.throws(
      () => validateProxyServer(bad),
      (error) => error instanceof ProfileUsageError && /--proxy-server/.test(error.message),
      bad,
    );
  }
});

test("validateProxyPacUrl accepts http/https PAC URLs and rejects the rest", () => {
  assert.equal(validateProxyPacUrl(PAC), PAC);
  assert.equal(
    validateProxyPacUrl("http://127.0.0.1:8080/wpad.dat"),
    "http://127.0.0.1:8080/wpad.dat",
  );
  for (const bad of [
    "",
    "ftp://example.com/x.pac",
    "http://",
    "example.com/x.pac",
    "http://user@example.com/x.pac",
  ])
    assert.throws(
      () => validateProxyPacUrl(bad),
      (error) => error instanceof ProfileUsageError && /--proxy-pac-url/.test(error.message),
      bad,
    );
});

test("proxy flag errors are usage errors (exit 2)", () => {
  assert.throws(
    () => validateProxyServer("nope"),
    (error) => exitCodeFor(error, "failed") === 2,
  );
  assert.throws(
    () =>
      proxyRoutingFromArgs({
        positional: [],
        flags: { "proxy-server": SERVER_A, "proxy-pac-url": PAC },
      }),
    (error) => /cannot be used together/.test(error.message) && exitCodeFor(error, "failed") === 2,
  );
});

test("proxyRoutingFromArgs parses launch/ensure flags and rejects both or bare flags", () => {
  assert.deepEqual(proxyRoutingFromArgs({ positional: [], flags: {} }), {});
  assert.deepEqual(proxyRoutingFromArgs({ positional: [], flags: { "proxy-server": SERVER_A } }), {
    proxyServer: SERVER_A,
  });
  assert.deepEqual(proxyRoutingFromArgs({ positional: [], flags: { "proxy-pac-url": PAC } }), {
    proxyPacUrl: PAC,
  });
  assert.throws(
    () => proxyRoutingFromArgs({ positional: [], flags: { "proxy-server": true } }),
    /--proxy-server needs a value/,
  );
  assert.throws(
    () => proxyRoutingFromArgs({ positional: [], flags: { "proxy-pac-url": true } }),
    /--proxy-pac-url needs a value/,
  );
  assert.throws(
    () => proxyRoutingFromArgs({ positional: [], flags: { "proxy-server": "ftp://x:5" } }),
    /--proxy-server/,
  );
  // Through the real argument parser, both "--flag value" and "--flag=value" forms work,
  // and a "=" inside the value no longer truncates it.
  assert.deepEqual(
    proxyRoutingFromArgs(parseArgs(["launch", "eval", "--proxy-server", SERVER_A])),
    {
      proxyServer: SERVER_A,
    },
  );
  assert.deepEqual(proxyRoutingFromArgs(parseArgs(["launch", "eval", `--proxy-pac-url=${PAC}`])), {
    proxyPacUrl: PAC,
  });
});

test("graft browsers --help documents both proxy flags", () => {
  const command = graftCommands({}).find((item) => item.name === "browsers");
  assert.match(command.help, /launch\|open <name>.*--proxy-server <scheme:\/\/host:port>/);
  assert.match(command.help, /ensure <name>.*--proxy-pac-url <url>/);
  assert.match(command.help, /never\s+both/);
});

test("sameProxyRouting compares kind and value", () => {
  assert.equal(sameProxyRouting({}, {}), true);
  assert.equal(sameProxyRouting({ proxyServer: SERVER_A }, { proxyServer: SERVER_A }), true);
  assert.equal(sameProxyRouting({ proxyServer: SERVER_A }, { proxyServer: SERVER_B }), false);
  assert.equal(sameProxyRouting({ proxyServer: SERVER_A }, { proxyPacUrl: PAC }), false);
  assert.equal(sameProxyRouting({ proxyServer: SERVER_A }, {}), false);
});

test("launch persists proxyServer and chains Chrome through the guard proxy", async () => {
  await withManager(async ({ dir, manager, spawned, guards, launch }) => {
    const entry = await launch(manager, "eval", { proxyServer: SERVER_A });
    assert.equal(entry.proxyServer, SERVER_A);
    assert.equal(entry.proxyPacUrl, undefined);
    assert.equal(spawned.length, 1);
    assert.equal(guards.length, 1);
    assert.equal(guards[0].config.upstreamProxy, SERVER_A);
    assert.ok(
      spawned[0].args.includes(`--proxy-server=http://127.0.0.1:${guards[0].port}`),
      "Chrome talks to the loopback guard, not directly to the upstream",
    );
    assert.ok(spawned[0].args.includes("--proxy-bypass-list=<-loopback>"));
    assert.equal(
      spawned[0].args.some((arg) => arg.startsWith("--proxy-pac-url=")),
      false,
    );
    const stored = (await readState(dir)).profiles.eval;
    assert.equal(stored.proxyServer, SERVER_A);
    assert.equal(stored.proxyPacUrl, undefined);
  });
});

test("launch persists proxyPacUrl and passes the exact Chrome arg", async () => {
  await withManager(async ({ dir, manager, spawned, launch }) => {
    const entry = await launch(manager, "eval", { proxyPacUrl: PAC });
    assert.equal(entry.proxyPacUrl, PAC);
    assert.ok(spawned[0].args.includes(`--proxy-pac-url=${PAC}`));
    assert.equal(
      spawned[0].args.some((arg) => arg.startsWith("--proxy-server=")),
      false,
    );
    const stored = (await readState(dir)).profiles.eval;
    assert.equal(stored.proxyPacUrl, PAC);
    assert.equal(stored.proxyServer, undefined);
  });
});

test("a fresh profile launched without flags uses the guard proxy but stores no routing", async () => {
  await withManager(async ({ dir, manager, spawned, guards, launch }) => {
    const entry = await launch(manager, "eval");
    assert.equal(entry.proxyServer, undefined);
    assert.equal(entry.proxyPacUrl, undefined);
    assert.equal(guards.length, 1);
    assert.equal(guards[0].config.upstreamProxy, undefined);
    assert.ok(spawned[0].args.includes(`--proxy-server=http://127.0.0.1:${guards[0].port}`));
    assert.ok(spawned[0].args.includes("--proxy-bypass-list=<-loopback>"));
    const stored = (await readState(dir)).profiles.eval;
    assert.equal("proxyServer" in stored, false);
    assert.equal("proxyPacUrl" in stored, false);
  });
});

test("omitted flags on relaunch reuse the stored routing (across manager instances)", async () => {
  await withManager(async ({ dir, manager, spawned, guards, deps, launch }) => {
    await launch(manager, "eval", { proxyServer: SERVER_A });
    await manager.stop("eval", 0);
    const again = new ProfileManager(deps(dir));
    const relaunched = await launch(again, "eval");
    assert.equal(relaunched.proxyServer, SERVER_A);
    assert.equal(spawned.length, 2);
    assert.equal(guards.length, 2);
    assert.equal(guards[1].config.upstreamProxy, SERVER_A);
    assert.ok(spawned[1].args.includes(`--proxy-server=http://127.0.0.1:${guards[1].port}`));
    assert.equal((await readState(dir)).profiles.eval.proxyServer, SERVER_A);
  });
});

test("passing a flag for a stopped profile replaces stored routing and clears the other kind", async () => {
  await withManager(async ({ dir, manager, spawned, guards, launch }) => {
    await launch(manager, "eval", { proxyServer: SERVER_A });
    await manager.stop("eval", 0);
    const pacLaunched = await launch(manager, "eval", { proxyPacUrl: PAC });
    assert.equal(pacLaunched.proxyPacUrl, PAC);
    assert.equal(pacLaunched.proxyServer, undefined);
    assert.ok(spawned[1].args.includes(`--proxy-pac-url=${PAC}`));
    assert.equal(
      spawned[1].args.some((arg) => arg.startsWith("--proxy-server=")),
      false,
    );
    const storedPac = (await readState(dir)).profiles.eval;
    assert.equal(storedPac.proxyPacUrl, PAC);
    assert.equal(storedPac.proxyServer, undefined);
    await manager.stop("eval", 0);
    await launch(manager, "eval", { proxyServer: SERVER_B });
    assert.equal(guards.length, 2, "PAC launch bypassed the guard; fixed proxy chained it");
    assert.equal(guards[1].config.upstreamProxy, SERVER_B);
    assert.ok(spawned[2].args.includes(`--proxy-server=http://127.0.0.1:${guards[1].port}`));
    assert.equal(
      spawned[2].args.some((arg) => arg.startsWith("--proxy-pac-url=")),
      false,
    );
    const stored = (await readState(dir)).profiles.eval;
    assert.equal(stored.proxyServer, SERVER_B);
    assert.equal(stored.proxyPacUrl, undefined);
  });
});

test("ensureRunning on a stopped profile applies and persists supplied routing", async () => {
  await withManager(async ({ dir, manager, spawned }) => {
    const entry = await manager.ensureRunning("eval", { proxyPacUrl: PAC });
    assert.equal(entry.proxyPacUrl, PAC);
    assert.ok(spawned[0].args.includes(`--proxy-pac-url=${PAC}`));
    assert.equal((await readState(dir)).profiles.eval.proxyPacUrl, PAC);
  });
});

test("reuse with matching routing succeeds for launch and ensureRunning", async () => {
  await withManager(async ({ manager, spawned, launch }) => {
    const first = await launch(manager, "eval", { proxyServer: SERVER_A });
    const viaLaunch = await launch(manager, "eval", { proxyServer: SERVER_A });
    assert.equal(viaLaunch.reused, true);
    assert.equal(viaLaunch.pid, first.pid);
    const viaEnsure = await manager.ensureRunning("eval", { proxyServer: SERVER_A });
    assert.equal(viaEnsure.reused, true);
    assert.equal(spawned.length, 1, "no second Chrome was launched");
  });
});

test("omitted flags reuse a running routed profile", async () => {
  await withManager(async ({ manager, spawned, launch }) => {
    await launch(manager, "eval", { proxyServer: SERVER_A });
    assert.equal((await manager.launch("eval")).reused, true);
    assert.equal((await manager.ensureRunning("eval")).reused, true);
    assert.equal(spawned.length, 1);
  });
});

test("reuse with different routing fails telling the user to stop first (launch and ensure)", async () => {
  await withManager(async ({ manager, spawned, alive, launch }) => {
    const first = await launch(manager, "eval", { proxyServer: SERVER_A });
    const mismatch =
      /Profile eval is already running with different proxy routing; stop it first: graft browsers stop eval$/;
    await assert.rejects(() => manager.launch("eval", { proxyServer: SERVER_B }), mismatch);
    await assert.rejects(() => manager.launch("eval", { proxyPacUrl: PAC }), mismatch);
    await assert.rejects(() => manager.ensureRunning("eval", { proxyServer: SERVER_B }), mismatch);
    await assert.rejects(() => manager.ensureRunning("eval", { proxyPacUrl: PAC }), mismatch);
    assert.equal(spawned.length, 1, "nothing was relaunched");
    assert.ok(alive.has(first.pid), "the running profile was left alone");
  });
});

test("requesting routing for a running profile that has none also fails to stop-first", async () => {
  await withManager(async ({ manager, spawned, launch }) => {
    await launch(manager, "eval");
    await assert.rejects(
      () => manager.launch("eval", { proxyServer: SERVER_A }),
      /already running with different proxy routing; stop it first: graft browsers stop eval$/,
    );
    assert.equal(spawned.length, 1);
  });
});

test("ensureRunning mismatch fails even when the running profile is unresponsive (no silent restart)", async () => {
  await withManager(async ({ manager, spawned, alive, killed, state, launch }) => {
    const first = await launch(manager, "eval", { proxyServer: SERVER_A });
    state.ready = false;
    await assert.rejects(
      () => manager.ensureRunning("eval", { proxyServer: SERVER_B }),
      /stop it first: graft browsers stop eval$/,
    );
    assert.deepEqual(killed, [], "nothing was signalled");
    assert.ok(alive.has(first.pid));
    assert.equal(spawned.length, 1);
  });
});

test("manager rejects both routing kinds and invalid values as usage errors, spawning nothing", async () => {
  await withManager(async ({ manager, spawned }) => {
    await assert.rejects(
      () => manager.launch("eval", { proxyServer: SERVER_A, proxyPacUrl: PAC }),
      (error) =>
        error instanceof ProfileUsageError && /cannot be used together/.test(error.message),
    );
    await assert.rejects(
      () => manager.ensureRunning("eval", { proxyServer: SERVER_A, proxyPacUrl: PAC }),
      /cannot be used together/,
    );
    await assert.rejects(
      () => manager.launch("eval", { proxyServer: "ftp://x:5" }),
      /--proxy-server/,
    );
    await assert.rejects(
      () => manager.launch("eval", { proxyPacUrl: "ftp://x/y.pac" }),
      /--proxy-pac-url/,
    );
    assert.equal(spawned.length, 0);
  });
});

test("a stored entry with both kinds fails closed, and an explicit flag repairs it", async () => {
  await withManager(async ({ dir, manager, spawned, launch }) => {
    await launch(manager, "eval", { proxyServer: SERVER_A });
    await manager.stop("eval", 0);
    const state = await readState(dir);
    state.profiles.eval = { ...state.profiles.eval, proxyServer: SERVER_A, proxyPacUrl: PAC };
    await writeFile(join(dir, "profiles.json"), JSON.stringify(state));
    await assert.rejects(() => manager.launch("eval"), /stored proxy routing is invalid/);
    assert.equal(spawned.length, 1, "nothing launched with ambiguous routing");
    const repaired = await launch(manager, "eval", { proxyPacUrl: PAC });
    assert.equal(repaired.proxyPacUrl, PAC);
    assert.equal(repaired.proxyServer, undefined);
    assert.ok(spawned[1].args.includes(`--proxy-pac-url=${PAC}`));
  });
});
