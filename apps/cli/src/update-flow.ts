import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dataDirectory } from "./client.js";
import { runDoctor } from "./doctor.js";
import { liveDoctorIo } from "./doctor-io.js";
import type { DaemonHost } from "./host.js";
import { probeDaemonActivity, runUpdateWhenIdle } from "./update-idle.js";

// `graft update` in one pass: wait until Graft is idle, fast-forward this checkout, run the setup
// script (it builds, reinstalls the native host and login service -- which restarts the daemon --
// and copies the new extension into its stable folder), then run `graft doctor`. A failed build
// stops before any restart, and a dirty checkout stops before anything is pulled or discarded.

/** The one line the user acts on when the extension on disk is not the daemon's build. */
export const EXTENSION_RELOAD_LINE =
  "Click Reload on the Graft card in chrome://extensions to load the new build.";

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

export interface UpdateFlowDeps {
  /** Pulls and rebuilds; on success the setup script has also restarted the daemon service. */
  rebuild: () => Promise<number> | number;
  doctor: () => Promise<number> | number;
  readStableBuild: () => Promise<string | undefined> | string | undefined;
  readDaemonBuild: () => Promise<string | undefined> | string | undefined;
  stableFolder: string;
  /** Opens chrome://extensions and puts the folder on the clipboard; both best effort. */
  presentExtension: (folder: string) => Promise<{ copied: boolean }> | { copied: boolean };
  write: (line: string) => void;
}

/**
 * Runs rebuild, the extension-build check, then doctor -- in that order, and never doctor after a
 * failed rebuild. A build mismatch is presented and reported as unfinished (exit 1), not as
 * success, even when doctor itself passes on the still-loaded old extension.
 */
export async function runUpdateFlow(deps: UpdateFlowDeps): Promise<number> {
  let code: number;
  try {
    code = await deps.rebuild();
  } catch (error) {
    deps.write(`Update failed (${messageOf(error)}); the daemon was not restarted.\n`);
    return 1;
  }
  if (code !== 0) {
    deps.write("Update stopped: the build failed, so the daemon was not restarted.\n");
    return code;
  }
  const readOrUndefined = async (
    read: () => Promise<string | undefined> | string | undefined,
  ): Promise<string | undefined> => {
    try {
      return await read();
    } catch {
      return undefined;
    }
  };
  const [stableBuild, daemonBuild] = await Promise.all([
    readOrUndefined(deps.readStableBuild),
    readOrUndefined(deps.readDaemonBuild),
  ]);
  let mismatch = false;
  if (needsExtensionReload(stableBuild, daemonBuild)) {
    mismatch = true;
    const presented = await Promise.resolve(deps.presentExtension(deps.stableFolder)).catch(() => ({
      copied: false,
    }));
    for (const line of extensionReloadLines(deps.stableFolder, presented.copied))
      deps.write(line + "\n");
  }
  const doctorCode = await Promise.resolve(deps.doctor()).catch(() => 1);
  if (mismatch) {
    deps.write("Update is not finished until the extension is reloaded.\n");
    return 1;
  }
  return doctorCode;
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

/**
 * The live rebuild: refuse a dirty tree, fast-forward, then run scripts/setup.mjs, which builds
 * Graft, reinstalls the native host and login service (restarting the daemon) and copies the new
 * extension into its stable folder. Any failure is a clean exit 1 before a restart can happen.
 */
export function rebuildCheckout(root: string = checkoutRoot()): number {
  const git: GitRunner = (args) =>
    execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  const pulled = pullFastForwardOnly(git);
  if (!pulled.ok) {
    if (pulled.reason === "dirty")
      process.stdout.write(`Local changes in ${root}; commit or stash them first.\n`);
    else if (pulled.reason === "pull")
      process.stdout.write(
        "Could not fast-forward this checkout (it has diverged from its remote); nothing was changed. Resolve it by hand, then run `graft update` again.\n",
      );
    else process.stdout.write(`Could not run git in ${root}; nothing was changed.\n`);
    return 1;
  }
  try {
    execFileSync(process.execPath, [join(root, "scripts", "setup.mjs"), "--no-agents"], {
      cwd: root,
      stdio: "inherit",
    });
  } catch (error) {
    process.stdout.write(
      `Setup/build failed (${messageOf(error)}); the daemon was not restarted.\n`,
    );
    return 1;
  }
  return 0;
}

async function presentStableExtension(folder: string): Promise<{ copied: boolean }> {
  const bridge = join(checkoutRoot(), "browser", "apps", "bridge", "dist");
  const { presentExtension } = (await import(
    pathToFileURL(join(bridge, "setup-extension.js")).href
  )) as { presentExtension: (folder: string) => { copied: boolean } };
  return presentExtension(folder);
}

/** `graft update` wired to this checkout, the daemon doctor and the extension presenter. */
export function updateGraft(host: DaemonHost): Promise<number> {
  const root = checkoutRoot();
  const stableFolder = stableExtensionFolder();
  return runUpdateWhenIdle({
    probe: probeDaemonActivity,
    update: () =>
      runUpdateFlow({
        rebuild: () => rebuildCheckout(root),
        doctor: () => runDoctor(false, liveDoctorIo(host)),
        readStableBuild: () => readBuildStamp(join(stableFolder, "build-info.json")),
        readDaemonBuild: () =>
          readBuildStamp(join(root, "apps", "chrome-extension", "native-dist", "build-info.json")),
        stableFolder,
        presentExtension: (folder) => presentStableExtension(folder),
        write: (line) => process.stdout.write(line),
      }),
    write: (line) => process.stdout.write(line),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  });
}
