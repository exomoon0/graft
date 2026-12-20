import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  ProfileManager,
  chromeCandidates,
  findChromeBinary,
  killChromePid,
  preferredPort,
  shouldUseNoSandbox,
  validateProfileName,
} from "../dist/profile-manager.js";
import { browserHint, profileNotRunningHint, withBrowserHint } from "../dist/hints.js";
import { cellErrorMessage } from "../dist/cell-run.js";
import { formatProfile } from "../dist/browsers.js";

const INSTANCE_ID = "123e4567-e89b-42d3-a456-426614174000";

test("Chrome discovery candidates cover macOS, Windows and Linux installs", () => {
  const mac = chromeCandidates("darwin", { HOME: "/Users/tester" });
  assert.ok(mac.includes("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"));
  assert.ok(mac.includes("/Applications/Chromium.app/Contents/MacOS/Chromium"));
  assert.ok(
    mac.includes("/Users/tester/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"),
  );
  assert.ok(mac.includes("/Users/tester/Applications/Chromium.app/Contents/MacOS/Chromium"));

  const win = chromeCandidates("win32", {
    ProgramFiles: "C:\\Program Files",
    "ProgramFiles(x86)": "C:\\Program Files (x86)",
    LOCALAPPDATA: "C:\\Users\\tester\\AppData\\Local",
  });
  assert.ok(win.includes("C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe"));
  assert.ok(win.includes("C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe"));
  assert.ok(
    win.includes("C:\\Users\\tester\\AppData\\Local\\Google\\Chrome\\Application\\chrome.exe"),
  );

  assert.deepEqual(chromeCandidates("linux", {}), [], "Linux installs resolve via PATH/cache");
});

test("findChromeBinary resolves per platform with a fake filesystem", async () => {
  const present = new Set([
    "/Users/tester/Applications/Chromium.app/Contents/MacOS/Chromium",
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "/usr/bin/chromium",
    "/home/tester/.cache/ms-playwright/chromium-1140/chrome-linux/chrome",
  ]);
  const fake = {
    exists: async (path) => present.has(path),
    listDir: async (path) =>
      path === "/home/tester/.cache/ms-playwright"
        ? ["chromium-1140"]
        : path.endsWith("chromium-1140")
          ? ["chrome-linux"]
          : [],
    homeDir: "/home/tester",
  };
  assert.equal(
    await findChromeBinary({ HOME: "/Users/tester", PATH: "" }, "darwin", {
      ...fake,
      homeDir: "/Users/tester",
    }),
    "/Users/tester/Applications/Chromium.app/Contents/MacOS/Chromium",
  );
  assert.equal(
    await findChromeBinary({ ProgramFiles: "C:\\Program Files", PATH: "" }, "win32", fake),
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  );
  // PATH is split on the platform separator: ";" on Windows, ":" elsewhere.
  assert.equal(
    await findChromeBinary({ HOME: "/home/tester", PATH: "/usr/bin:/bin" }, "linux", fake),
    "/usr/bin/chromium",
  );
  const cacheOnly = {
    ...fake,
    exists: async (path) =>
      path === "/home/tester/.cache/ms-playwright/chromium-1140/chrome-linux/chrome",
  };
  assert.equal(
    await findChromeBinary({ HOME: "/home/tester", PATH: "/bin" }, "linux", cacheOnly),
    "/home/tester/.cache/ms-playwright/chromium-1140/chrome-linux/chrome",
  );
  assert.equal(
    await findChromeBinary({ GRAFT_CHROME_BIN: "/opt/chrome", PATH: "" }, "linux", fake),
    "/opt/chrome",
    "an explicit binary always wins",
  );
});

test("--no-sandbox is Linux + headless + server-environment only", () => {
  assert.equal(shouldUseNoSandbox("linux", true, {}, 0), true, "root headless");
  assert.equal(shouldUseNoSandbox("linux", true, { CI: "true" }, 1000), true, "CI headless");
  assert.equal(shouldUseNoSandbox("linux", true, { GRAFT_CHROME_NO_SANDBOX: "1" }, 1000), true);
  assert.equal(shouldUseNoSandbox("linux", true, {}, 1000), false, "dev user keeps the sandbox");
  assert.equal(shouldUseNoSandbox("linux", false, { CI: "true" }, 0), false, "headed never");
  assert.equal(shouldUseNoSandbox("darwin", true, { CI: "true" }, 0), false, "never on macOS");
  assert.equal(shouldUseNoSandbox("win32", true, { CI: "true" }, 0), false, "never on Windows");
});

function fakeChrome() {
  const alive = new Set();
  const killed = [];
  const spawned = [];
  let nextPid = 4000;
  let nextGuardPid = 6000;
  let nextGuardPort = 45_000;
  let clock = 1_700_000_000_000;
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
      if (signal === "SIGKILL") alive.delete(pid);
    },
    probePort: async (port) => !deps.busyPorts.has(port),
    findChrome: async () => "/fake/chrome",
    extensionDir: async () => "/fake/extension",
    readInstanceId: async () => INSTANCE_ID,
    fetchJson: async () => ({ webSocketDebuggerUrl: "ws://127.0.0.1/x" }),
    gracefulClose: async () => false,
    sleep: async (ms) => {
      clock += ms;
    },
    now: () => clock,
  });
  deps.busyPorts = new Set();
  return { alive, killed, spawned, deps };
}

async function withManager(run) {
  const dir = await mkdtemp(join(tmpdir(), "graft-profiles-"));
  const fake = fakeChrome();
  const manager = new ProfileManager(fake.deps(dir));
  try {
    await run({ dir, manager, ...fake });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("profile names are one safe segment", () => {
  assert.equal(validateProfileName("Eval"), "eval");
  assert.equal(validateProfileName("work-2"), "work-2");
  for (const bad of ["", "../escape", "a/b", "has space", "-lead", "x".repeat(33)])
    assert.throws(() => validateProfileName(bad), /Usage: graft browsers/, bad);
});

test("preferred ports are deterministic per name and in the managed range", () => {
  assert.equal(preferredPort("eval"), preferredPort("eval"));
  assert.notEqual(preferredPort("eval"), preferredPort("work"));
  for (const name of ["a", "long-profile-name", "z9"])
    assert.ok(preferredPort(name) >= 21_000 && preferredPort(name) < 27_000);
});

test("create is idempotent and makes the profile folder", async () => {
  await withManager(async ({ dir, manager }) => {
    const first = await manager.create("eval");
    const second = await manager.create("eval");
    assert.deepEqual(second, first);
    assert.equal(first.userDataDir, join(dir, "chrome-profiles", "eval"));
    assert.equal(first.status, "stopped");
    assert.equal((await manager.list()).length, 1);
  });
});

test("launch spawns Chrome with the profile dir, a probed port and the extension, then binds its name", async () => {
  await withManager(async ({ dir, manager, spawned }) => {
    await manager.create("eval");
    const entry = await manager.launch("eval");
    assert.equal(entry.status, "running");
    assert.equal(spawned.length, 1);
    assert.equal(spawned[0].file, "/fake/chrome");
    assert.ok(spawned[0].args.includes(`--user-data-dir=${join(dir, "chrome-profiles", "eval")}`));
    assert.ok(spawned[0].args.includes(`--remote-debugging-port=${entry.port}`));
    assert.ok(spawned[0].args.includes("--load-extension=/fake/extension"));
    assert.ok(spawned[0].args.includes("--disable-extensions-except=/fake/extension"));
    assert.equal(
      await readFile(join(entry.userDataDir, "graft-chrome.pid"), "utf8"),
      `${entry.pid}\n`,
    );
    const names = JSON.parse(await readFile(join(dir, "browser-names.json"), "utf8"));
    assert.deepEqual(names, { [INSTANCE_ID]: "eval" });
    const state = JSON.parse(await readFile(join(dir, "profiles.json"), "utf8"));
    assert.equal(state.profiles.eval.clientInstanceId, INSTANCE_ID);
  });
});

test("launching a running profile reuses it instead of double-launching", async () => {
  await withManager(async ({ manager, spawned }) => {
    const first = await manager.launch("eval");
    const second = await manager.launch("eval");
    assert.equal(second.reused, true);
    assert.equal(second.pid, first.pid);
    assert.equal(spawned.length, 1);
  });
});

test("launch probes forward past a busy port and refuses a busy explicit port with the exact retry", async () => {
  await withManager(async ({ manager, deps }) => {
    deps.busyPorts.add(preferredPort("eval"));
    const entry = await manager.launch("eval");
    assert.equal(entry.port, preferredPort("eval") + 1);
    await manager.stop("eval");
    deps.busyPorts.add(23_456);
    await assert.rejects(
      () => manager.launch("eval", { port: 23_456 }),
      /Port 23456 is in use\. Retry: graft browsers launch eval --port <free-port>\.$/,
    );
  });
});

test("stop kills only that profile's Chrome and is safe to repeat", async () => {
  await withManager(async ({ manager, alive, killed }) => {
    const evalEntry = await manager.launch("eval");
    const workEntry = await manager.launch("work");
    const stopped = await manager.stop("eval", 0);
    assert.deepEqual(stopped, { name: "eval", wasRunning: true, stopped: true });
    assert.deepEqual(
      killed.filter((entry) => entry.pid === evalEntry.pid).map((entry) => entry.signal),
      ["SIGTERM", "SIGKILL"],
    );
    assert.equal(
      killed.some((entry) => entry.pid === workEntry.pid),
      false,
    );
    assert.ok(alive.has(workEntry.pid));
    assert.equal((await manager.list()).find((entry) => entry.name === "eval").status, "stopped");
    assert.deepEqual(await manager.stop("eval", 0), {
      name: "eval",
      wasRunning: false,
      stopped: false,
    });
  });
});

test("stop asks Chrome to close itself first and signals only when that fails", async () => {
  await withManager(async ({ dir, manager, alive, killed }) => {
    const entry = await manager.launch("eval");
    const graceful = new ProfileManager({
      ...manager.deps,
      dataDir: dir,
      gracefulClose: async () => {
        alive.delete(entry.pid);
        return true;
      },
    });
    assert.deepEqual(await graceful.stop("eval"), {
      name: "eval",
      wasRunning: true,
      stopped: true,
    });
    assert.deepEqual(killed, []);
  });
});

test("a profile whose Chrome died is listed stopped with its pid cleared", async () => {
  await withManager(async ({ manager, alive }) => {
    const entry = await manager.launch("eval");
    alive.delete(entry.pid);
    const listed = (await manager.list())[0];
    assert.equal(listed.status, "stopped");
    assert.equal(listed.pid, undefined);
    assert.match(formatProfile(listed), /^eval\s+stopped pid - {2}port \d+/);
  });
});

test("stop signals the main pid gracefully and only escalates to the group on SIGKILL", () => {
  const sent = [];
  const kill = (pid, signal) => sent.push([pid, signal]);
  killChromePid(4242, "SIGTERM", kill, "linux");
  assert.deepEqual(sent, [[4242, "SIGTERM"]]);
  killChromePid(4242, "SIGKILL", kill, "linux");
  assert.deepEqual(sent.at(-1), [-4242, "SIGKILL"]);
  killChromePid(4242, "SIGKILL", kill, "win32");
  assert.deepEqual(sent.at(-1), [4242, "SIGKILL"]);
});

test("hint text is exact and one line per known edge", () => {
  assert.equal(
    profileNotRunningHint("eval"),
    "Start it first: graft browsers launch eval, then retry with --browser eval.",
  );
  assert.equal(
    browserHint("No connected browser is named eval. See graft browsers."),
    "Start it first: graft browsers launch eval, then retry with --browser eval.",
  );
  assert.equal(
    browserHint('UNKNOWN_BROWSER: no profile matches "work"; connected: none'),
    "Start it first: graft browsers launch work, then retry with --browser work.",
  );
  assert.equal(
    browserHint("AMBIGUOUS_BROWSER: Several browsers are connected"),
    "Pick one profile: graft browsers list, then retry with --browser <name>.",
  );
  assert.match(browserHint("Another debugger is already attached to this tab"), /Close DevTools/);
  assert.match(browserHint("listen EADDRINUSE: address in use"), /graft browsers list/);
  assert.equal(browserHint("TARGET_LOST: tab 3 is closed"), undefined);
  const once = withBrowserHint("No connected browser is named eval.");
  assert.equal(withBrowserHint(once), once);
  assert.match(
    cellErrorMessage({ error: "INTERNAL", detail: 'UNKNOWN_BROWSER: no profile matches "eval"' }),
    /graft browsers launch eval, then retry with --browser eval\.$/,
  );
});
