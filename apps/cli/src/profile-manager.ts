import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createServer } from "node:net";
import { access, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { constants } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  defaultFetchJson,
  gracefulCloseChrome,
  readInstanceIdFromChrome,
} from "./profile-chrome-io.js";
import { profileNotRunningHint } from "./hints.js";
import {
  assessLiveEntry,
  extensionNextStep,
  withReadiness,
  type ProfileReadiness,
} from "./profile-readiness.js";
export type { ProfileReadiness } from "./profile-readiness.js";
import {
  assertProxyRoutingMatches,
  persistedProxyRouting,
  requestedProxyRouting,
  withProxyRouting,
} from "./profile-proxy.js";

export { gracefulCloseChrome, readInstanceIdFromChrome };
import {
  ProfileLocks,
  assertManagedProfileDir,
  isManagedProfilePath,
  managedProfileDir,
} from "./profile-lifecycle.js";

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
  /** Graft-managed marker: only managed profiles are ever stopped or deleted. */
  managed?: boolean | undefined;
  /** Per-launch ownership token, mirrored in the profile folder's token file. */
  ownerToken?: string | undefined;
  /** The pid's start time at launch, when the platform could provide it (pid-reuse guard). */
  pidStartedAt?: number | undefined;
  /** Stored proxy routing for this profile; mutually exclusive, see profile-proxy.ts. */
  proxyServer?: string | undefined;
  proxyPacUrl?: string | undefined;
}

export type ProfileStatus = "running" | "stopped";

export interface ProfileEntry extends ManagedProfile {
  status: ProfileStatus;
  /** How far the managed profile has come: process, extension, or daemon control channel. */
  readiness: ProfileReadiness;
  extensionConnected?: boolean;
  controlReady?: boolean;
  /** The exact next command or action when the profile is not yet control-ready. */
  nextStep?: string;
  reused?: boolean;
  restarted?: boolean;
}

export interface LaunchOptions {
  headless?: boolean;
  port?: number | undefined;
  waitMs?: number;
  /** Page opened instead of about:blank (http/https or about:blank only). */
  startUrl?: string;
  /** Load the Graft extension (default true; the sandbox profile passes false). */
  loadExtension?: boolean;
  /** Fixed proxy for this launch; persisted on the profile, replacing any stored routing. */
  proxyServer?: string | undefined;
  /** PAC URL for this launch; persisted on the profile, replacing any stored routing. */
  proxyPacUrl?: string | undefined;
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
  /** The pid's process start time, when the platform can read it (ownership check). */
  startedAtOfPid?: (pid: number) => number | undefined;
  ownerToken?: () => string;
  /** Other-process lifecycle lock wait, in ms (default 10s; then the operation is busy). */
  lockTimeoutMs?: number;
  /** Whether the daemon lists this extension instance as connected for control. */
  controlReady?: (clientInstanceId: string) => Promise<boolean>;
}

const STATE_FILE = "profiles.json";
const NAMES_FILE = "browser-names.json";
const PID_FILE = "graft-chrome.pid";
const OWNER_FILE = "graft-owner.token";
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

export class ProfileManager {
  private readonly locks: ProfileLocks;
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
    this.locks = new ProfileLocks({
      isAlive: this.deps.isAlive,
      sleep: this.deps.sleep,
      now: this.deps.now,
      ...(deps.lockTimeoutMs !== undefined ? { lockTimeoutMs: deps.lockTimeoutMs } : {}),
    });
  }

  get dataDir(): string {
    return this.deps.dataDir;
  }

  /** Creates the profile's folder and state entry. Idempotent: an existing profile is kept. */
  async create(name: string): Promise<ProfileEntry> {
    const checked = validateProfileName(name);
    return this.locks.withLock(this.deps.dataDir, checked, () => this.createLocked(checked));
  }

  private async createLocked(checked: string): Promise<ProfileEntry> {
    const state = await this.readState();
    const existing = state.profiles[checked];
    if (existing) {
      await assertManagedProfileDir(this.deps.dataDir, checked, existing.userDataDir);
      return this.withStatus(existing);
    }
    const userDataDir = managedProfileDir(this.deps.dataDir, checked);
    await mkdir(userDataDir, { recursive: true });
    const entry: ManagedProfile = {
      name: checked,
      userDataDir,
      port: preferredPort(checked),
      createdAt: this.deps.now(),
      managed: true,
    };
    state.profiles[checked] = entry;
    await this.writeState(state);
    return this.withStatus(entry);
  }

  /** Whether an entry is ours to stop/delete: managed and inside the managed root. */
  private isOurs(entry: ManagedProfile): boolean {
    return (
      entry.managed !== false &&
      isManagedProfilePath(this.deps.dataDir, entry.name, entry.userDataDir)
    );
  }

  /**
   * Launches the profile's Chrome, or reuses it when already running (focuses its first page
   * instead of double-launching). The port is probed free first; a busy explicit port fails
   * with the exact retry, never by stealing another process's port.
   */
  async launch(name: string, options: LaunchOptions = {}): Promise<ProfileEntry> {
    const checked = validateProfileName(name);
    return this.locks.withLock(this.deps.dataDir, checked, () =>
      this.launchLocked(checked, options),
    );
  }

  private async launchLocked(checked: string, options: LaunchOptions): Promise<ProfileEntry> {
    const requested = requestedProxyRouting(options);
    const listed = (await this.readState()).profiles[checked];
    let entry: ManagedProfile = listed ?? (await this.createLocked(checked));
    await assertManagedProfileDir(this.deps.dataDir, checked, entry.userDataDir);
    entry = { ...entry, managed: true };
    if (entry.pid !== undefined && this.deps.isAlive(entry.pid)) {
      await this.verifyOwnership(entry, entry.pid);
      assertProxyRoutingMatches(checked, requested, persistedProxyRouting(entry));
      // Headless reuse is quiet: never focus a headless profile's window.
      if (!options.headless) await this.focus(entry).catch(() => undefined);
      return { ...(await this.assessLive(entry, checked)), reused: true };
    }
    const routing = requested ?? persistedProxyRouting(entry);
    const port = await this.allocatePort(entry, options.port);
    const chrome = await this.deps.findChrome();
    if (!chrome)
      throw new Error(
        "No Chrome found. Set GRAFT_CHROME_BIN=<path to Chrome> (or CHROME_PATH), then retry.",
      );
    entry = withProxyRouting(
      { ...entry, port, pid: undefined, launchedAt: this.deps.now() },
      routing,
    );
    entry = await this.spawnProfileChrome(checked, entry, chrome, options);
    return this.finishLaunch(checked, entry, options);
  }

  /** Spawns Chrome for the entry, records pid + ownership markers, and persists state. */
  private async spawnProfileChrome(
    checked: string,
    entry: ManagedProfile,
    chrome: string,
    options: LaunchOptions,
  ): Promise<ManagedProfile> {
    const args = await this.chromeArgs(entry, options);
    const child = (this.deps.spawnChrome ?? defaultSpawn)(chrome, args);
    const pid = child.pid;
    if (pid === undefined)
      throw new Error(
        `Chrome did not start for ${checked}. Retry: graft browsers launch ${checked}.`,
      );
    const ownerToken = this.deps.ownerToken?.() ?? randomUUID();
    const pidStartedAt = this.deps.startedAtOfPid?.(pid);
    const launched: ManagedProfile = {
      ...entry,
      pid,
      ownerToken,
      ...(pidStartedAt !== undefined ? { pidStartedAt } : {}),
    };
    child.unref();
    await mkdir(launched.userDataDir, { recursive: true });
    await writeFile(join(launched.userDataDir, PID_FILE), `${pid}\n`).catch(() => undefined);
    await writeFile(join(launched.userDataDir, OWNER_FILE), `${ownerToken}\n`).catch(
      () => undefined,
    );
    const state = await this.readState();
    state.profiles[checked] = launched;
    await this.writeState(state);
    return launched;
  }

  /** Waits for the debugging endpoint, then binds the browser name when the extension answers. */
  private async finishLaunch(
    checked: string,
    entry: ManagedProfile,
    options: LaunchOptions,
  ): Promise<ProfileEntry> {
    await this.waitForChrome(entry, options.waitMs ?? 10_000);
    const instanceId = await this.deps.readInstanceId(entry.port).catch(() => undefined);
    if (!instanceId)
      return this.withStatus(entry, "process_started", {
        extensionConnected: false,
        controlReady: false,
        nextStep: extensionNextStep(checked, entry),
      });
    const bound: ManagedProfile = { ...entry, clientInstanceId: instanceId };
    const fresh = await this.readState();
    if (fresh.profiles[checked]) fresh.profiles[checked] = bound;
    await this.writeState(fresh);
    await bindBrowserName(this.deps.dataDir, instanceId, checked).catch(() => undefined);
    return this.liveReadiness(bound, checked, instanceId);
  }

  /**
   * Live readiness for a profile whose Chrome process answers: extension id read from its
   * service worker, then (when the CLI provides a daemon check) control channel readiness.
   * Only process_started is returned when the extension is absent; never a false "running".
   */
  private async assessLive(entry: ManagedProfile, name: string): Promise<ProfileEntry> {
    const alive = entry.pid !== undefined && this.deps.isAlive(entry.pid);
    return assessLiveEntry({
      name,
      entry,
      alive,
      isReady: () => this.isReady(entry),
      readInstanceId: () => this.deps.readInstanceId(entry.port),
      ...(this.deps.controlReady ? { controlReady: this.deps.controlReady } : {}),
      onInstance: async (instanceId) => {
        const fresh = await this.readState();
        if (fresh.profiles[name]) {
          fresh.profiles[name] = { ...entry, clientInstanceId: instanceId };
          await this.writeState(fresh);
        }
        await bindBrowserName(this.deps.dataDir, instanceId, name).catch(() => undefined);
      },
    });
  }

  private async liveReadiness(
    entry: ManagedProfile,
    name: string,
    instanceId: string,
  ): Promise<ProfileEntry> {
    return assessLiveEntry({
      name,
      entry,
      alive: true,
      isReady: async () => true,
      readInstanceId: async () => instanceId,
      ...(this.deps.controlReady ? { controlReady: this.deps.controlReady } : {}),
    });
  }

  /**
   * Stops only this profile's Chrome. First asks Chrome to close itself over CDP, which
   * flushes storage the way a user quitting does; a signal alone can lose unflushed writes.
   * Falls back to SIGTERM to the main pid, then SIGKILL to the group.
   */
  async stop(name: string, graceMs = STOP_GRACE_MS): Promise<StopResult> {
    const checked = validateProfileName(name);
    return this.locks.withLock(this.deps.dataDir, checked, () => this.stopLocked(checked, graceMs));
  }

  private async stopLocked(checked: string, graceMs: number): Promise<StopResult> {
    const state = await this.readState();
    const entry = state.profiles[checked];
    if (!entry) throw new Error(profileNotRunningHint(checked));
    if (!this.isOurs(entry))
      throw new Error(
        `Refusing to stop profile ${checked}: it is not a Graft-managed profile ` +
          `(its folder is outside the managed profiles root). Nothing was signalled.`,
      );
    await assertManagedProfileDir(this.deps.dataDir, checked, entry.userDataDir);
    const pid = entry.pid ?? (await this.readPidFile(entry));
    if (pid === undefined || !this.deps.isAlive(pid)) {
      await this.clearStoppedState(checked);
      return { name: checked, wasRunning: false, stopped: false };
    }
    await this.verifyOwnership(entry, pid);
    const graceful = this.deps.gracefulClose ?? gracefulCloseChrome;
    const closed = await graceful(entry.port).catch(() => false);
    if (!closed) this.deps.killPid(pid, "SIGTERM");
    const deadline = this.deps.now() + graceMs;
    while (this.deps.isAlive(pid) && this.deps.now() < deadline) await this.deps.sleep(100);
    if (this.deps.isAlive(pid)) this.deps.killPid(pid, "SIGKILL");
    if (this.deps.isAlive(pid)) {
      // Fail closed: the pid/launchedAt stay in state and the pidfile stays on disk, so
      // the profile still reads as running and a later remove cannot delete under it.
      return { name: checked, wasRunning: true, stopped: false };
    }
    await this.clearStoppedState(checked);
    return { name: checked, wasRunning: true, stopped: true };
  }

  /** Clears the running markers after a confirmed stop (never before one). */
  private async clearStoppedState(checked: string): Promise<void> {
    const state = await this.readState();
    const entry = state.profiles[checked];
    if (!entry) return;
    entry.pid = undefined;
    delete entry.launchedAt;
    delete entry.ownerToken;
    delete entry.pidStartedAt;
    state.profiles[checked] = entry;
    await this.writeState(state);
    await rm(join(entry.userDataDir, PID_FILE), { force: true }).catch(() => undefined);
    await rm(join(entry.userDataDir, OWNER_FILE), { force: true }).catch(() => undefined);
  }

  /**
   * Verifies `pid` is still this profile's own Chrome before it is signalled or trusted:
   * the pidfile (when present) must name the same pid, the owner-token file (when a token
   * was recorded) must match, and a recorded pid start time must still match. Any mismatch
   * (pid reuse, a swapped folder) refuses the operation and retains all state.
   */
  private async verifyOwnership(entry: ManagedProfile, pid: number): Promise<void> {
    const refusal = (why: string): Error =>
      new Error(
        `Refusing to touch profile ${entry.name}: process ${pid} could not be verified ` +
          `as this profile's Chrome (${why}). Nothing was signalled or deleted; ` +
          `check the profile folder and retry.`,
      );
    const pidFilePid = await this.readPidFile(entry);
    if (pidFilePid !== undefined && pidFilePid !== pid) throw refusal(`pidfile says ${pidFilePid}`);
    if (entry.ownerToken) {
      const token = (
        await readFile(join(entry.userDataDir, OWNER_FILE), "utf8").catch(() => undefined)
      )?.trim();
      if (token !== undefined && token !== entry.ownerToken) throw refusal("owner token mismatch");
    }
    if (entry.pidStartedAt !== undefined) {
      const startedAt = this.deps.startedAtOfPid?.(pid);
      if (startedAt !== undefined && startedAt !== entry.pidStartedAt)
        throw refusal(`pid started at ${startedAt}, recorded ${entry.pidStartedAt}`);
    }
  }

  /**
   * Stops (when running) and deletes a managed profile: its folder and its state entry go,
   * so nothing of it remains. The folder deleted is the profile's own recorded user-data dir;
   * a name that was never created is an error, exactly like stop.
   */
  async remove(name: string): Promise<StopResult & { removed: boolean }> {
    const checked = validateProfileName(name);
    return this.locks.withLock(this.deps.dataDir, checked, () => this.removeLocked(checked));
  }

  private async removeLocked(checked: string): Promise<StopResult & { removed: boolean }> {
    const state = await this.readState();
    const entry = state.profiles[checked];
    if (!entry) throw new Error(profileNotRunningHint(checked));
    if (!this.isOurs(entry))
      throw new Error(
        `Refusing to delete profile ${checked}: it is not a Graft-managed profile ` +
          `(its folder is outside the managed profiles root). Nothing was deleted.`,
      );
    const dir = await assertManagedProfileDir(this.deps.dataDir, checked, entry.userDataDir);
    let result: StopResult = { name: checked, wasRunning: false, stopped: false };
    const pid = entry.pid ?? (await this.readPidFile(entry));
    if (pid !== undefined && this.deps.isAlive(pid)) {
      result = await this.stopLocked(checked, STOP_GRACE_MS);
      if (!result.stopped)
        throw new Error(
          `Refusing to delete profile ${checked}: its Chrome (pid ${pid}) is still ` +
            `running after stop. The profile folder and state were retained; ` +
            `stop it with: graft browsers stop ${checked}, then retry.`,
        );
    }
    await rm(dir, { recursive: true, force: true });
    const fresh = await this.readState();
    delete fresh.profiles[checked];
    await this.writeState(fresh);
    return { ...result, removed: true };
  }

  /**
   * Quietly makes a managed profile usable: running + answering its debugging endpoint
   * means reuse it untouched (zero focus calls, ever); stopped, crashed or unresponsive
   * means (re)launch. Only Graft-managed profiles are launched or stopped here — a
   * user-owned/outside-root entry is refused, never auto-stopped.
   */
  async ensureRunning(name: string, options: LaunchOptions = {}): Promise<ProfileEntry> {
    const checked = validateProfileName(name);
    return this.locks.withLock(this.deps.dataDir, checked, () =>
      this.ensureRunningLocked(checked, options),
    );
  }

  private async ensureRunningLocked(
    checked: string,
    options: LaunchOptions,
  ): Promise<ProfileEntry> {
    const requested = requestedProxyRouting(options);
    const listed = (await this.readState()).profiles[checked];
    if (listed && !this.isOurs(listed))
      throw new Error(
        `Refusing to manage profile ${checked}: it is not a Graft-managed profile ` +
          `(its folder is outside the managed profiles root). User-owned profiles are ` +
          `never stopped or relaunched by Graft.`,
      );
    if (listed?.pid !== undefined && this.deps.isAlive(listed.pid)) {
      await assertManagedProfileDir(this.deps.dataDir, checked, listed.userDataDir);
      await this.verifyOwnership(listed, listed.pid);
      assertProxyRoutingMatches(checked, requested, persistedProxyRouting(listed));
      if (await this.isReady(listed))
        return { ...(await this.assessLive(listed, checked)), reused: true };
      // Alive but unresponsive: stop only this managed pid, then relaunch below.
      const stopped = await this.stopLocked(checked, STOP_GRACE_MS);
      if (!stopped.stopped)
        throw new Error(
          `Profile ${checked} is running (pid ${listed.pid}) but not answering, and it ` +
            `could not be stopped. Nothing was relaunched or deleted.`,
        );
      const relaunched = await this.launchLocked(checked, options);
      return { ...relaunched, restarted: true };
    }
    const hadPid = listed?.pid !== undefined;
    const entry = await this.launchLocked(checked, options);
    return hadPid ? { ...entry, restarted: true } : entry;
  }

  /** Readiness: the debugging endpoint answers on the profile's port. */
  private async isReady(entry: ManagedProfile): Promise<boolean> {
    const fetchJson = this.deps.fetchJson ?? defaultFetchJson;
    try {
      await fetchJson(`http://127.0.0.1:${entry.port}/json/version`);
      return true;
    } catch {
      return false;
    }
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
    const routing = requestedProxyRouting(options) ?? persistedProxyRouting(entry);
    if (routing.proxyServer) args.push(`--proxy-server=${routing.proxyServer}`);
    else if (routing.proxyPacUrl) args.push(`--proxy-pac-url=${routing.proxyPacUrl}`);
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

  private withStatus(
    entry: ManagedProfile,
    readiness?: ProfileReadiness,
    extra: Partial<Pick<ProfileEntry, "extensionConnected" | "controlReady" | "nextStep">> = {},
  ): ProfileEntry {
    const alive = entry.pid !== undefined && this.deps.isAlive(entry.pid);
    return withReadiness(entry, alive, readiness, extra);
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

import { findChromeBinary } from "./chrome-discovery.js";

export {
  chromeCandidates,
  chromePathNames,
  findChromeBinary,
  type ChromeLookupDeps,
} from "./chrome-discovery.js";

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
