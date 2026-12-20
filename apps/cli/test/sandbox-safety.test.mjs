// Ephemeral sandbox safety: symlink escapes, real browser user-data paths/profiles, TTL and
// crash teardown, stale session/lock recovery. Chrome is faked; only temp fixtures are real.
import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parseArgs } from "browserkit/dist/args.js";
import { ProfileManager } from "../dist/profile-manager.js";
import { assertManagedProfileDir } from "../dist/profile-lifecycle.js";
import {
  assertSafeManagedProfileDir,
  browserUserDataDirs,
  looksLikeBrowserProfile,
} from "../dist/sandbox-safety.js";
import { isSandboxName, runSandbox, sandboxProfileName } from "../dist/sandbox-cmd.js";

const args = (argv) => parseArgs(argv);

async function tempDir(t, prefix) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test("real Chrome, Brave and Edge user-data paths are recognised per OS", () => {
  const mac = browserUserDataDirs({ platform: "darwin", home: "/Users/tester" });
  assert.ok(mac.includes("/Users/tester/Library/Application Support/Google/Chrome"));
  assert.ok(mac.includes("/Users/tester/Library/Application Support/BraveSoftware"));
  assert.ok(mac.includes("/Users/tester/Library/Application Support/Microsoft Edge"));
  const linux = browserUserDataDirs({ platform: "linux", home: "/home/tester", env: {} });
  assert.ok(linux.includes("/home/tester/.config/google-chrome"));
  assert.ok(linux.includes("/home/tester/.config/BraveSoftware"));
  assert.ok(linux.includes("/home/tester/.config/microsoft-edge"));
  const win = browserUserDataDirs({
    platform: "win32",
    home: "C:\\Users\\tester",
    env: { LOCALAPPDATA: "C:\\Users\\tester\\AppData\\Local" },
  });
  assert.ok(win.includes("C:\\Users\\tester\\AppData\\Local\\Google\\Chrome\\User Data"));
  assert.ok(
    win.includes("C:\\Users\\tester\\AppData\\Local\\BraveSoftware\\Brave-Browser\\User Data"),
  );
  assert.ok(win.includes("C:\\Users\\tester\\AppData\\Local\\Microsoft\\Edge\\User Data"));
});

test("a sandbox folder under a real browser user-data path is refused untouched", async (t) => {
  const root = await tempDir(t, "graft-sandbox-real-");
  const home = join(root, "home");
  const chrome = join(home, "Library", "Application Support", "Google", "Chrome");
  await mkdir(join(chrome, "Default"), { recursive: true });
  await writeFile(join(chrome, "Local State"), "{}");
  await writeFile(join(chrome, "Default", "Cookies"), "cookie-fixture");
  const options = { platform: "darwin", home };
  assert.equal(looksLikeBrowserProfile(chrome), true);
  assert.throws(
    () =>
      assertSafeManagedProfileDir(
        chrome,
        "sandbox-abc123",
        join(chrome, "chrome-profiles", "sandbox-abc123"),
        options,
      ),
    /real Chrome\/Chromium\/Brave\/Edge user-data path/,
  );
  assert.equal(await readFile(join(chrome, "Default", "Cookies"), "utf8"), "cookie-fixture");
});

test("a temp fixture that looks like a browser profile is refused fail-closed", async (t) => {
  const root = await tempDir(t, "graft-sandbox-profilemarker-");
  const fakeProfile = join(root, "looks-real");
  await mkdir(join(fakeProfile, "Default"), { recursive: true });
  await writeFile(join(fakeProfile, "Local State"), "{}");
  await writeFile(join(fakeProfile, "Default", "Cookies"), "keep");
  const dataDir = join(fakeProfile, "data");
  assert.throws(
    () =>
      assertSafeManagedProfileDir(
        dataDir,
        "sandbox-abc123",
        join(dataDir, "chrome-profiles", "sandbox-abc123"),
      ),
    /looks like a real browser profile/,
  );
  assert.equal(await readFile(join(fakeProfile, "Default", "Cookies"), "utf8"), "keep");
});

test("a managed profile that Chrome has already used stays allowed", async (t) => {
  const root = await tempDir(t, "graft-sandbox-managed-used-");
  const dataDir = join(root, "data");
  const profile = join(dataDir, "chrome-profiles", "testalpha");
  await mkdir(join(profile, "Default"), { recursive: true });
  await writeFile(join(profile, "Local State"), "{}");
  await writeFile(join(profile, "Default", "Cookies"), "managed-cookie-fixture");
  assert.equal(assertSafeManagedProfileDir(dataDir, "testalpha", profile), profile);
});

test("symlinked managed root and symlinked profile folders are refused without deletion", async (t) => {
  const root = await tempDir(t, "graft-sandbox-symlink-");
  const dataDir = join(root, "data");
  const target = join(root, "target");
  await mkdir(target, { recursive: true });
  await writeFile(join(target, "keep-me.txt"), "mine");
  await mkdir(join(dataDir, "chrome-profiles"), { recursive: true });
  await symlink(target, join(dataDir, "chrome-profiles", "sandbox-abc123"));
  await assert.rejects(
    () =>
      assertManagedProfileDir(
        dataDir,
        "sandbox-abc123",
        join(dataDir, "chrome-profiles", "sandbox-abc123"),
      ),
    /symlink/,
  );
  assert.equal(await readFile(join(target, "keep-me.txt"), "utf8"), "mine");

  const dataDir2 = join(root, "data2");
  await mkdir(dataDir2, { recursive: true });
  await symlink(target, join(dataDir2, "chrome-profiles"));
  await assert.rejects(
    () =>
      assertManagedProfileDir(
        dataDir2,
        "sandbox-abc123",
        join(dataDir2, "chrome-profiles", "sandbox-abc123"),
      ),
    /symlink/,
  );
  assert.equal(await readFile(join(target, "keep-me.txt"), "utf8"), "mine");
});

test("graft sandbox refuses a symlinked managed root before creating anything", async (t) => {
  const root = await tempDir(t, "graft-sandbox-cmd-symlink-");
  const dataDir = join(root, "data");
  const target = join(root, "target");
  await mkdir(target, { recursive: true });
  await writeFile(join(target, "keep-me.txt"), "mine");
  await mkdir(dataDir, { recursive: true });
  await symlink(target, join(dataDir, "chrome-profiles"));
  const manager = new ProfileManager({
    dataDir,
    spawnGuardProxy: async () => ({ pid: 6000, port: 45_000, attachChrome() {} }),
    stopGuardProxy: async () => undefined,
    spawnChrome: () => ({ pid: 1, unref() {} }),
    isAlive: () => true,
    killPid: () => undefined,
    probePort: async () => true,
    findChrome: async () => "/fake/chrome",
    extensionDir: async () => undefined,
    readInstanceId: async () => undefined,
    fetchJson: async () => ({}),
    gracefulClose: async () => false,
  });
  let stderr = "";
  const code = await runSandbox(args(["--json"]), {
    stdout: () => undefined,
    stderr: (text) => (stderr += text),
    manager,
    nextName: () => "sandbox-deadbeef",
  });
  assert.equal(code, 1);
  assert.match(stderr, /symlink|Refusing to touch/);
  assert.equal(await readFile(join(target, "keep-me.txt"), "utf8"), "mine");
  await assert.rejects(access(join(target, "sandbox-deadbeef")));
});

function fakeManager(entries = []) {
  const calls = [];
  const launched = {
    name: "sandbox-new1",
    userDataDir: "/tmp/sandbox-new1",
    port: 21001,
    pid: 4242,
    createdAt: 0,
    status: "running",
  };
  return {
    calls,
    entries,
    async create(name) {
      calls.push(["create", name]);
      return { name, userDataDir: `/tmp/${name}`, port: 21001, createdAt: 0, status: "stopped" };
    },
    async launch(name, options) {
      calls.push(["launch", name, options]);
      return { ...launched, name, userDataDir: `/tmp/${name}` };
    },
    async list() {
      return this.entries;
    },
    async remove(name) {
      calls.push(["remove", name]);
      return { name, wasRunning: false, stopped: true, removed: true };
    },
  };
}

test("stale crashed and expired sandboxes are recovered; live sessions stay", async () => {
  const manager = fakeManager([
    {
      name: "sandbox-crashed",
      userDataDir: "/tmp/sandbox-crashed",
      port: 1,
      createdAt: 1,
      status: "running",
      sandboxOwnerPid: 55555,
    },
    {
      name: "sandbox-expired",
      userDataDir: "/tmp/sandbox-expired",
      port: 2,
      createdAt: 1,
      status: "running",
      sandboxOwnerPid: 77777,
      sandboxDeadlineAt: 50,
    },
    {
      name: "sandbox-live",
      userDataDir: "/tmp/sandbox-live",
      port: 3,
      createdAt: 1,
      status: "running",
      sandboxOwnerPid: 77777,
      sandboxDeadlineAt: 99_999,
    },
  ]);
  const io = { stdout: "", stderr: "" };
  let clock = 100;
  const code = await runSandbox(args(["--ttl", "5"]), {
    stdout: (text) => (io.stdout += text),
    stderr: (text) => (io.stderr += text),
    manager,
    nextName: () => "sandbox-new1",
    now: () => clock,
    isAlive: (pid) => pid === 77777,
    sleep: async (ms) => {
      clock += ms;
    },
  });
  assert.equal(code, 0, io.stderr);
  const removed = manager.calls.filter((call) => call[0] === "remove").map((call) => call[1]);
  assert.ok(removed.includes("sandbox-crashed"));
  assert.ok(removed.includes("sandbox-expired"));
  assert.ok(removed.includes("sandbox-new1"));
  assert.equal(removed.includes("sandbox-live"), false, "a live, unexpired session is untouched");
  assert.match(io.stderr, /Recovered stale sandbox sandbox-crashed/);
  const launch = manager.calls.find((call) => call[0] === "launch");
  assert.equal(launch[2].sandbox.ownerPid, process.pid);
  assert.equal(launch[2].sandbox.deadlineAt, 5100);
});

test("a failed launch cleans up its created sandbox and an error after launch still tears down", async () => {
  const failing = fakeManager();
  failing.launch = async (name) => {
    failing.calls.push(["launch", name]);
    throw new Error("Chrome exited immediately");
  };
  let stderr = "";
  const failed = await runSandbox(args([]), {
    stdout: () => undefined,
    stderr: (text) => (stderr += text),
    manager: failing,
    nextName: () => "sandbox-fail1",
  });
  assert.equal(failed, 1);
  assert.match(stderr, /Chrome exited immediately/);
  assert.deepEqual(failing.calls.at(-1), ["remove", "sandbox-fail1"]);

  const crash = fakeManager();
  const crashed = await runSandbox(args([]), {
    stdout: () => {
      throw new Error("stdout closed");
    },
    stderr: (text) => (stderr += text),
    manager: crash,
    nextName: () => "sandbox-crash1",
  });
  assert.equal(crashed, 1);
  assert.deepEqual(crash.calls.at(-1), ["remove", "sandbox-crash1"], "teardown runs on crash");
});

test("sandbox names reject traversal and only accept the reserved prefix", () => {
  assert.match(sandboxProfileName("AbC123"), /^sandbox-abc123$/);
  assert.equal(isSandboxName("sandbox-0123abcd"), true);
  assert.equal(isSandboxName("sandbox-../../Chrome"), false);
  assert.equal(isSandboxName("sandbox-"), false);
  assert.equal(isSandboxName("eval"), false);
});
