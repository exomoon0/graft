import { execFile, spawn } from "node:child_process";
import { accessSync, constants, existsSync } from "node:fs";
import { chmod, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, win32 } from "node:path";
import { chromeFlagsFor, chromePlatform, mergeChromeFlags } from "@graft/protocol";
import type { ChromeFlagsProbe } from "./chrome-flags-probe.js";

/**
 * Permanent one-click Chrome relaunch with Graft's flags. The flags come only from
 * the single list the copy-paste relaunch command uses (`chromeFlagsFor` in
 * @graft/protocol); this module adds nothing of its own except
 * `--restore-last-session`, always last. Every spawn is an argv array with no shell,
 * and the endpoint behind this service takes no path or flag parameters from the
 * caller. A permanent launcher is left behind (macOS app bundle, Windows shortcut
 * flags, Linux desktop override) so later launches from the pinned icon keep them.
 */

export interface RelaunchArgv {
  command: string;
  args: string[];
}

export const RELAUNCH_RESTORE_FLAG = "--restore-last-session";
export const RELAUNCH_QUIT_TIMEOUT_MS = 5_000;
const POLL_INTERVAL_MS = 100;

/** The exact Linux process-name pattern for the graceful quit signal. */
export const LINUX_CHROME_PKILL_PATTERN = "(google-chrome|chromium|/chrome)";

function withRestoreLast(flags: readonly string[]): string[] {
  return [
    ...mergeChromeFlags([], flags).filter((flag) => flag !== RELAUNCH_RESTORE_FLAG),
    RELAUNCH_RESTORE_FLAG,
  ];
}

/** Standard Program Files location, used because no existing resolver exists in the codebase. */
export function windowsChromeExePath(env: NodeJS.ProcessEnv = process.env): string {
  const root = env.ProgramFiles || env.PROGRAMFILES || "C:\\Program Files";
  return `${root}\\Google\\Chrome\\Application\\chrome.exe`;
}

/** The launch argv per platform: macOS opens the app by name, Windows and Linux run the binary. */
export function relaunchChromeArgv(
  platform: string = process.platform,
  flags: readonly string[] = chromeFlagsFor(platform),
  env: NodeJS.ProcessEnv = process.env,
  linuxBinary = "google-chrome",
): RelaunchArgv {
  const merged = withRestoreLast(flags);
  const os = chromePlatform(platform);
  if (os === "darwin")
    return { command: "open", args: ["-a", "Google Chrome", "--args", ...merged] };
  if (os === "win32") return { command: windowsChromeExePath(env), args: merged };
  return { command: linuxBinary, args: merged };
}

/** The graceful quit argv per platform. Windows is `taskkill` with no `/F` force flag. */
export function chromeQuitArgv(platform: string = process.platform): RelaunchArgv {
  const os = chromePlatform(platform);
  if (os === "darwin")
    return { command: "osascript", args: ["-e", 'tell application "Google Chrome" to quit'] };
  if (os === "win32") return { command: "taskkill", args: ["/IM", "chrome.exe"] };
  return { command: "pkill", args: ["-TERM", "-f", LINUX_CHROME_PKILL_PATTERN] };
}

// ---------------------------------------------------------------------------
// macOS launcher bundle: ~/Applications/Graft Chrome.app
// ---------------------------------------------------------------------------

export const MAC_LAUNCHER_APP_NAME = "Graft Chrome.app";
export const MAC_LAUNCHER_EXECUTABLE = "graft-chrome";

export function macChromeLauncherPath(homeDirectory: string = homedir()): string {
  return join(homeDirectory, "Applications", MAC_LAUNCHER_APP_NAME);
}

/** Relaunching through the bundle: the script inside adds the flags, `--args` carries the restore flag. */
export function macLauncherLaunchArgv(bundlePath: string): RelaunchArgv {
  return { command: "open", args: [bundlePath, "--args", RELAUNCH_RESTORE_FLAG] };
}

export interface MacLauncherFiles {
  plist: string;
  script: string;
}

/** Deterministic bundle contents: fixed plist and a script that execs Chrome with the flags. */
export function macChromeLauncherFiles(
  flags: readonly string[] = chromeFlagsFor("darwin"),
): MacLauncherFiles {
  const plist = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    "<dict>",
    "\t<key>CFBundleName</key>",
    "\t<string>Graft Chrome</string>",
    "\t<key>CFBundleDisplayName</key>",
    "\t<string>Graft Chrome</string>",
    "\t<key>CFBundleIdentifier</key>",
    "\t<string>dev.graft.chrome-launcher</string>",
    "\t<key>CFBundleExecutable</key>",
    `\t<string>${MAC_LAUNCHER_EXECUTABLE}</string>`,
    "\t<key>CFBundlePackageType</key>",
    "\t<string>APPL</string>",
    "\t<key>CFBundleShortVersionString</key>",
    "\t<string>1.0</string>",
    "</dict>",
    "</plist>",
    "",
  ].join("\n");
  const quoted = flags.map((flag) => `'${flag}'`).join(" ");
  const script = `#!/bin/sh\nexec open -a "Google Chrome" --args ${quoted} "$@"\n`;
  return { plist, script };
}

/** Creates or updates the bundle in place; re-running writes byte-identical files. */
export async function writeMacChromeLauncher(
  homeDirectory: string = homedir(),
  flags: readonly string[] = chromeFlagsFor("darwin"),
): Promise<string> {
  const bundle = macChromeLauncherPath(homeDirectory);
  const macos = join(bundle, "Contents", "MacOS");
  await mkdir(macos, { recursive: true });
  const files = macChromeLauncherFiles(flags);
  await writeFile(join(bundle, "Contents", "Info.plist"), files.plist);
  const scriptPath = join(macos, MAC_LAUNCHER_EXECUTABLE);
  await writeFile(scriptPath, files.script);
  await chmod(scriptPath, 0o755);
  return bundle;
}

// ---------------------------------------------------------------------------
// Windows shortcut patching: fixed candidate .lnk paths, PowerShell COM, no input
// ---------------------------------------------------------------------------

/** The only shortcut locations ever patched: Desktop, Start Menu, and the Taskbar pin. */
export function windowsChromeShortcutCandidates(env: NodeJS.ProcessEnv = process.env): string[] {
  const appData = env.APPDATA;
  const userProfile = env.USERPROFILE;
  const candidates: string[] = [];
  if (userProfile) candidates.push(win32.join(userProfile, "Desktop", "Google Chrome.lnk"));
  if (appData) {
    candidates.push(
      win32.join(appData, "Microsoft", "Windows", "Start Menu", "Programs", "Google Chrome.lnk"),
      win32.join(
        appData,
        "Microsoft",
        "Internet Explorer",
        "Quick Launch",
        "User Pinned",
        "Taskbar",
        "Google Chrome.lnk",
      ),
    );
  }
  return candidates;
}

/**
 * Appends the flags a shortcut's Arguments lack, idempotently; a
 * `--disable-features=` token merges into one instead of duplicating.
 */
export function appendChromeFlagsToArguments(
  argumentsText: string,
  flags: readonly string[],
): string {
  const tokens = argumentsText.split(/\s+/).filter(Boolean);
  return mergeChromeFlags(tokens, flags).join(" ");
}

function powershellQuote(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

/**
 * The shortcut patch as a fixed PowerShell argv. The script embeds only the fixed
 * candidate paths and the fixed flags; it skips missing shortcuts and shortcuts
 * whose target is not chrome.exe, and appends each flag only when absent.
 */
export function windowsShortcutPatchArgv(
  candidates: readonly string[],
  flags: readonly string[],
): RelaunchArgv {
  const script = [
    "$shell = New-Object -ComObject WScript.Shell",
    `$flags = @(${flags.map(powershellQuote).join(", ")})`,
    `foreach ($path in @(${candidates.map(powershellQuote).join(", ")})) {`,
    "  if (-not (Test-Path -LiteralPath $path)) { continue }",
    "  $shortcut = $shell.CreateShortcut($path)",
    "  if ($shortcut.TargetPath -notlike '*chrome.exe') { continue }",
    "  $arguments = $shortcut.Arguments",
    "  foreach ($flag in $flags) {",
    "    if ($flag -like '--disable-features=*') {",
    "      $wanted = $flag.Substring('--disable-features='.Length)",
    "      if ($arguments -match '--disable-features=([^\\s]+)') {",
    "        $list = $Matches[1] -split ','",
    "        if ($list -notcontains $wanted) { $arguments = $arguments -replace '--disable-features=[^\\s]+', ('--disable-features=' + (($list + $wanted) -join ',')) }",
    "      } elseif (($arguments -split '\\s+') -notcontains $flag) { $arguments = ($arguments + ' ' + $flag).Trim() }",
    "    } elseif (($arguments -split '\\s+') -notcontains $flag) { $arguments = ($arguments + ' ' + $flag).Trim() }",
    "  }",
    "  $shortcut.Arguments = $arguments",
    "  $shortcut.Save()",
    "}",
  ].join("\n");
  return {
    command: "powershell.exe",
    args: ["-NoProfile", "-NonInteractive", "-Command", script],
  };
}

// ---------------------------------------------------------------------------
// Linux desktop override: ~/.local/share/applications/<id>.desktop
// ---------------------------------------------------------------------------

/** Detection order for the installed Chrome/Chromium binary. */
export const LINUX_CHROME_BINARIES = ["google-chrome", "chromium", "chromium-browser"] as const;

export function detectLinuxChromeBinary(
  findExecutable: (name: string) => boolean = (name) => findOnPath(name),
): string {
  return LINUX_CHROME_BINARIES.find((name) => findExecutable(name)) ?? "google-chrome";
}

export function linuxDesktopFileName(binary: string): string {
  return binary === "google-chrome" ? "google-chrome.desktop" : "chromium.desktop";
}

function desktopEntryValue(content: string, key: string): string | undefined {
  let inEntry = false;
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.startsWith("[")) inEntry = trimmed === "[Desktop Entry]";
    else if (inEntry && trimmed.startsWith(`${key}=`)) return trimmed.slice(key.length + 1);
  }
  return undefined;
}

/**
 * The user override entry: Name/Icon/Categories carry over from the system desktop
 * file when one is readable, otherwise a minimal valid entry is written. The Exec
 * line is always `<binary> <flags> --restore-last-session %U`.
 */
export function buildLinuxDesktopOverride(
  binary: string,
  flags: readonly string[] = chromeFlagsFor("linux"),
  systemDesktopContent?: string | undefined,
): string {
  const exec = [binary, ...withRestoreLast(flags), "%U"].join(" ");
  const name =
    (systemDesktopContent && desktopEntryValue(systemDesktopContent, "Name")) ||
    (binary === "google-chrome" ? "Google Chrome" : "Chromium");
  const icon = (systemDesktopContent && desktopEntryValue(systemDesktopContent, "Icon")) || binary;
  const categories =
    (systemDesktopContent && desktopEntryValue(systemDesktopContent, "Categories")) ||
    "Network;WebBrowser;";
  return [
    "[Desktop Entry]",
    "Type=Application",
    `Name=${name}`,
    `Exec=${exec}`,
    `Icon=${icon}`,
    `Categories=${categories}`,
    "Terminal=false",
    "",
  ].join("\n");
}

/** Writes (or deterministically rewrites) the override; the file holds exactly one entry. */
export async function writeLinuxChromeDesktopOverride(options: {
  homeDirectory?: string | undefined;
  binary: string;
  flags?: readonly string[] | undefined;
  systemDesktopContent?: string | undefined;
}): Promise<string> {
  const home = options.homeDirectory ?? homedir();
  const directory = join(home, ".local", "share", "applications");
  await mkdir(directory, { recursive: true });
  const path = join(directory, linuxDesktopFileName(options.binary));
  await writeFile(
    path,
    buildLinuxDesktopOverride(options.binary, options.flags, options.systemDesktopContent),
  );
  return path;
}

// ---------------------------------------------------------------------------
// The relaunch flow
// ---------------------------------------------------------------------------

export type RelaunchStatus = "relaunched" | "already-running";

export interface RelaunchDeps {
  platform?: string;
  flags?: readonly string[];
  env?: NodeJS.ProcessEnv;
  homeDirectory?: string;
  /** Runs one argv-array command to completion; resolves with its exit code. */
  run?: (argv: RelaunchArgv) => Promise<number>;
  /**
   * Starts the browser and resolves once the OS has the process; the browser itself
   * keeps running long after a relaunch answers, so its exit is never awaited.
   */
  launch?: (argv: RelaunchArgv) => Promise<void>;
  /** Whether a Chrome process is visible right now. */
  isRunning?: (platform: string) => Promise<boolean>;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  quitTimeoutMs?: number;
  pollIntervalMs?: number;
  /** Windows only: narrows the launch command to an existing chrome.exe, when present. */
  fileExists?: (path: string) => boolean;
  /** Linux only: locates an installed Chrome/Chromium binary by name. */
  findExecutable?: (name: string) => boolean;
  /** Linux only: reads the system desktop file the override is based on, when readable. */
  readSystemDesktop?: (desktopFileName: string) => Promise<string | undefined>;
  /** Replaces the permanent-launcher step entirely (tests); returns platform data for the launch. */
  prepareLauncher?: (platform: string, flags: readonly string[]) => Promise<string | undefined>;
}

export interface ChromeRelaucher {
  relaunchChromeWithFlags(): Promise<{ status: RelaunchStatus }>;
}

/**
 * Permanent launcher first (macOS bundle / Linux override before the quit, Windows
 * shortcut patch right after the quit signal), then graceful quit, poll for exit up
 * to the timeout, then launch. If Chrome is not running at the start the quit phase
 * is skipped and it launches directly. If the quit does not complete inside the poll
 * window the relaunch aborts: no second instance is launched and nothing is
 * force-killed (the launcher file may already exist; it is idempotent). Concurrent
 * calls are single-flight: a second call while one is running resolves
 * `already-running` without touching anything.
 */
export function createChromeRelauncher(deps: RelaunchDeps = {}): ChromeRelaucher {
  let inFlight = false;
  const platform = deps.platform ?? process.platform;
  const os = chromePlatform(platform);
  const env = deps.env ?? process.env;
  const flags = deps.flags ?? chromeFlagsFor(platform);
  const run = deps.run ?? runArgv;
  const launch = deps.launch ?? spawnLaunch;
  const isRunning = deps.isRunning ?? isChromeRunning;
  const sleep = deps.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
  const now = deps.now ?? Date.now;
  const quitTimeoutMs = deps.quitTimeoutMs ?? RELAUNCH_QUIT_TIMEOUT_MS;
  const pollIntervalMs = deps.pollIntervalMs ?? POLL_INTERVAL_MS;

  async function prepare(): Promise<string | undefined> {
    if (deps.prepareLauncher) return deps.prepareLauncher(platform, flags);
    if (os === "darwin") return writeMacChromeLauncher(deps.homeDirectory, flags);
    if (os === "win32") {
      await run(windowsShortcutPatchArgv(windowsChromeShortcutCandidates(env), flags));
      return undefined;
    }
    const binary = detectLinuxChromeBinary(
      deps.findExecutable ?? ((name) => findOnPath(name, env)),
    );
    const systemDesktopContent = deps.readSystemDesktop
      ? await deps.readSystemDesktop(linuxDesktopFileName(binary))
      : await readSystemDesktopFile(linuxDesktopFileName(binary));
    await writeLinuxChromeDesktopOverride({
      homeDirectory: deps.homeDirectory,
      binary,
      flags,
      systemDesktopContent,
    });
    return binary;
  }

  async function relaunchChromeWithFlags(): Promise<{ status: RelaunchStatus }> {
    if (inFlight) return { status: "already-running" };
    inFlight = true;
    try {
      const runningAtStart = await isRunning(platform);
      let prepared: string | undefined;
      if (os !== "win32") prepared = await prepare();
      if (runningAtStart) {
        await run(chromeQuitArgv(platform));
        if (os === "win32") prepared = await prepare();
        const deadline = now() + quitTimeoutMs;
        while (await isRunning(platform)) {
          if (now() >= deadline)
            throw new Error(
              "Chrome did not quit within 5 seconds, so nothing new was started. Quit Chrome yourself, then try again.",
            );
          await sleep(pollIntervalMs);
        }
      } else if (os === "win32") {
        prepared = await prepare();
      }
      await launch(launchArgvFor(prepared));
      return { status: "relaunched" };
    } finally {
      inFlight = false;
    }
  }

  function launchArgvFor(prepared: string | undefined): RelaunchArgv {
    if (os === "darwin" && prepared) return macLauncherLaunchArgv(prepared);
    if (os === "linux")
      return relaunchChromeArgv(platform, flags, env, prepared || "google-chrome");
    const argv = relaunchChromeArgv(platform, flags, env);
    if (os === "win32") argv.command = resolveWindowsChrome(argv.command);
    return argv;
  }

  function resolveWindowsChrome(built: string): string {
    const exists = deps.fileExists ?? existsSync;
    const candidates = [
      built,
      env["ProgramFiles(x86)"]
        ? `${env["ProgramFiles(x86)"]}\\Google\\Chrome\\Application\\chrome.exe`
        : undefined,
      env.LOCALAPPDATA ? `${env.LOCALAPPDATA}\\Google\\Chrome\\Application\\chrome.exe` : undefined,
    ].filter((candidate): candidate is string => Boolean(candidate));
    return candidates.find((candidate) => exists(candidate)) ?? built;
  }

  return { relaunchChromeWithFlags };
}

/** Re-runs the existing flags probe and reports whether every required flag is present. */
export async function verifyChromeFlags(
  probe: ChromeFlagsProbe,
): Promise<{ verified: boolean; missing: string[] }> {
  const missing = await probe.refresh();
  return { verified: missing.length === 0, missing: [...missing] };
}

function findOnPath(name: string, env: NodeJS.ProcessEnv = process.env): boolean {
  for (const directory of (env.PATH ?? "").split(":").filter(Boolean)) {
    try {
      accessSync(join(directory, name), constants.X_OK);
      return true;
    } catch {
      /* Not in this directory. */
    }
  }
  return false;
}

async function readSystemDesktopFile(desktopFileName: string): Promise<string | undefined> {
  for (const directory of ["/usr/share/applications", "/usr/local/share/applications"]) {
    try {
      return await readFile(join(directory, desktopFileName), "utf8");
    } catch {
      /* Try the next location. */
    }
  }
  return undefined;
}

function runArgv(argv: RelaunchArgv): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn(argv.command, argv.args, { shell: false, stdio: "ignore" });
    child.once("error", reject);
    child.once("close", (code) => resolve(code ?? 0));
  });
}

function spawnLaunch(argv: RelaunchArgv): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(argv.command, argv.args, { shell: false, stdio: "ignore" });
    child.once("error", reject);
    child.once("spawn", () => {
      child.unref();
      resolve();
    });
  });
}

/**
 * Process visibility reusing the detection the flags probe already uses: macOS and
 * Linux scan full command lines for Chrome, Windows the CimInstance query.
 */
async function isChromeRunning(platform: string): Promise<boolean> {
  const commandLines = await readChromeCommandLines(platform);
  if (chromePlatform(platform) === "win32") return commandLines.length > 0;
  return commandLines.some((line) => /Google Chrome|Chromium|chrome/i.test(line));
}

async function readChromeCommandLines(platform: string): Promise<string[]> {
  const os = chromePlatform(platform);
  try {
    if (os === "win32")
      return await execLines("powershell.exe", [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "Get-CimInstance Win32_Process -Filter \"Name='chrome.exe'\" | Select-Object -ExpandProperty CommandLine",
      ]);
    if (os === "darwin") return await execLines("ps", ["-axo", "command"]);
    const lines: string[] = [];
    for (const entry of await readdir("/proc").catch(() => [])) {
      if (!/^\d+$/.test(entry)) continue;
      const text = await readFile(join("/proc", entry, "cmdline"), "utf8").catch(() => "");
      const command = text.split("\0").filter(Boolean).join(" ");
      if (/chrome/i.test(command) && command.includes("--")) lines.push(command);
    }
    return lines;
  } catch {
    return [];
  }
}

function execLines(file: string, args: string[]): Promise<string[]> {
  return new Promise((resolve) => {
    execFile(file, args, { timeout: 2_000 }, (error, stdout) =>
      resolve(
        error
          ? []
          : String(stdout)
              .split(/\r?\n/)
              .map((line) => line.trim())
              .filter(Boolean),
      ),
    );
  });
}

/** The shared service behind the `chrome.relaunch` daemon command. */
export const relaunchChromeWithFlags = createChromeRelauncher().relaunchChromeWithFlags;
