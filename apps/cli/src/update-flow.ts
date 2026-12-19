import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dataDirectory } from "./client.js";
import { runDoctor } from "./doctor.js";
import { liveDoctorIo } from "./doctor-io.js";
import type { DaemonHost } from "./host.js";
import { probeDaemonActivity, runUpdateWhenIdle } from "./update-idle.js";

// `graft update` in one pass: wait until Graft is idle, preflight the toolchain, fast-forward this
// checkout, run the setup script (it builds, reinstalls the native host and login service -- which
// restarts the daemon -- and copies the new extension into its stable folder), then verify: when
// the pull crossed to a new revision, the just-built CLI itself runs the verify step (this process
// still runs the old code); otherwise this process verifies. Verification checks the stable copy
// and what build the running extension reports (an older reported build reloads itself; no
// reported build needs a manual Reload), then runs `graft doctor`, whose verdict is the update's
// verdict unless a manual reload is outstanding. A failed build stops before any restart, and a
// dirty checkout stops before anything is pulled or discarded.

/** The one line the user acts on when the extension folder on disk is not the daemon's build. */
export const EXTENSION_RELOAD_LINE =
  "Click Reload on the Graft card in chrome://extensions to load the new build.";

/**
 * What happens to a running extension that DID report a build: the daemon sends its installed
 * build (and `reload: true`) in every heartbeat acknowledgement whose reported build differs,
 * and the worker reloads itself then, reloading the just-copied stable folder. The heartbeat
 * interval is 20 seconds in the engine lifecycle, hence "about 20 seconds". The fallback covers
 * a worker whose self-reload is disabled after one failure. An extension that reports NO build
 * never gets `reload: true` (the daemon answers only in kind), so it needs the Reload line above.
 */
export const EXTENSION_SELF_RELOAD_LINE =
  "The running extension reported a different build, so it reloads itself on the next heartbeat (about 20 seconds). " +
  "If it has not reloaded within a minute, reload it at chrome://extensions.";

/** Env var the re-executed verify child carries so it verifies instead of rebuilding again. */
export const UPDATE_VERIFY_DEPTH_ENV = "GRAFT_UPDATE_VERIFY_DEPTH";
/** Re-exec may nest once: parent (depth 0) spawns the newly built verify child (depth 1), never more. */
export const MAX_VERIFY_REEXEC_DEPTH = 1;

export function verifyDepth(env: NodeJS.ProcessEnv = process.env): number {
  const parsed = Number.parseInt(env[UPDATE_VERIFY_DEPTH_ENV] ?? "", 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : 0;
}

/** Re-exec only on a real crossing, and only below the depth cap (the recursion guard). */
export function shouldReexecVerify(crossed: boolean, depth: number): boolean {
  return crossed && depth < MAX_VERIFY_REEXEC_DEPTH;
}

/** How the newly built CLI is re-invoked for the verify step: same `update`, depth bumped by one. */
export function verifyReexecPlan(
  root: string,
  env: NodeJS.ProcessEnv = process.env,
): { file: string; args: string[]; env: NodeJS.ProcessEnv } {
  return {
    file: process.execPath,
    args: [join(root, "apps", "cli", "dist", "cli.js"), "update"],
    env: { ...env, [UPDATE_VERIFY_DEPTH_ENV]: String(verifyDepth(env) + 1) },
  };
}

/**
 * Runs the newly built CLI for verification. A child that ran and failed verification returns its
 * exit code; only a failure to start the child at all (missing cli.js/node) throws, so the caller
 * can fall back to verifying in-process instead of masking a real verify failure.
 */
export function spawnVerify(
  root: string,
  env: NodeJS.ProcessEnv = process.env,
  run: (file: string, args: string[], options: object) => unknown = execFileSync as never,
): number {
  const plan = verifyReexecPlan(root, env);
  try {
    run(plan.file, plan.args, { cwd: root, env: plan.env, stdio: "inherit" });
    return 0;
  } catch (error) {
    const status = (error as { status?: unknown } | null)?.status;
    if (typeof status === "number") return status;
    throw error;
  }
}

/** The build stamp from a build-info.json text; undefined when it carries no stamp. */
export function buildStampOf(text: string | undefined): string | undefined {
  if (!text?.trim()) return undefined;
  try {
    const parsed: unknown = JSON.parse(text);
    const build = (parsed as { build?: unknown } | null)?.build;
    return typeof build === "string" && build ? build : text.trim();
  } catch {
    return text.trim();
  }
}

/**
 * True when the unpacked extension folder Chrome loads is not the build the (restarted) daemon
 * expects. A missing stable build counts as a mismatch only when the daemon has one to compare.
 */
export function needsExtensionReload(
  stableBuild: string | undefined,
  daemonBuild: string | undefined,
): boolean {
  return daemonBuild !== undefined && stableBuild !== daemonBuild;
}

/** What to print when the builds differ: the path (also copied by the presenter), then the one line. */
export function extensionReloadLines(folder: string, copied: boolean): string[] {
  return [
    copied ? `Extension folder (on your clipboard): ${folder}` : `Extension folder: ${folder}`,
    EXTENSION_RELOAD_LINE,
  ];
}

export interface RebuildResult {
  code: number;
  /** True when the pull moved HEAD: the running code is not the code just built. */
  crossed: boolean;
}

/** How long verification waits for the extension's self-reload to reconnect before presenting. */
export const EXTENSION_RECONNECT_WAIT_MS = 3_000;
export const EXTENSION_RECONNECT_POLL_MS = 250;

export interface UpdateVerifyDeps {
  doctor: () => Promise<number> | number;
  readStableBuild: () => Promise<string | undefined> | string | undefined;
  readDaemonBuild: () => Promise<string | undefined> | string | undefined;
  /** Sleep for the reconnect wait (tests inject an instant one). Defaults to a real timer. */
  sleep?: (ms: number) => Promise<void>;
  /** Reconnect-wait budget in ms (default EXTENSION_RECONNECT_WAIT_MS); 0 disables waiting. */
  reconnectWaitMs?: number;
  /**
   * The build the RUNNING extension reports, per the daemon's health view: its string when it
   * reports one, null when it is connected but reports none (it predates the build field, so the
   * daemon never asks it to reload), undefined when unknown. In-process callers that cannot ask
   * omit it and verification falls back to the copy check alone.
   */
  readRunningBuild?: () => Promise<string | null | undefined> | string | null | undefined;
  stableFolder: string;
  /** Opens chrome://extensions and puts the folder on the clipboard; both best effort. */
  presentExtension: (folder: string) => Promise<{ copied: boolean }> | { copied: boolean };
  write: (line: string) => void;
}

export interface UpdateFlowDeps extends UpdateVerifyDeps {
  /** Pulls and rebuilds; on success the setup script has also restarted the daemon service. */
  rebuild: () => Promise<number | RebuildResult> | number | RebuildResult;
  /** Runs the just-built CLI's verification step; its exit code becomes the update's verdict. */
  reexecVerify?: () => Promise<number> | number;
  verifyDepth?: number;
}

/**
 * Polls the running extension's reported build until it matches the daemon's build (its
 * self-reload reconnected) or the budget runs out, returning the last value read. The
 * first read is immediate, so an already-current extension costs nothing; an extension
 * mid-reload usually reconnects inside the wait, and the update then needs no visible
 * chrome://extensions step at all.
 */
export async function waitForExtensionReconnect(
  readRunning: () => Promise<string | null | undefined> | string | null | undefined,
  daemonBuild: string | undefined,
  sleep: (ms: number) => Promise<void>,
  budgetMs: number = EXTENSION_RECONNECT_WAIT_MS,
  intervalMs: number = EXTENSION_RECONNECT_POLL_MS,
): Promise<string | null | undefined> {
  let last: string | null | undefined;
  for (let waited = 0; ; waited += intervalMs) {
    last = await Promise.resolve()
      .then(() => readRunning())
      .catch(() => undefined);
    if (last !== undefined && daemonBuild !== undefined && last === daemonBuild) return last;
    if (waited >= budgetMs) return last;
    await sleep(intervalMs);
  }
}

/**
 * The post-build verification step, whoever runs it. Two extension states, two messages:
 * a running extension that reports a different build reloads itself (EXTENSION_SELF_RELOAD_LINE),
 * while one connected but reporting NO build can never be asked to reload -- it needs the Reload
 * instruction and the update is unfinished (exit 1). Setup copies the new extension into the
 * stable folder before this runs, so stable-vs-daemon equality is a copy-integrity check on top
 * of the running-build check. Doctor always runs; its verdict is the result unless the extension
 * still needs a manual reload.
 *
 * Before anything is presented (or the self-reload line printed), verification waits up
 * to EXTENSION_RECONNECT_WAIT_MS for the self-reload to reconnect: a reload that lands
 * inside the wait makes the whole update silent — no chrome://extensions, no Reload line.
 */
function isStaleBuild(value: string | null | undefined, daemonBuild: string | undefined): boolean {
  return typeof value === "string" && daemonBuild !== undefined && value !== daemonBuild;
}

function reportsNoBuild(deps: UpdateVerifyDeps, value: string | null | undefined): boolean {
  return deps.readRunningBuild !== undefined && value === null;
}

/**
 * The reconnect wait, when there is anything to wait for: a copy mismatch, a stale
 * reported build, or no build reported at all — with a daemon build to reconnect TO.
 * Returns the running build afterwards (unchanged when no wait applied).
 */
async function maybeWaitForReconnect(
  deps: UpdateVerifyDeps,
  readRunning: () => Promise<string | null | undefined>,
  daemonBuild: string | undefined,
  runningBuild: string | null | undefined,
  copyMismatch: boolean,
): Promise<string | null | undefined> {
  const waiting =
    copyMismatch || isStaleBuild(runningBuild, daemonBuild) || reportsNoBuild(deps, runningBuild);
  if (!deps.readRunningBuild || daemonBuild === undefined || !waiting) return runningBuild;
  const waited = await waitForExtensionReconnect(
    readRunning,
    daemonBuild,
    deps.sleep ?? ((ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms))),
    deps.reconnectWaitMs ?? EXTENSION_RECONNECT_WAIT_MS,
  );
  return waited !== undefined ? waited : runningBuild;
}

export async function runUpdateVerifyFlow(deps: UpdateVerifyDeps): Promise<number> {
  const readOrUndefined = async (
    read: () => Promise<string | undefined> | string | undefined,
  ): Promise<string | undefined> => {
    try {
      return await read();
    } catch {
      return undefined;
    }
  };
  const readRunning = async (): Promise<string | null | undefined> => {
    if (!deps.readRunningBuild) return undefined;
    try {
      return await deps.readRunningBuild();
    } catch {
      return undefined;
    }
  };
  const [stableBuild, daemonBuild, initialRunning] = await Promise.all([
    readOrUndefined(deps.readStableBuild),
    readOrUndefined(deps.readDaemonBuild),
    readRunning(),
  ]);
  const copyMismatch = needsExtensionReload(stableBuild, daemonBuild);
  // Wait (briefly) for a self-reload to reconnect before presenting anything: when the
  // running build lands on the daemon's build inside the wait, no Reload step is needed.
  const runningBuild = await maybeWaitForReconnect(
    deps,
    readRunning,
    daemonBuild,
    initialRunning,
    copyMismatch,
  );
  const noBuildReported = reportsNoBuild(deps, runningBuild);
  const staleReported = isStaleBuild(runningBuild, daemonBuild);
  let mismatch = false;
  if (copyMismatch || noBuildReported) {
    mismatch = true;
    const presented = await Promise.resolve(deps.presentExtension(deps.stableFolder)).catch(() => ({
      copied: false,
    }));
    for (const line of extensionReloadLines(deps.stableFolder, presented.copied))
      deps.write(line + "\n");
  } else if (staleReported || (deps.readRunningBuild === undefined && daemonBuild !== undefined)) {
    deps.write(EXTENSION_SELF_RELOAD_LINE + "\n");
  }
  const doctorCode = await Promise.resolve(deps.doctor()).catch(() => 1);
  if (mismatch) {
    deps.write("Update is not finished until the extension is reloaded.\n");
    return 1;
  }
  return doctorCode;
}

/**
 * Runs rebuild, then verification -- in that order, and never verification after a failed rebuild.
 * On a crossing (HEAD moved), the verification step is re-executed by the newly built CLI
 * (`reexecVerify`) instead of this process, whose code predates the pull; the child's verdict is
 * the update's verdict. Without a crossing the running code already is the built code, so
 * verification stays in-process. A re-exec that cannot start falls back to in-process.
 */
export async function runUpdateFlow(deps: UpdateFlowDeps): Promise<number> {
  let result: number | RebuildResult;
  try {
    result = await deps.rebuild();
  } catch (error) {
    deps.write(`Update failed (${messageOf(error)}); the daemon was not restarted.\n`);
    return 1;
  }
  const code = typeof result === "number" ? result : result.code;
  const crossed = typeof result === "number" ? false : result.crossed;
  if (code !== 0) {
    deps.write("Update stopped: the build failed, so the daemon was not restarted.\n");
    return code;
  }
  if (deps.reexecVerify && shouldReexecVerify(crossed, deps.verifyDepth ?? 0)) {
    try {
      return await deps.reexecVerify();
    } catch {
      deps.write("Could not re-run the new build's check; verifying with this process instead.\n");
    }
  }
  return runUpdateVerifyFlow(deps);
}

type GitRunner = (args: string[]) => string;

export type PullResult = { ok: true } | { ok: false; reason: "dirty" | "pull" | "git" };

/**
 * Fast-forward only, and only on a clean tree: a dirty checkout is refused untouched (never
 * stashed, reset or forced), and a pull that cannot fast-forward is refused the same way.
 */
export function pullFastForwardOnly(runGit: GitRunner): PullResult {
  let status: string;
  try {
    status = runGit(["status", "--porcelain"]);
  } catch {
    return { ok: false, reason: "git" };
  }
  if (status.trim()) return { ok: false, reason: "dirty" };
  try {
    runGit(["pull", "--ff-only"]);
  } catch {
    return { ok: false, reason: "pull" };
  }
  return { ok: true };
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Reads one build-info.json's stamp; a missing or unreadable file has no stamp. */
export function readBuildStamp(path: string): string | undefined {
  try {
    return buildStampOf(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
}

/** The folder Chrome loads the unpacked extension from (the native-host install copies it here). */
export function stableExtensionFolder(): string {
  return join(dataDirectory(), "extension");
}

function checkoutRoot(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
}

export interface PnpmProbeDeps {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  /** Existence probe, injectable for tests; defaults to the filesystem. */
  exists?: (path: string) => boolean;
}

function pnpmExecutableNames(platform: NodeJS.Platform): string[] {
  return platform === "win32" ? ["pnpm.cmd", "pnpm.exe", "pnpm"] : ["pnpm"];
}

function toolExecutableNames(tool: string, platform: NodeJS.Platform): string[] {
  return platform === "win32" ? [`${tool}.cmd`, `${tool}.exe`, tool] : [tool];
}

/** Folders pnpm commonly lives in when PATH is bare (a non-login shell); mirrors setup-process.mjs. */
export function pnpmKnownDirs(deps: PnpmProbeDeps = {}): string[] {
  const platform = deps.platform ?? process.platform;
  const env = deps.env ?? process.env;
  const homeDir = deps.homeDir ?? homedir();
  const dirs: string[] = [];
  if (env.PNPM_HOME) dirs.push(env.PNPM_HOME);
  if (platform === "win32") {
    if (env.LOCALAPPDATA) dirs.push(join(env.LOCALAPPDATA, "pnpm"));
    if (env.APPDATA) dirs.push(join(env.APPDATA, "npm"));
  } else {
    dirs.push(join(homeDir, ".local", "bin"), join(homeDir, ".local", "share", "pnpm"));
    if (platform === "darwin") dirs.push("/opt/homebrew/bin", "/usr/local/bin");
    else dirs.push(join(homeDir, ".npm-global", "bin"));
  }
  return dirs;
}

/**
 * Finds a runnable pnpm (or corepack, which can stand in for it) the way setup-process.mjs does:
 * PATH first, then known install folders. Undefined when pnpm is absent everywhere. The update
 * preflight runs this before pulling, so a missing toolchain can never strand the checkout at the
 * new source with the old build still running.
 */
export function findPnpm(deps: PnpmProbeDeps = {}): string | undefined {
  const platform = deps.platform ?? process.platform;
  const env = deps.env ?? process.env;
  const exists = deps.exists ?? existsSync;
  const pathDirs = String(env.PATH ?? "")
    .split(platform === "win32" ? ";" : delimiter)
    .filter(Boolean);
  const findIn = (dirs: string[], names: string[]): string | undefined => {
    for (const dir of dirs)
      for (const name of names) {
        const candidate = join(dir, name);
        if (exists(candidate)) return candidate;
      }
    return undefined;
  };
  const pnpm =
    findIn(pathDirs, pnpmExecutableNames(platform)) ??
    findIn(pnpmKnownDirs(deps), pnpmExecutableNames(platform));
  if (pnpm) return pnpm;
  return (
    findIn(pathDirs, toolExecutableNames("corepack", platform)) ??
    findIn(
      [dirname(process.execPath), ...pnpmKnownDirs(deps)],
      toolExecutableNames("corepack", platform),
    )
  );
}

/** The preflight verdict: undefined when pnpm is reachable, else the message naming what is missing. */
export function pnpmPreflightError(deps: PnpmProbeDeps = {}): string | undefined {
  if (findPnpm(deps)) return undefined;
  return (
    "pnpm was not found on PATH, in ~/.local/bin, or via corepack, so the update stopped before pulling anything. " +
    "Install pnpm (or run `graft update` from a login shell that has it on PATH), then try again. Nothing was changed.\n"
  );
}

export interface RebuildOverrides extends PnpmProbeDeps {
  runGit?: GitRunner;
  runSetup?: (root: string) => void;
  write?: (line: string) => void;
}

/**
 * A prebuilt npm install has no .git to pull: say how that install updates instead of failing
 * on git/pnpm preflight. Injected runners (tests) keep their own verdicts.
 */
function prebuiltNpmUpdateLine(root: string, gitInjected: boolean): string | undefined {
  if (gitInjected || existsSync(join(root, ".git"))) return undefined;
  return (
    "This Graft was installed as the prebuilt @exomoon0/graft npm package, not a git checkout, " +
    "so `graft update` cannot pull it. Update with: npm install -g @exomoon0/graft@latest && graft setup --again\n"
  );
}

function pullFailureLine(root: string, reason: "dirty" | "pull" | "git"): string {
  if (reason === "dirty") return `Local changes in ${root}; commit or stash them first.\n`;
  if (reason === "pull")
    return "Could not fast-forward this checkout (it has diverged from its remote); nothing was changed. Resolve it by hand, then run `graft update` again.\n";
  return `Could not run git in ${root}; nothing was changed.\n`;
}

function headRevision(git: GitRunner): string | undefined {
  try {
    const sha = git(["rev-parse", "HEAD"]).trim();
    return sha || undefined;
  } catch {
    return undefined;
  }
}

/**
 * The live rebuild: preflight the toolchain, refuse a dirty tree, fast-forward, then run
 * scripts/setup.mjs, which builds Graft, reinstalls the native host and login service
 * (restarting the daemon) and copies the new extension into its stable folder. The preflight
 * runs before the pull, so a missing pnpm leaves the checkout untouched instead of stranding it
 * at the new source with the old build. Reports whether HEAD crossed, so the caller can hand
 * verification to the newly built code. Any failure is a clean exit 1 before a restart.
 */
export function rebuildCheckout(
  root: string = checkoutRoot(),
  overrides: RebuildOverrides = {},
): RebuildResult {
  const write = overrides.write ?? ((line: string) => process.stdout.write(line));
  const npmLine = prebuiltNpmUpdateLine(root, overrides.runGit !== undefined);
  if (npmLine) {
    write(npmLine);
    return { code: 1, crossed: false };
  }
  const git: GitRunner =
    overrides.runGit ??
    ((args) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim());
  const toolchainError = pnpmPreflightError(overrides);
  if (toolchainError) {
    write(toolchainError);
    return { code: 1, crossed: false };
  }
  const before = headRevision(git);
  const pulled = pullFastForwardOnly(git);
  if (!pulled.ok) {
    write(pullFailureLine(root, pulled.reason));
    return { code: 1, crossed: false };
  }
  const after = headRevision(git);
  const crossed = before !== undefined && after !== undefined && before !== after;
  const runSetup =
    overrides.runSetup ??
    ((target: string) =>
      execFileSync(process.execPath, [join(target, "scripts", "setup.mjs"), "--no-agents"], {
        cwd: target,
        stdio: "inherit",
      }));
  try {
    runSetup(root);
  } catch (error) {
    write(`Setup/build failed (${messageOf(error)}); the daemon was not restarted.\n`);
    return { code: 1, crossed };
  }
  return { code: 0, crossed };
}

async function presentStableExtension(folder: string): Promise<{ copied: boolean }> {
  const bridge = join(checkoutRoot(), "browser", "apps", "bridge", "dist");
  const { presentExtension } = (await import(
    pathToFileURL(join(bridge, "setup-extension.js")).href
  )) as { presentExtension: (folder: string) => { copied: boolean } };
  return presentExtension(folder);
}

/** One heartbeat interval (20s) plus reconnect margin: how long verification polls for a build report. */
export const RUNNING_BUILD_POLL_MS = 45_000;
export const RUNNING_BUILD_POLL_INTERVAL_MS = 2_000;

/**
 * Polls the daemon's health view until the running extension's build state is known. The daemon
 * learns it from heartbeats (every 20s), and the daemon just restarted, so an immediate read can
 * legitimately be "not reported yet" for a current extension too; polling one interval past a
 * reconnect separates "has not reported yet" from "reports no build". Unknown after the deadline
 * (e.g. no extension connected) stays undefined and doctor delivers the verdict.
 */
export async function pollRunningExtensionBuild(
  readView: () => Promise<{ extensionBuild?: string | null } | undefined>,
  sleep: (ms: number) => Promise<void>,
  budgetMs: number = RUNNING_BUILD_POLL_MS,
  intervalMs: number = RUNNING_BUILD_POLL_INTERVAL_MS,
): Promise<string | null | undefined> {
  for (let waited = 0; ; waited += intervalMs) {
    const view = await readView().catch(() => undefined);
    if (view?.extensionBuild !== undefined) return view.extensionBuild;
    if (waited >= budgetMs) return undefined;
    await sleep(intervalMs);
  }
}

/** `graft update` wired to this checkout, the daemon doctor and the extension presenter. */
export function updateGraft(
  host: DaemonHost,
  env: NodeJS.ProcessEnv = process.env,
): Promise<number> {
  const root = checkoutRoot();
  const stableFolder = stableExtensionFolder();
  const verifyDeps: UpdateVerifyDeps = {
    doctor: () => runDoctor(false, liveDoctorIo(host)),
    readRunningBuild: () =>
      pollRunningExtensionBuild(
        () => liveDoctorIo(host).daemon(),
        (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      ),
    readStableBuild: () => readBuildStamp(join(stableFolder, "build-info.json")),
    readDaemonBuild: () =>
      readBuildStamp(join(root, "apps", "chrome-extension", "native-dist", "build-info.json")),
    stableFolder,
    presentExtension: (folder) => presentStableExtension(folder),
    write: (line) => process.stdout.write(line),
  };
  const depth = verifyDepth(env);
  // The re-executed child is the newly built CLI verifying the crossing that produced it: it must
  // not rebuild (or wait for idle) again, and the depth cap keeps it from re-executing further.
  if (depth >= 1) return runUpdateVerifyFlow(verifyDeps);
  return runUpdateWhenIdle({
    probe: probeDaemonActivity,
    update: () =>
      runUpdateFlow({
        ...verifyDeps,
        rebuild: () => rebuildCheckout(root),
        reexecVerify: () => spawnVerify(root, env),
        verifyDepth: depth,
      }),
    write: (line) => process.stdout.write(line),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  });
}
