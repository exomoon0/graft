import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DaemonUiRequestSchema, chromeFlagsFor } from "@graft/protocol";
import {
  LINUX_CHROME_PKILL_PATTERN,
  RELAUNCH_RESTORE_FLAG,
  appendChromeFlagsToArguments,
  buildLinuxDesktopOverride,
  chromeQuitArgv,
  createChromeRelauncher,
  detectLinuxChromeBinary,
  linuxDesktopFileName,
  macChromeLauncherFiles,
  macLauncherLaunchArgv,
  relaunchChromeArgv,
  verifyChromeFlags,
  windowsChromeExePath,
  windowsChromeShortcutCandidates,
  windowsShortcutPatchArgv,
  writeLinuxChromeDesktopOverride,
  writeMacChromeLauncher,
} from "../dist/chrome-relaunch.js";

const DARWIN_FLAGS = chromeFlagsFor("darwin");
const WIN32_FLAGS = chromeFlagsFor("win32");
const LINUX_FLAGS = chromeFlagsFor("linux");

test("the relaunch and verify commands take no caller-supplied path or flag parameters", () => {
  const requestId = "00000000-0000-4000-8000-000000000001";
  for (const operation of ["chrome.relaunch", "chrome.verify-flags"]) {
    assert.ok(
      DaemonUiRequestSchema.safeParse({ kind: "command", requestId, operation, payload: {} })
        .success,
    );
    assert.ok(
      !DaemonUiRequestSchema.safeParse({
        kind: "command",
        requestId,
        operation,
        payload: { flags: DARWIN_FLAGS },
      }).success,
    );
  }
});

test("launch builders carry the extracted flags with --restore-last-session last, per platform", () => {
  assert.deepEqual(relaunchChromeArgv("darwin"), {
    command: "open",
    args: ["-a", "Google Chrome", "--args", ...DARWIN_FLAGS, RELAUNCH_RESTORE_FLAG],
  });
  assert.deepEqual(relaunchChromeArgv("win32", WIN32_FLAGS, { ProgramFiles: "C:\\PF" }), {
    command: "C:\\PF\\Google\\Chrome\\Application\\chrome.exe",
    args: [...WIN32_FLAGS, RELAUNCH_RESTORE_FLAG],
  });
  assert.equal(
    windowsChromeExePath({}),
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  );
  assert.deepEqual(relaunchChromeArgv("linux"), {
    command: "google-chrome",
    args: [...LINUX_FLAGS, RELAUNCH_RESTORE_FLAG],
  });
  assert.deepEqual(relaunchChromeArgv("linux", LINUX_FLAGS, {}, "chromium"), {
    command: "chromium",
    args: [...LINUX_FLAGS, RELAUNCH_RESTORE_FLAG],
  });
  assert.ok(!DARWIN_FLAGS.includes("--disable-features=CalculateNativeWinOcclusion"));
  assert.ok(WIN32_FLAGS.includes("--disable-features=CalculateNativeWinOcclusion"));
});

test("quit builders are graceful on every platform, with no force flag on Windows", () => {
  assert.deepEqual(chromeQuitArgv("darwin"), {
    command: "osascript",
    args: ["-e", 'tell application "Google Chrome" to quit'],
  });
  assert.deepEqual(chromeQuitArgv("win32"), { command: "taskkill", args: ["/IM", "chrome.exe"] });
  assert.deepEqual(chromeQuitArgv("linux"), {
    command: "pkill",
    args: ["-TERM", "-f", LINUX_CHROME_PKILL_PATTERN],
  });
});

test("the macOS launcher bundle is deterministic and relaunches through the bundle", async () => {
  const home = await mkdtemp(join(tmpdir(), "graft-mac-launcher-"));
  try {
    const bundle = await writeMacChromeLauncher(home);
    assert.equal(bundle, join(home, "Applications", "Graft Chrome.app"));
    const plistPath = join(bundle, "Contents", "Info.plist");
    const scriptPath = join(bundle, "Contents", "MacOS", "graft-chrome");
    const plist = await readFile(plistPath, "utf8");
    const script = await readFile(scriptPath, "utf8");
    assert.match(plist, /<key>CFBundleExecutable<\/key>\s*<string>graft-chrome<\/string>/);
    assert.match(plist, /<string>Graft Chrome<\/string>/);
    assert.ok(script.startsWith('#!/bin/sh\nexec open -a "Google Chrome" --args '));
    for (const flag of DARWIN_FLAGS) assert.ok(script.includes(`'${flag}'`), flag);
    assert.ok(script.includes('"$@"'));
    assert.deepEqual(macChromeLauncherFiles(), { plist, script });
    assert.deepEqual(macLauncherLaunchArgv(bundle), {
      command: "open",
      args: [bundle, "--args", RELAUNCH_RESTORE_FLAG],
    });
    // Idempotent: a second write is byte-identical.
    await writeMacChromeLauncher(home);
    assert.equal(await readFile(plistPath, "utf8"), plist);
    assert.equal(await readFile(scriptPath, "utf8"), script);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("the Windows shortcut candidates are the fixed Desktop, Start Menu and Taskbar paths", () => {
  assert.deepEqual(
    windowsChromeShortcutCandidates({
      APPDATA: "C:\\Users\\u\\AppData\\Roaming",
      USERPROFILE: "C:\\Users\\u",
    }),
    [
      "C:\\Users\\u\\Desktop\\Google Chrome.lnk",
      "C:\\Users\\u\\AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs\\Google Chrome.lnk",
      "C:\\Users\\u\\AppData\\Roaming\\Microsoft\\Internet Explorer\\Quick Launch\\User Pinned\\Taskbar\\Google Chrome.lnk",
    ],
  );
  assert.deepEqual(windowsChromeShortcutCandidates({}), []);
});

test("appending flags to shortcut arguments is idempotent and merges --disable-features", () => {
  const once = appendChromeFlagsToArguments("", WIN32_FLAGS);
  assert.equal(once, WIN32_FLAGS.join(" "));
  assert.equal(appendChromeFlagsToArguments(once, WIN32_FLAGS), once);
  const merged = appendChromeFlagsToArguments(
    "--disable-features=Foo --silent-debugger-extension-api",
    WIN32_FLAGS,
  );
  assert.equal(merged.match(/--disable-features=/g).length, 1);
  assert.ok(merged.includes("--disable-features=Foo,CalculateNativeWinOcclusion"));
  assert.equal(appendChromeFlagsToArguments(merged, WIN32_FLAGS), merged);
});

test("the Windows patch is a fixed PowerShell argv over the candidate shortcuts only", () => {
  const candidates = windowsChromeShortcutCandidates({
    APPDATA: "C:\\A",
    USERPROFILE: "C:\\U",
  });
  const argv = windowsShortcutPatchArgv(candidates, WIN32_FLAGS);
  assert.equal(argv.command, "powershell.exe");
  assert.deepEqual(argv.args.slice(0, 3), ["-NoProfile", "-NonInteractive", "-Command"]);
  const script = argv.args[3];
  assert.match(script, /WScript\.Shell/);
  assert.match(script, /CreateShortcut/);
  assert.match(script, /chrome\.exe/);
  for (const candidate of candidates) assert.ok(script.includes(candidate), candidate);
  for (const flag of WIN32_FLAGS) assert.ok(script.includes(flag), flag);
});

test("Linux detection stops at the first installed binary in the stated order", () => {
  assert.equal(
    detectLinuxChromeBinary(() => false),
    "google-chrome",
  );
  assert.equal(
    detectLinuxChromeBinary((name) => name !== "google-chrome"),
    "chromium",
  );
  assert.equal(
    detectLinuxChromeBinary((name) => name === "chromium-browser"),
    "chromium-browser",
  );
  assert.equal(linuxDesktopFileName("google-chrome"), "google-chrome.desktop");
  assert.equal(linuxDesktopFileName("chromium"), "chromium.desktop");
  assert.equal(linuxDesktopFileName("chromium-browser"), "chromium.desktop");
});

test("the Linux override carries the flags in Exec, preserves %U, and inherits Name/Icon/Categories", () => {
  const system = [
    "[Desktop Entry]",
    "Name=Google Chrome (system copy)",
    "Exec=/usr/bin/google-chrome %U",
    "Icon=google-chrome",
    "Categories=Network;WebBrowser;Extra;",
    "",
    "[Desktop Action]",
    "Name=New window",
  ].join("\n");
  const override = buildLinuxDesktopOverride("google-chrome", LINUX_FLAGS, system);
  assert.ok(
    override.includes(`Exec=google-chrome ${LINUX_FLAGS.join(" ")} ${RELAUNCH_RESTORE_FLAG} %U`),
  );
  assert.ok(override.includes("Name=Google Chrome (system copy)"));
  assert.ok(override.includes("Icon=google-chrome"));
  assert.ok(override.includes("Categories=Network;WebBrowser;Extra;"));
  const minimal = buildLinuxDesktopOverride("chromium", LINUX_FLAGS, undefined);
  assert.ok(minimal.startsWith("[Desktop Entry]\nType=Application\nName=Chromium\n"));
  assert.ok(minimal.includes(`Exec=chromium ${LINUX_FLAGS.join(" ")} ${RELAUNCH_RESTORE_FLAG} %U`));
});

test("writing the Linux override twice updates the single entry instead of duplicating it", async () => {
  const home = await mkdtemp(join(tmpdir(), "graft-linux-desktop-"));
  try {
    const path = await writeLinuxChromeDesktopOverride({
      homeDirectory: home,
      binary: "chromium",
      flags: LINUX_FLAGS,
    });
    assert.equal(path, join(home, ".local", "share", "applications", "chromium.desktop"));
    const first = await readFile(path, "utf8");
    await writeLinuxChromeDesktopOverride({
      homeDirectory: home,
      binary: "chromium",
      flags: LINUX_FLAGS,
    });
    const second = await readFile(path, "utf8");
    assert.equal(second, first);
    assert.equal(second.match(/^Exec=/gm).length, 1);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

function fakeFlow(sequence) {
  const runs = [];
  const launches = [];
  let index = 0;
  return {
    runs,
    launches,
    run: async (argv) => {
      runs.push(argv);
      return 0;
    },
    launch: async (argv) => {
      launches.push(argv);
    },
    isRunning: async () => sequence[Math.min(index++, sequence.length - 1)],
    sleep: async () => undefined,
  };
}

test("the full flow relaunches through the macOS bundle after a graceful quit", async () => {
  const home = await mkdtemp(join(tmpdir(), "graft-relaunch-mac-"));
  try {
    const flow = fakeFlow([true, true, false]);
    const relauncher = createChromeRelauncher({ platform: "darwin", homeDirectory: home, ...flow });
    assert.deepEqual(await relauncher.relaunchChromeWithFlags(), { status: "relaunched" });
    assert.deepEqual(flow.runs, [chromeQuitArgv("darwin")]);
    assert.deepEqual(flow.launches, [
      macLauncherLaunchArgv(join(home, "Applications", "Graft Chrome.app")),
    ]);
    assert.ok(existsSync(join(home, "Applications", "Graft Chrome.app", "Contents", "Info.plist")));
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("the full flow patches Windows shortcuts, then launches chrome.exe when Chrome was not running", async () => {
  const flow = fakeFlow([false]);
  const env = { ProgramFiles: "C:\\PF", APPDATA: "C:\\A", USERPROFILE: "C:\\U" };
  const relauncher = createChromeRelauncher({
    platform: "win32",
    env,
    fileExists: () => true,
    ...flow,
  });
  assert.deepEqual(await relauncher.relaunchChromeWithFlags(), { status: "relaunched" });
  assert.equal(flow.runs.length, 1);
  assert.equal(flow.runs[0].command, "powershell.exe");
  assert.deepEqual(flow.launches, [
    {
      command: "C:\\PF\\Google\\Chrome\\Application\\chrome.exe",
      args: [...WIN32_FLAGS, RELAUNCH_RESTORE_FLAG],
    },
  ]);
});

test("the full flow writes the Linux override and relaunches the detected binary", async () => {
  const home = await mkdtemp(join(tmpdir(), "graft-relaunch-linux-"));
  try {
    const flow = fakeFlow([true, false]);
    const relauncher = createChromeRelauncher({
      platform: "linux",
      homeDirectory: home,
      findExecutable: (name) => name === "chromium",
      readSystemDesktop: async () => undefined,
      ...flow,
    });
    assert.deepEqual(await relauncher.relaunchChromeWithFlags(), { status: "relaunched" });
    assert.deepEqual(flow.runs, [chromeQuitArgv("linux")]);
    assert.deepEqual(flow.launches, [
      { command: "chromium", args: [...LINUX_FLAGS, RELAUNCH_RESTORE_FLAG] },
    ]);
    const desktop = await readFile(
      join(home, ".local", "share", "applications", "chromium.desktop"),
      "utf8",
    );
    assert.ok(
      desktop.includes(`Exec=chromium ${LINUX_FLAGS.join(" ")} ${RELAUNCH_RESTORE_FLAG} %U`),
    );
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("a quit that never completes aborts: no launch, no force-kill", async () => {
  const flow = fakeFlow([true]);
  const relauncher = createChromeRelauncher({
    platform: "linux",
    homeDirectory: join(tmpdir(), "graft-relaunch-abort-unused"),
    prepareLauncher: async () => "google-chrome",
    quitTimeoutMs: 25,
    pollIntervalMs: 5,
    now: (() => {
      let tick = 0;
      return () => (tick += 10);
    })(),
    ...flow,
  });
  await assert.rejects(relauncher.relaunchChromeWithFlags(), /did not quit within 5 seconds/);
  assert.deepEqual(flow.launches, []);
  assert.deepEqual(flow.runs, [chromeQuitArgv("linux")]);
});

test("concurrent relaunches are single-flight; the second call changes nothing", async () => {
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  const prepared = [];
  const flow = fakeFlow([false]);
  const relauncher = createChromeRelauncher({
    platform: "linux",
    prepareLauncher: async () => {
      prepared.push(1);
      await gate;
      return "google-chrome";
    },
    ...flow,
  });
  const first = relauncher.relaunchChromeWithFlags();
  assert.deepEqual(await relauncher.relaunchChromeWithFlags(), { status: "already-running" });
  release();
  assert.deepEqual(await first, { status: "relaunched" });
  assert.equal(prepared.length, 1);
  assert.equal(flow.launches.length, 1);
});

test("Verify re-runs the flags probe and reports presence honestly", async () => {
  assert.deepEqual(await verifyChromeFlags({ refresh: async () => [], current: () => [] }), {
    verified: true,
    missing: [],
  });
  assert.deepEqual(
    await verifyChromeFlags({
      refresh: async () => ["--silent-debugger-extension-api"],
      current: () => ["--silent-debugger-extension-api"],
    }),
    { verified: false, missing: ["--silent-debugger-extension-api"] },
  );
});
