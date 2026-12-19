import assert from "node:assert/strict";
import test from "node:test";
import {
  CHROME_FLAGS,
  CHROME_LAUNCH_FLAGS,
  chromeFlagSummary,
  chromeFlagsFor,
  chromeLaunchArgv,
  chromeRelaunchCommand,
  mergeChromeFlags,
  missingChromeFlags,
} from "../dist/index.js";

const WINDOWS_FLAG = "--disable-features=CalculateNativeWinOcclusion";

test("the only normal launch recommendation is the optional debugger banner flag", () => {
  assert.deepEqual(CHROME_FLAGS, ["--silent-debugger-extension-api"]);
  for (const item of CHROME_LAUNCH_FLAGS) assert.ok(item.purpose.length > 0);
});

test("merging folds into an existing --disable-features list and never duplicates", () => {
  const merged = mergeChromeFlags(
    ["--profile-directory=A", "--disable-features=Foo"],
    [WINDOWS_FLAG],
  );
  assert.deepEqual(
    merged.filter((arg) => arg.startsWith("--disable-features=")),
    ["--disable-features=Foo,CalculateNativeWinOcclusion"],
  );
  assert.equal(merged[0], "--profile-directory=A");
  assert.deepEqual(mergeChromeFlags(merged, [WINDOWS_FLAG]), merged);
  const twoLists = mergeChromeFlags(["--disable-features=A", "--disable-features=B,A"]);
  assert.deepEqual(
    twoLists.filter((arg) => arg.startsWith("--disable-features=")),
    ["--disable-features=A,B"],
  );
});

test("missing-flag detection reads the feature inside a merged list", () => {
  const line = "chrome --disable-features=Foo,CalculateNativeWinOcclusion";
  assert.deepEqual(missingChromeFlags([line], [WINDOWS_FLAG]), []);
  assert.deepEqual(missingChromeFlags(["chrome --disable-features=Foo"]), CHROME_FLAGS);
  assert.deepEqual(missingChromeFlags([]), CHROME_FLAGS);
  assert.deepEqual(missingChromeFlags(["chrome --silent-debugger-extension-api-x"]), CHROME_FLAGS);
});

test("the relaunch command is copy-pasteable on each OS, without another OS's flags", () => {
  const mac = CHROME_FLAGS.filter((flag) => flag !== WINDOWS_FLAG).join(" ");
  assert.equal(chromeRelaunchCommand("darwin"), `open -na "Google Chrome" --args ${mac}`);
  assert.equal(chromeRelaunchCommand("MacIntel"), `open -na "Google Chrome" --args ${mac}`);
  assert.equal(chromeRelaunchCommand("linux"), `google-chrome ${mac}`);
  assert.equal(
    chromeRelaunchCommand("win32"),
    `Start-Process chrome.exe -ArgumentList ${CHROME_FLAGS.map((f) => `'${f}'`).join(",")}`,
  );
  assert.equal(chromeRelaunchCommand("Windows"), chromeRelaunchCommand("win32"));
});

test("the launch argv spawns Chrome with the silent debugger flag on every OS, no shell needed", () => {
  const mac = chromeLaunchArgv("darwin");
  assert.equal(mac.command, "open");
  assert.deepEqual(mac.args.slice(0, 3), ["-na", "Google Chrome", "--args"]);
  assert.ok(mac.args.includes("--silent-debugger-extension-api"));
  assert.ok(!mac.args.some((arg) => arg === WINDOWS_FLAG), "no Windows flag on macOS");

  const linux = chromeLaunchArgv("linux");
  assert.deepEqual(linux, {
    command: "google-chrome",
    args: CHROME_FLAGS.filter((flag) => flag !== WINDOWS_FLAG),
  });

  const win = chromeLaunchArgv("win32");
  assert.equal(win.command, "chrome.exe");
  assert.deepEqual(win.args, [...CHROME_FLAGS]);

  // Caller flags merge instead of duplicating: a repeated silent flag appears exactly once,
  // and two --disable-features lists fold into one.
  const merged = chromeLaunchArgv("linux", [
    "--profile-directory=A",
    "--silent-debugger-extension-api",
    "--disable-features=Foo",
    WINDOWS_FLAG,
  ]);
  assert.equal(merged.args[0], "--profile-directory=A");
  assert.deepEqual(
    merged.args.filter((arg) => arg.startsWith("--disable-features=")),
    ["--disable-features=Foo,CalculateNativeWinOcclusion"],
  );
  assert.equal(
    merged.args.filter((arg) => arg === "--silent-debugger-extension-api").length,
    1,
    "the silent debugger flag appears exactly once",
  );
});

test("the optional notice is the same on every platform and uses plain words", () => {
  assert.deepEqual(
    chromeFlagsFor("darwin"),
    CHROME_FLAGS.filter((f) => f !== WINDOWS_FLAG),
  );
  assert.deepEqual(
    chromeFlagsFor("linux"),
    CHROME_FLAGS.filter((f) => f !== WINDOWS_FLAG),
  );
  assert.deepEqual(chromeFlagsFor("win32"), [...CHROME_FLAGS]);
  for (const item of CHROME_LAUNCH_FLAGS) {
    assert.ok(item.summary.length > 0);
    assert.equal(chromeFlagSummary(item.flag), item.summary);
  }
  assert.equal(chromeFlagSummary(WINDOWS_FLAG), WINDOWS_FLAG);
  assert.equal(chromeFlagSummary("--not-a-flag"), "--not-a-flag");
});
