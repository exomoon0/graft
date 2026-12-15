import { spawn, type ChildProcess } from "node:child_process";
import { createServer } from "node:net";
import { access, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { constants } from "node:fs";
import { dirname, join, posix, resolve, win32 } from "node:path";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";
import { profileNotRunningHint } from "./hints.js";

// Named Chrome profiles for parallel workers. Each profile is its own --user-data-dir Chrome
// (its own cookies/auth, no bleed) with the Graft extension loaded, managed through a small
// state file and a pidfile in Graft's data directory. Launching a running profile reuses it;
// stopping kills only that profile's Chrome. Ports are probed free before use, never assumed.

export interface ManagedProfile {
  name: string;
  userDataDir: string;
  port: number;
  pid?: number | undefined;
  clientInstanceId?: string | undefined;
  createdAt: number;
  launchedAt?: number | undefined;
}

export type ProfileStatus = "running" | "stopped";

export interface ProfileEntry extends ManagedProfile {
  status: ProfileStatus;
  reused?: boolean;
}

export interface LaunchOptions {
  headless?: boolean;
  port?: number | undefined;
  waitMs?: number;
  /** Page opened instead of about:blank (http/https or about:blank only). */
  startUrl?: string;
  /** Load the Graft extension (default true; the sandbox profile passes false). */
  loadExtension?: boolean;
}

export interface StopResult {
  name: string;
  wasRunning: boolean;
  stopped: boolean;
}

/** Everything the manager needs from the outside world, injectable for tests (no real Chrome). */
export interface ProfileDeps {
  dataDir: string;
  spawnChrome?: (file: string, args: string[]) => ChildProcess;
  killPid?: (pid: number, signal: NodeJS.Signals) => void;
  isAlive?: (pid: number) => boolean;
  probePort?: (port: number) => Promise<boolean>;
  findChrome?: () => Promise<string | undefined>;
  extensionDir?: () => Promise<string | undefined>;
  readInstanceId?: (port: number) => Promise<string | undefined>;
  fetchJson?: (url: string, init?: { method?: string }) => Promise<unknown>;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  /** Asks Chrome to close itself over CDP (flushes storage like a user quitting). */
  gracefulClose?: (port: number) => Promise<boolean>;
}

const STATE_FILE = "profiles.json";
const NAMES_FILE = "browser-names.json";
const PID_FILE = "graft-chrome.pid";
const INSTANCE_KEY = "graft-client-instance-id";
const PORT_BASE = 21_000;
const PORT_SPAN = 6_000;
const STOP_GRACE_MS = 3_000;

type State = { profiles: Record<string, ManagedProfile> };

/** A profile name is one safe directory segment: letters, digits, dash, underscore. */
export function validateProfileName(name: string | undefined): string {
  const checked = String(name ?? "")
    .trim()
    .toLowerCase();
  if (!/^[a-z0-9][a-z0-9_-]{0,31}$/.test(checked))
    throw new Error(
      "Usage: graft browsers <create|launch|stop> <name> (a-z, 0-9, - and _, up to 32 characters).",
    );
  return checked;
}

/** The deterministic first-choice debugging port for a name; launch probes forward from it. */
export function preferredPort(name: string): number {
  let hash = 0;
  for (const char of name) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return PORT_BASE + (hash % PORT_SPAN);
}

export function profileNotRunning(name: string): string {
  return profileNotRunningHint(name);
}

export class ProfileManager {
  private readonly deps: Required<
    Pick<
      ProfileDeps,
      | "isAlive"
      | "probePort"
      | "findChrome"
      | "extensionDir"
      | "readInstanceId"
      | "sleep"
      | "now"
      | "killPid"
    >
  > &
    ProfileDeps;

  constructor(deps: ProfileDeps) {
    this.deps = {
      ...deps,
      isAlive: deps.isAlive ?? defaultIsAlive,
      probePort: deps.probePort ?? probeTcpPort,
      findChrome: deps.findChrome ?? findChromeBinary,
      extensionDir: deps.extensionDir ?? defaultExtensionDir,
      readInstanceId: deps.readInstanceId ?? readInstanceIdFromChrome,
      sleep: deps.sleep ?? ((ms) => new Promise((done) => setTimeout(done, ms))),
      now: deps.now ?? Date.now,
      killPid: deps.killPid ?? defaultKillPid,
    };
  }

  get dataDir(): string {
    return this.deps.dataDir;
  }

  /** Creates the profile's folder and state entry. Idempotent: an existing profile is kept. */
  async create(name: string): Promise<ProfileEntry> {
    const checked = validateProfileName(name);
    const state = await this.readState();
    const existing = state.profiles[checked];
    if (existing) return this.withStatus(existing);
    const userDataDir = join(this.deps.dataDir, "chrome-profiles", checked);
    await mkdir(userDataDir, { recursive: true });
    const entry: ManagedProfile = {
      name: checked,
      userDataDir,
      port: preferredPort(checked),
      createdAt: this.deps.now(),
    };
    state.profiles[checked] = entry;
    await this.writeState(state);
    return this.withStatus(entry);
  }

  /**
   * Launches the profile's Chrome, or reuses it when already running (focuses its first page
   * instead of double-launching). The port is probed free first; a busy explicit port fails
   * with the exact retry, never by stealing another process's port.
   */
  async launch(name: string, options: LaunchOptions = {}): Promise<ProfileEntry> {
    const checked = validateProfileName(name);
    const listed = (await this.readState()).profiles[checked];
    let entry: ManagedProfile = listed ?? (await this.create(checked));
    if (entry.pid !== undefined && this.deps.isAlive(entry.pid)) {
      await this.focus(entry).catch(() => undefined);
      return { ...this.withStatus(entry), reused: true };
    }
    const port = await this.allocatePort(entry, options.port);
    const chrome = await this.deps.findChrome();
    if (!chrome)
      throw new Error(
        "No Chrome found. Set GRAFT_CHROME_BIN=<path to Chrome> (or CHROME_PATH), then retry.",
      );
    entry = { ...entry, port, pid: undefined, launchedAt: this.deps.now() };
    const args = await this.chromeArgs(entry, options);
    const child = (this.deps.spawnChrome ?? defaultSpawn)(chrome, args);
    const pid = child.pid;
    if (pid === undefined)
      throw new Error(
        `Chrome did not start for ${checked}. Retry: graft browsers launch ${checked}.`,
      );
    entry = { ...entry, pid };
    child.unref();
    await mkdir(entry.userDataDir, { recursive: true });
    await writeFile(join(entry.userDataDir, PID_FILE), `${pid}\n`).catch(() => undefined);
    const state = await this.readState();
    state.profiles[checked] = entry;
    await this.writeState(state);
    await this.waitForChrome(entry, options.waitMs ?? 10_000);
    const instanceId = await this.deps.readInstanceId(entry.port).catch(() => undefined);
    if (instanceId) {
      entry = { ...entry, clientInstanceId: instanceId };
      const fresh = await this.readState();
      if (fresh.profiles[checked]) fresh.profiles[checked] = entry;
      await this.writeState(fresh);
      await bindBrowserName(this.deps.dataDir, instanceId, checked).catch(() => undefined);
    }
    return this.withStatus(entry);
  }

  /**
   * Stops only this profile's Chrome. First asks Chrome to close itself over CDP, which
   * flushes storage the way a user quitting does; a signal alone can lose unflushed writes.
   * Falls back to SIGTERM to the main pid, then SIGKILL to the group.
   */
  async stop(name: string, graceMs = STOP_GRACE_MS): Promise<StopResult> {
    const checked = validateProfileName(name);
    const state = await this.readState();
    const entry = state.profiles[checked];
    if (!entry) throw new Error(profileNotRunningHint(checked));
    const pid = entry.pid ?? (await this.readPidFile(entry));
    entry.pid = undefined;
    delete entry.launchedAt;
    state.profiles[checked] = entry;
    await this.writeState(state);
    await rm(join(entry.userDataDir, PID_FILE), { force: true }).catch(() => undefined);
    if (pid === undefined || !this.deps.isAlive(pid))
      return { name: checked, wasRunning: false, stopped: false };
    const graceful = this.deps.gracefulClose ?? gracefulCloseChrome;
    const closed = await graceful(entry.port).catch(() => false);
    if (!closed) this.deps.killPid(pid, "SIGTERM");
    const deadline = this.deps.now() + graceMs;
    while (this.deps.isAlive(pid) && this.deps.now() < deadline) await this.deps.sleep(100);
    if (this.deps.isAlive(pid)) this.deps.killPid(pid, "SIGKILL");
    return { name: checked, wasRunning: true, stopped: !this.deps.isAlive(pid) };
  }

  /**
   * Stops (when running) and deletes a managed profile: its folder and its state entry go,
   * so nothing of it remains. The folder deleted is the profile's own recorded user-data dir;
   * a name that was never created is an error, exactly like stop.
   */
  async remove(name: string): Promise<StopResult & { removed: boolean }> {
    const checked = validateProfileName(name);
    const state = await this.readState();
    const entry = state.profiles[checked];
    if (!entry) throw new Error(profileNotRunningHint(checked));
    const dir = entry.userDataDir;
    let result: StopResult = { name: checked, wasRunning: false, stopped: false };
    const pid = entry.pid ?? (await this.readPidFile(entry));
    if (pid !== undefined && this.deps.isAlive(pid)) result = await this.stop(checked);
    await rm(dir, { recursive: true, force: true });
    const fresh = await this.readState();
    delete fresh.profiles[checked];
    await this.writeState(fresh);
    return { ...result, removed: true };
  }

  /** Every managed profile with its live status; a dead pid is a stopped profile, not an error. */
  async list(): Promise<ProfileEntry[]> {
    const state = await this.readState();
    let changed = false;
    const entries = Object.values(state.profiles).map((entry) => {
      if (entry.pid !== undefined && !this.deps.isAlive(entry.pid)) {
        entry = { ...entry, pid: undefined };
        state.profiles[entry.name] = entry;
        changed = true;
        void rm(join(entry.userDataDir, PID_FILE), { force: true }).catch(() => undefined);
      }
      return this.withStatus(entry);
    });
    if (changed) await this.writeState(state);
    return entries.sort((a, b) => a.name.localeCompare(b.name));
  }

  private async allocatePort(entry: ManagedProfile, explicit: number | undefined): Promise<number> {
    const state = await this.readState();
    const taken = new Set(
      Object.values(state.profiles)
        .filter((item) => item.name !== entry.name)
        .map((item) => item.port),
    );
    if (explicit !== undefined) {
      if (!Number.isInteger(explicit) || explicit < 1 || explicit > 65_535)
        throw new Error("--port must be a number from 1 to 65535.");
      if (taken.has(explicit) || !(await this.deps.probePort(explicit)))
        throw new Error(
          `Port ${explicit} is in use. Retry: graft browsers launch ${entry.name} --port <free-port>.`,
        );
      return explicit;
    }
    for (let step = 0; step < 100; step++) {
      const candidate = PORT_BASE + ((preferredPort(entry.name) - PORT_BASE + step) % PORT_SPAN);
      if (!taken.has(candidate) && (await this.deps.probePort(candidate))) return candidate;
    }
    throw new Error(
      `No free Chrome debugging port near ${preferredPort(entry.name)}. Retry: graft browsers launch ${entry.name} --port <free-port>.`,
    );
  }

  /** The page a launch opens: an http(s) URL or about:blank, never a local file. */
  private startPage(options: LaunchOptions): string {
    const url = options.startUrl?.trim();
    if (!url || url === "about:blank") return "about:blank";
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new Error(`--url is not a URL: ${url}`);
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:")
      throw new Error(`--url must be http(s): ${url}`);
    return parsed.href;
  }

  private async chromeArgs(entry: ManagedProfile, options: LaunchOptions): Promise<string[]> {
    const args = [
      `--user-data-dir=${entry.userDataDir}`,
      `--remote-debugging-port=${entry.port}`,
      "--no-first-run",
      "--no-default-browser-check",
    ];
    if (options.loadExtension !== false) {
      const extension = await this.deps.extensionDir().catch(() => undefined);
      if (extension)
        args.push(`--load-extension=${extension}`, `--disable-extensions-except=${extension}`);
    }
    if (options.headless) args.push("--headless=new");
    // Rule: --no-sandbox is added ONLY on Linux, ONLY headless, and ONLY in a server
    // environment (root, CI, or GRAFT_CHROME_NO_SANDBOX set) where Chrome's sandbox
    // cannot run. Never on macOS/Windows, never headed.
    if (shouldUseNoSandbox(process.platform, Boolean(options.headless))) args.push("--no-sandbox");
    args.push(this.startPage(options));
    return args;
  }

  /** Waits (bounded) for the debugging endpoint; a Chrome that exits at once fails at once. */
  private async waitForChrome(entry: ManagedProfile, waitMs: number): Promise<void> {
    const deadline = this.deps.now() + waitMs;
    const fetchJson = this.deps.fetchJson ?? defaultFetchJson;
    for (;;) {
      if (entry.pid !== undefined && !this.deps.isAlive(entry.pid))
        throw new Error(
          `Chrome exited immediately for ${entry.name}. Retry: graft browsers launch ${entry.name}; check GRAFT_CHROME_BIN.`,
        );
      try {
        await fetchJson(`http://127.0.0.1:${entry.port}/json/version`);
        return;
      } catch {
        if (this.deps.now() >= deadline) return;
        await this.deps.sleep(200);
      }
    }
  }

  /** Best-effort focus of a running profile's first page (re-launch of a running profile). */
  private async focus(entry: ManagedProfile): Promise<void> {
    const fetchJson = this.deps.fetchJson ?? defaultFetchJson;
    const targets = (await fetchJson(`http://127.0.0.1:${entry.port}/json/list`)) as
      { id?: string; type?: string }[] | undefined;
    const page = targets?.find((item) => item.type === "page" && item.id);
    if (page?.id)
      await fetchJson(`http://127.0.0.1:${entry.port}/json/activate/${page.id}`, { method: "PUT" });
  }

  private withStatus(entry: ManagedProfile): ProfileEntry {
    return {
      ...entry,
      status: entry.pid !== undefined && this.deps.isAlive(entry.pid) ? "running" : "stopped",
    };
  }

  private async readPidFile(entry: ManagedProfile): Promise<number | undefined> {
    const text = await readFile(join(entry.userDataDir, PID_FILE), "utf8").catch(() => undefined);
    const pid = Number(text?.trim());
    return Number.isSafeInteger(pid) && pid > 0 ? pid : undefined;
  }

  private statePath(): string {
    return join(this.deps.dataDir, STATE_FILE);
  }

  private async readState(): Promise<State> {
    try {
      const parsed = JSON.parse(await readFile(this.statePath(), "utf8")) as Partial<State>;
      return {
        profiles: parsed.profiles && typeof parsed.profiles === "object" ? parsed.profiles : {},
      };
    } catch {
      return { profiles: {} };
    }
  }

  private async writeState(state: State): Promise<void> {
    const path = this.statePath();
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path + ".tmp", JSON.stringify(state, null, 2));
    await rename(path + ".tmp", path);
  }
}

/**
 * Names a just-launched profile in the same browser-names.json the daemon reads for
 * --browser <name>, so a launched profile is usable by name without a second command.
 */
export async function bindBrowserName(
  dataDir: string,
  clientInstanceId: string,
  name: string,
): Promise<void> {
  const path = join(dataDir, NAMES_FILE);
  let names: Record<string, string>;
  try {
    names = JSON.parse(await readFile(path, "utf8")) as Record<string, string>;
  } catch {
    names = {};
  }
  for (const [id, value] of Object.entries(names))
    if (value === name && id !== clientInstanceId) delete names[id];
  names[clientInstanceId] = name;
  await mkdir(dataDir, { recursive: true });
  await writeFile(path + ".tmp", JSON.stringify(names, null, 2));
  await rename(path + ".tmp", path);
}

function defaultSpawn(file: string, args: string[]): ChildProcess {
  return spawn(file, args, { detached: true, stdio: "ignore", windowsHide: true });
}

function defaultIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

type KillFn = (pid: number, signal: NodeJS.Signals) => void;

/**
 * Signals a managed Chrome. SIGTERM goes to the main process alone, so Chrome shuts its
 * storage/network children down in order and flushes its profile; SIGKILL (the escalation
 * after a graceful stop timed out) goes to the whole group so no strays survive.
 */
export function killChromePid(
  pid: number,
  signal: NodeJS.Signals,
  kill: KillFn = (target, sig) => process.kill(target, sig),
  platform: NodeJS.Platform = process.platform,
): void {
  try {
    if (signal === "SIGTERM" || platform === "win32") kill(pid, signal);
    else {
      try {
        kill(-pid, signal);
      } catch {
        kill(pid, signal);
      }
    }
  } catch {
    // Already gone: stopping is done.
  }
}

function defaultKillPid(pid: number, signal: NodeJS.Signals): void {
  killChromePid(pid, signal);
}

/** True when nobody is listening on the port right now (a launch-time probe, not a reservation). */
async function probeTcpPort(port: number): Promise<boolean> {
  return new Promise((done) => {
    const server = createServer();
    server.once("error", () => done(false));
    server.listen(port, "127.0.0.1", () => server.close(() => done(true)));
  });
}

async function defaultFetchJson(url: string, init?: { method?: string }): Promise<unknown> {
  const reply = await fetch(url, init);
  if (!reply.ok) throw new Error(`HTTP ${reply.status}`);
  return reply.json();
}

/**
 * Whether a launch gets `--no-sandbox`. The whole rule: Linux only, headless only, and
 * only where Chrome's sandbox cannot run — root (uid 0), CI, or an explicit
 * GRAFT_CHROME_NO_SANDBOX. macOS and Windows never get it; headed launches never do.
 */
export function shouldUseNoSandbox(
  platform: NodeJS.Platform,
  headless: boolean,
  env: NodeJS.ProcessEnv = process.env,
  uid: number | undefined = typeof process.getuid === "function" ? process.getuid() : undefined,
): boolean {
  if (platform !== "linux" || !headless) return false;
  return uid === 0 || Boolean(env.CI) || Boolean(env.GRAFT_CHROME_NO_SANDBOX);
}

/** Injectable seams for Chrome discovery (tests fake the filesystem per platform). */
export interface ChromeLookupDeps {
  exists?: (path: string) => Promise<boolean>;
  listDir?: (path: string) => Promise<string[]>;
  homeDir?: string;
}

const joinFor = (platform: NodeJS.Platform) => (platform === "win32" ? win32.join : posix.join);

/**
 * Absolute Chrome install locations for a platform, best first. Pure (no filesystem):
 * macOS app bundles under /Applications and ~/Applications; Windows Program Files and
 * LocalAppData. Linux resolves through PATH and the Playwright cache in findChromeBinary.
 */
export function chromeCandidates(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv = process.env,
  homeDir?: string,
): string[] {
  const join = joinFor(platform);
  if (platform === "darwin") {
    const home = homeDir ?? env.HOME ?? "";
    const apps = ["/Applications", ...(home ? [join(home, "Applications")] : [])];
    const bundles = [
      ["Google Chrome.app", "Contents", "MacOS", "Google Chrome"],
      ["Chromium.app", "Contents", "MacOS", "Chromium"],
      ["Google Chrome for Testing.app", "Contents", "MacOS", "Google Chrome for Testing"],
      ["Chromium for Testing.app", "Contents", "MacOS", "Chromium"],
    ];
    return apps.flatMap((root) => bundles.map((parts) => join(root, ...parts)));
  }
  if (platform === "win32") {
    const programFiles = env.ProgramFiles ?? "C:\\Program Files";
    const programFilesX86 = env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)";
    const localAppData =
      env.LOCALAPPDATA ?? join(homeDir ?? env.USERPROFILE ?? "C:\\Users\\user", "AppData", "Local");
    const roots = [programFiles, programFilesX86, localAppData];
    return [
      ...roots.map((root) => join(root, "Google", "Chrome", "Application", "chrome.exe")),
      ...roots.map((root) => join(root, "Chromium", "Application", "chrome.exe")),
    ];
  }
  return [];
}

/** Executable names looked up on PATH, per platform. */
export function chromePathNames(platform: NodeJS.Platform): string[] {
  if (platform === "win32") return ["chrome.exe", "google-chrome", "chromium"];
  if (platform === "linux")
    return [
      "google-chrome",
      "google-chrome-stable",
      "chromium",
      "chromium-browser",
      "google-chrome-for-testing",
    ];
  return [];
}

/** The Playwright Chromium cache binary on Linux, newest layout first, when present. */
async function playwrightChrome(
  env: NodeJS.ProcessEnv,
  homeDir: string,
  deps: Required<Pick<ChromeLookupDeps, "exists" | "listDir">>,
): Promise<string | undefined> {
  const cacheBase = env.XDG_CACHE_HOME?.trim() || posix.join(homeDir, ".cache");
  const root = posix.join(cacheBase, "ms-playwright");
  const builds = ((await deps.listDir(root).catch(() => [])) as string[])
    .filter((name) => /^chromium-/.test(name))
    .sort()
    .reverse();
  for (const build of builds) {
    const buildDir = posix.join(root, build);
    const layouts = ((await deps.listDir(buildDir).catch(() => [])) as string[])
      .filter((name) => /^chrome-linux/.test(name))
      .sort()
      .reverse();
    for (const layout of layouts) {
      const candidate = posix.join(buildDir, layout, "chrome");
      if (await deps.exists(candidate)) return candidate;
    }
  }
  return undefined;
}

async function defaultListDir(path: string): Promise<string[]> {
  const { readdir } = await import("node:fs/promises");
  return readdir(path);
}

async function defaultChromeExists(path: string): Promise<boolean> {
  try {
    await access(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** The first PATH name that resolves on this platform (PATH splits on ";" on win32). */
async function chromeOnPath(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  exists: (path: string) => Promise<boolean>,
): Promise<string | undefined> {
  const join = joinFor(platform);
  const separator = platform === "win32" ? ";" : ":";
  for (const dir of String(env.PATH ?? "")
    .split(separator)
    .filter(Boolean)) {
    const cleanDir = dir.replace(/^"|"$/g, "");
    for (const name of chromePathNames(platform)) {
      const full = join(cleanDir, name);
      if (await exists(full)) return full;
    }
  }
  return undefined;
}

/** The first existing absolute install location for this platform, when one is present. */
async function chromeInInstallLocations(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  homeDir: string,
  exists: (path: string) => Promise<boolean>,
): Promise<string | undefined> {
  for (const candidate of chromeCandidates(platform, env, homeDir || undefined)) {
    if (await exists(candidate)) return candidate;
  }
  return undefined;
}

/**
 * The Chrome binary: GRAFT_CHROME_BIN/CHROME_PATH first, then the platform's install
 * locations, then PATH names (split on the platform's own separator), then — on Linux —
 * the Playwright Chromium cache.
 */
export async function findChromeBinary(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  deps: ChromeLookupDeps = {},
): Promise<string | undefined> {
  const named = env.GRAFT_CHROME_BIN || env.CHROME_PATH;
  if (named) return named;
  const exists = deps.exists ?? defaultChromeExists;
  const homeDir = deps.homeDir ?? env.HOME ?? "";
  const installed = await chromeInInstallLocations(env, platform, homeDir, exists);
  if (installed) return installed;
  const onPath = await chromeOnPath(env, platform, exists);
  if (onPath) return onPath;
  return chromeInPlaywrightCache(env, platform, homeDir, exists, deps.listDir ?? defaultListDir);
}

/** The Playwright-cache Chromium on Linux (the last resort), undefined elsewhere. */
async function chromeInPlaywrightCache(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  homeDir: string,
  exists: (path: string) => Promise<boolean>,
  listDir: (path: string) => Promise<string[]>,
): Promise<string | undefined> {
  if (platform !== "linux" || !homeDir) return undefined;
  return playwrightChrome(env, homeDir, { exists, listDir });
}

/** The built extension folder to load, when this checkout has one. */
export async function defaultExtensionDir(): Promise<string | undefined> {
  const configured = process.env.GRAFT_EXTENSION_DIR;
  if (configured) return configured;
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
  const folder = join(root, "apps", "chrome-extension", "native-dist");
  try {
    await access(join(folder, "manifest.json"), constants.R_OK);
    return folder;
  } catch {
    return undefined;
  }
}

/**
 * Asks Chrome to close itself (Browser.close over CDP): the clean shutdown a user gets from
 * quitting, flushing storage and cookies. False when the endpoint does not answer.
 */
export async function gracefulCloseChrome(port: number): Promise<boolean> {
  const version = (await defaultFetchJson(`http://127.0.0.1:${port}/json/version`)) as
    { webSocketDebuggerUrl?: string } | undefined;
  if (!version?.webSocketDebuggerUrl) return false;
  return new Promise((done) => {
    const socket = new WebSocket(version.webSocketDebuggerUrl as string);
    const timer = setTimeout(() => {
      socket.terminate();
      done(false);
    }, 3_000);
    socket.once("open", () => {
      socket.send(JSON.stringify({ id: 1, method: "Browser.close" }), () => {
        clearTimeout(timer);
        socket.close();
        done(true);
      });
    });
    socket.once("error", () => {
      clearTimeout(timer);
      done(false);
    });
  });
}

/**
 * Reads the extension's persisted clientInstanceId over the debugging port's service-worker
 * target, so the launched profile can be named for --browser. Best-effort: bounded and silent.
 */
export async function readInstanceIdFromChrome(port: number): Promise<string | undefined> {
  const targets = (await defaultFetchJson(`http://127.0.0.1:${port}/json/list`)) as
    { type?: string; url?: string; webSocketDebuggerUrl?: string }[] | undefined;
  const worker = targets?.find(
    (item) =>
      item.webSocketDebuggerUrl &&
      (item.type === "service_worker" || item.url?.endsWith("/service-worker.js")),
  );
  if (!worker?.webSocketDebuggerUrl) return undefined;
  return new Promise((done) => {
    const socket = new WebSocket(worker.webSocketDebuggerUrl as string);
    const timer = setTimeout(() => {
      socket.terminate();
      done(undefined);
    }, 5_000);
    socket.once("open", () => {
      socket.send(
        JSON.stringify({
          id: 1,
          method: "Runtime.evaluate",
          params: {
            expression: `chrome.storage.local.get('${INSTANCE_KEY}').then(s => s['${INSTANCE_KEY}'] || '')`,
            awaitPromise: true,
            returnByValue: true,
          },
        }),
      );
    });
    socket.once("message", (raw) => {
      clearTimeout(timer);
      socket.close();
      try {
        const reply = JSON.parse(String(raw)) as { result?: { result?: { value?: unknown } } };
        const value = reply.result?.result?.value;
        done(typeof value === "string" && value ? value : undefined);
      } catch {
        done(undefined);
      }
    });
    socket.once("error", () => {
      clearTimeout(timer);
      done(undefined);
    });
  });
}
