import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import {
  ENGINE_PROTOCOL_VERSION,
  SUPPORTED_PROTOCOL_VERSION,
  chromeFlagsFor,
} from "@graft/protocol";
import {
  CHROME_FLAGS,
  chromeFlagsCommand,
  doctorChecks,
  formatDoctor,
} from "../dist/doctor-checks.js";
import { directoryWritable, supervisorServiceActive } from "../dist/doctor-io.js";
import { runDoctor } from "../dist/doctor.js";

const version = SUPPORTED_PROTOCOL_VERSION;
const flags = CHROME_FLAGS.join(" ");

test("the flags fix prints the exact relaunch command for each OS", () => {
  assert.match(chromeFlagsCommand("darwin"), /^open -na "Google Chrome" --args /);
  assert.match(chromeFlagsCommand("win32"), /^Start-Process chrome\.exe -ArgumentList '--/);
  assert.match(chromeFlagsCommand("linux"), /^google-chrome /);
  for (const platform of ["darwin", "win32", "linux"]) {
    for (const flag of chromeFlagsFor(platform))
      assert.ok(chromeFlagsCommand(platform).includes(flag));
  }
  assert.ok(!chromeFlagsCommand("darwin").includes("CalculateNativeWinOcclusion"));
  assert.ok(!chromeFlagsCommand("linux").includes("CalculateNativeWinOcclusion"));
  assert.ok(!chromeFlagsCommand("win32").includes("CalculateNativeWinOcclusion"));
});

test("a normal Chrome launch passes the flags check; the flags are optional", () => {
  const check = doctorChecks(facts({ chromeCommandLines: [] })).find(
    (item) => item.name === "flags",
  );
  assert.equal(check?.status, "ok");
  assert.match(check?.detail ?? "", /No Chrome flags required/);
});

function facts(overrides = {}) {
  return {
    daemon: {
      ok: true,
      extension: true,
      engine: true,
      protocolVersion: version,
      engineProtocol: ENGINE_PROTOCOL_VERSION,
    },
    chromeCommandLines: [`chrome.exe ${flags}`],
    loginTask: true,
    dirs: [{ name: "Graft", path: "C:\\Graft\\data", writable: true }],
    black: null,
    ...overrides,
  };
}

test("doctor is all ok when the ping, flags, task and folders agree (no model to sign in)", () => {
  const checks = doctorChecks(facts());
  assert.deepEqual(
    checks.map((check) => check.status),
    ["ok", "ok", "ok", "ok", "ok", "ok", "ok"],
  );
  assert.match(formatDoctor(checks, false), /daemon +ok +The daemon answered/);
  assert.match(checks.find((check) => check.name === "supervisor").detail, /is running\./);
  assert.equal(formatDoctor(checks, false).includes("Fix:"), false);
  const json = JSON.parse(formatDoctor(checks, true));
  assert.equal(json.ok, true);
  assert.equal(json.checks.length, 7);
  assert.ok(json.checks.every((check) => check.fix));
});

test("doctor surfaces raw per-site health counters in text and structured json", () => {
  const siteHealth = [
    {
      site: "shop.example",
      samples: 4,
      successCount: 3,
      rateLimitCount: 1,
      errorCount: 0,
      medianLatencyMs: 120,
    },
  ];
  const checks = doctorChecks(
    facts({
      daemon: {
        ok: true,
        extension: true,
        engine: true,
        protocolVersion: version,
        engineProtocol: ENGINE_PROTOCOL_VERSION,
        siteHealth,
      },
    }),
  );
  const sites = checks.find((check) => check.name === "sites");
  assert.equal(sites?.status, "ok");
  assert.match(
    sites?.detail ?? "",
    /shop\.example: success 3, 429 1, errors 0, median 120ms \(samples 4\)/,
  );
  assert.deepEqual(sites?.siteHealth, siteHealth);
  const text = formatDoctor(checks, false);
  assert.match(text, /sites +ok +shop\.example: success 3, 429 1, errors 0, median 120ms/);
  const json = JSON.parse(formatDoctor(checks, true));
  const row = json.checks.find((check) => check.name === "sites");
  assert.deepEqual(row.siteHealth, siteHealth);
});

test("each failed check names the one fix", () => {
  const checks = doctorChecks(
    facts({
      daemon: undefined,
      chromeCommandLines: ["chrome.exe --silent-debugger-extension-api"],
      loginTask: false,
      dirs: [{ name: "Graft", path: "C:\\Graft\\data", writable: false }],
    }),
  );
  const byName = Object.fromEntries(checks.map((check) => [check.name, check]));
  assert.equal(byName.daemon.status, "fail");
  assert.match(byName.daemon.fix, /Open Chrome with Graft loaded/);
  assert.equal(byName.protocol.status, "fail");
  assert.equal(byName.extension.status, "fail");
  assert.match(byName.extension.fix, /Graft extension loaded/);
  assert.equal(byName.flags.status, "ok");
  assert.match(byName.flags.detail, /already enabled/);
  assert.match(byName.supervisor.detail, /is not running\./);
  assert.match(byName.supervisor.fix, /Graft/);
  assert.match(byName.data.fix, /C:\\Graft\\data/);
  assert.match(formatDoctor(checks, false), /Fix: Open Chrome with Graft loaded/);
});

test("a daemon that answers still fails protocol and engine when those disagree", () => {
  const mismatched = doctorChecks(
    facts({
      daemon: {
        ok: false,
        extension: true,
        engine: false,
        protocolVersion: { major: version.major, minor: version.minor + 1 },
      },
    }),
  );
  const protocol = mismatched.find((check) => check.name === "protocol");
  const extension = mismatched.find((check) => check.name === "extension");
  const daemon = mismatched.find((check) => check.name === "daemon");
  assert.equal(daemon.status, "ok");
  assert.match(protocol.detail, /does not match/);
  assert.match(protocol.fix, /same build/);
  assert.equal(extension.status, "fail");
  assert.match(extension.fix, /Reload the Graft extension/);
});

test("an engine protocol other than this build fails the protocol check", () => {
  const checks = doctorChecks(
    facts({
      daemon: {
        ok: true,
        extension: true,
        engine: true,
        protocolVersion: version,
        engineProtocol: { major: version.major, minor: version.minor + 3 },
      },
    }),
  );
  const protocol = checks.find((check) => check.name === "protocol");
  assert.equal(protocol.status, "fail");
  assert.match(protocol.detail, /Engine protocol/);
});

test("the supervisor check follows the service manager, not the unit file", async () => {
  const root = await mkdtemp(join(tmpdir(), "graft-doctor-service-"));
  const home = join(root, "home");
  const env = { XDG_CONFIG_HOME: join(home, ".config") };
  const unit = join(env.XDG_CONFIG_HOME, "systemd", "user", "graft-daemon.service");
  try {
    assert.equal(
      await supervisorServiceActive({
        platform: "linux",
        home,
        env,
        exec: async () => {
          throw new Error("must not run without a unit file");
        },
      }),
      false,
    );
    await mkdir(dirname(unit), { recursive: true });
    await writeFile(unit, "unit");
    const calls = [];
    assert.equal(
      await supervisorServiceActive({
        platform: "linux",
        home,
        env,
        exec: async (file, args) => {
          calls.push([file, ...args]);
          return true;
        },
      }),
      true,
    );
    assert.deepEqual(calls, [
      ["systemctl", "--user", "is-active", "--quiet", "graft-daemon.service"],
    ]);
    assert.equal(
      await supervisorServiceActive({ platform: "linux", home, env, exec: async () => false }),
      false,
    );

    const plist = join(home, "Library", "LaunchAgents", "com.graft.daemon.plist");
    await mkdir(dirname(plist), { recursive: true });
    await writeFile(plist, "plist");
    const macCalls = [];
    assert.equal(
      await supervisorServiceActive({
        platform: "darwin",
        home,
        env,
        uid: 42,
        exec: async (file, args) => {
          macCalls.push([file, ...args]);
          return true;
        },
      }),
      true,
    );
    assert.deepEqual(macCalls, [["launchctl", "print", "gui/42/com.graft.daemon"]]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a writable folder is writable, and a file is not a folder", async () => {
  const root = await mkdtemp(join(tmpdir(), "graft-doctor-"));
  assert.equal(await directoryWritable(join(root, "data")), true);
  await mkdir(join(root, "file-as-dir"));
  await writeFile(join(root, "blocked"), "x");
  assert.equal(await directoryWritable(join(root, "blocked")), false);
});

test("runDoctor exits 1 and prints json when the daemon is down", async () => {
  let written = "";
  const write = process.stdout.write;
  process.stdout.write = (chunk) => {
    written += String(chunk);
    return true;
  };
  try {
    const code = await runDoctor(true, {
      daemon: async () => undefined,
      chromeCommandLines: async () => [],
      loginTask: async () => false,
      dataDirs: async () => [{ name: "Graft", path: "x", writable: false }],
    });
    assert.equal(code, 1);
    const parsed = JSON.parse(written);
    assert.equal(parsed.ok, false);
    assert.equal(parsed.checks.length, 7);
  } finally {
    process.stdout.write = write;
  }
});

test("doctor provides only the optional debugger banner flag and never marks flags as unhealthy", () => {
  const checks = doctorChecks(facts({ chromeCommandLines: ["google-chrome"], platform: "win32" }));
  const check = checks.find((item) => item.name === "flags");
  assert.equal(check?.status, "ok");
  assert.match(check?.detail ?? "", /No Chrome flags required/);
  assert.match(
    formatDoctor(checks, false),
    /banner gets in your way.+--silent-debugger-extension-api/,
  );
  assert.doesNotMatch(check?.detail ?? "", /--disable-|--extensions-on-chrome-urls/);
});

test("doctor fails on an extension/daemon build mismatch with the reload line", () => {
  const base = facts().daemon;
  const mismatch = doctorChecks(
    facts({
      daemon: {
        ...base,
        extensionBuild: JSON.stringify({ build: "older" }),
        installedExtensionBuild: JSON.stringify({ build: "newer" }),
      },
    }),
  ).find((check) => check.name === "extension");
  assert.equal(mismatch.status, "fail");
  assert.match(mismatch.detail, /Extension build mismatch — reload Graft in chrome:\/\/extensions/);
  assert.match(mismatch.fix, /Reload the Graft extension/);
  const legacy = doctorChecks(
    facts({
      daemon: {
        ...base,
        extensionBuild: null,
        installedExtensionBuild: JSON.stringify({ build: "newer" }),
      },
    }),
  ).find((check) => check.name === "extension");
  assert.equal(legacy.status, "fail");
  assert.match(legacy.detail, /Extension build mismatch/);
  const matching = doctorChecks(
    facts({
      daemon: {
        ...base,
        extensionBuild: JSON.stringify({ build: "same" }),
        installedExtensionBuild: JSON.stringify({ build: "same" }),
      },
    }),
  ).find((check) => check.name === "extension");
  assert.equal(matching.status, "ok");
});

test("doctor distinguishes attachment and grants from optional JS Boost access", () => {
  for (const [state, report] of [
    ["endpoint_required", undefined],
    ["available", { engine: false }],
    ["grant_required", { siteAccess: false }],
    ["attached", { userScripts: false }],
  ]) {
    const checks = doctorChecks(facts({ daemon: report && { ...facts().daemon, ...report } }));
    const ext = checks.find((c) => c.name === "extension");
    assert.equal(ext.browserAccess, state);
    assert.match(formatDoctor(checks, false), new RegExp(state));
    if (state === "attached") assert.match(ext.detail, /Allow User Scripts: disabled/);
  }
});
