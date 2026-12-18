import { randomUUID } from "node:crypto";
import { flag, has, type Args } from "browserkit/dist/args.js";
import type { Command } from "browserkit/dist/usage.js";
import { dataDirectory } from "./client.js";
import {
  ProfileManager,
  validateProfileName,
  type ProfileEntry,
  type StopResult,
} from "./profile-manager.js";

// `graft sandbox`: a one-command, self-destructing Chrome for untrusted links/pages. It is a
// managed profile like any other (its own --user-data-dir, probed debugging port) except that
// the name/dir are generated per run and the profile is deleted when the command ends — on
// Ctrl+C, when the window is closed, or when --ttl runs out. It never touches the daily
// profile: separate folder, and the Graft extension is not loaded into it.

export const SANDBOX_PREFIX = "sandbox-";

export const SANDBOX_HELP = `Usage: graft sandbox [url] [--headless] [--port <n>] [--ttl <seconds>] [--json]
       graft sandbox stop <name>
       graft browsers sandbox [url] [--headless] [--port <n>] [--ttl <seconds>] [--json]

Opens Chrome in a brand-new, empty profile under a generated sandbox-<id> name — its own
cookies and storage, never your daily profile's — and loads no extension into it, for opening
links you do not trust yet. The command stays in the foreground and destroys the profile
(stops Chrome, deletes its folder) when you press Ctrl+C, close the window, or --ttl expires;
the same destroy is available any time as: graft sandbox stop <name>. The folder is checked
with real paths: symlink escapes and real Chrome/Chromium/Brave/Edge user-data folders are
refused untouched, and stale sessions or locks from a crashed run are recovered on the next
sandbox command.

  [url]              http(s) page to open (default about:blank)
  --headless         run Chrome headless
  --port <n>         debugging port (probed free; default is picked near the profile's)
  --ttl <seconds>    destroy the profile after this long even if Chrome is still open
  --json             print the started sandbox as one JSON line on stdout

Local only: no proxy, fingerprint or evasion logic of any kind.`;

/** A generated sandbox profile name: the reserved prefix plus 12 hex characters. */
export function sandboxProfileName(
  suffix: string = randomUUID().replace(/-/g, "").slice(0, 12),
): string {
  return validateProfileName(`${SANDBOX_PREFIX}${suffix.toLowerCase()}`);
}

/** Whether a profile name is a sandbox profile (the only kind `sandbox stop` will delete). */
export function isSandboxName(name: string | undefined): boolean {
  return (
    typeof name === "string" &&
    name.startsWith(SANDBOX_PREFIX) &&
    /^sandbox-[a-z0-9][a-z0-9_-]{0,23}$/.test(name)
  );
}

/** The slice of ProfileManager the sandbox runner needs (faked in tests, no real Chrome). */
export interface SandboxManager {
  create(name: string): Promise<ProfileEntry>;
  launch(
    name: string,
    options: {
      headless?: boolean;
      port?: number | undefined;
      startUrl?: string;
      loadExtension?: boolean;
      sandbox?: { ownerPid?: number; deadlineAt?: number };
    },
  ): Promise<ProfileEntry>;
  list(): Promise<ProfileEntry[]>;
  remove(name: string): Promise<StopResult & { removed: boolean }>;
}

export interface SandboxDeps {
  stdout(text: string): void;
  stderr(text: string): void;
  manager: SandboxManager;
  sleep?(ms: number, signal?: AbortSignal): Promise<void>;
  signal?: AbortSignal;
  now?(): number;
  nextName?(): string;
  /** Process liveness check for stale sandbox recovery (injectable in tests). */
  isAlive?(pid: number): boolean;
}

const message = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

function defaultIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Cleans up sandbox profiles left by a crashed or expired run: a session whose owner CLI pid
 * is dead, whose wall-clock deadline passed, or a stopped orphan with no owner is removed
 * through the normal verified stop/remove path. Live sessions owned by another process are
 * left untouched.
 */
function staleSandbox(
  entry: ProfileEntry,
  now: number,
  isAlive: (pid: number) => boolean,
): boolean {
  if (entry.sandboxDeadlineAt !== undefined && now >= entry.sandboxDeadlineAt) return true;
  if (entry.sandboxOwnerPid !== undefined) return !isAlive(entry.sandboxOwnerPid);
  return entry.status !== "running";
}

async function recoverStaleSandboxes(deps: SandboxDeps, currentName?: string): Promise<void> {
  const now = deps.now ?? Date.now;
  const isAlive = deps.isAlive ?? defaultIsAlive;
  const listed = await deps.manager.list().catch(() => [] as ProfileEntry[]);
  for (const entry of listed) {
    if (!isSandboxName(entry.name) || entry.name === currentName) continue;
    if (!staleSandbox(entry, now(), isAlive)) continue;
    try {
      await deps.manager.remove(entry.name);
      deps.stderr(`Recovered stale sandbox ${entry.name} (stopped and deleted its profile).\n`);
    } catch (error) {
      deps.stderr(`graft sandbox: could not recover ${entry.name}: ${message(error)}\n`);
    }
  }
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const done = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
  });
}

async function destroy(deps: SandboxDeps, name: string): Promise<boolean> {
  try {
    await deps.manager.remove(name);
    deps.stderr(`Destroyed sandbox profile ${name} (folder deleted).\n`);
    return true;
  } catch (error) {
    deps.stderr(`graft sandbox: could not destroy ${name}: ${message(error)}\n`);
    return false;
  }
}

async function stopSandbox(args: Args, deps: SandboxDeps): Promise<number> {
  const name = args.positional[1] ?? "";
  if (!isSandboxName(name)) {
    deps.stderr("Usage: graft sandbox stop <sandbox-name> (names start with sandbox-)\n");
    return 2;
  }
  await recoverStaleSandboxes(deps, name);
  if (!(await destroy(deps, name))) return 1;
  if (has(args, "json")) deps.stdout(`${JSON.stringify({ destroyed: name })}\n`);
  return 0;
}

function ttlMsOf(args: Args): number | undefined {
  if (args.flags.ttl === true) throw new Error("Usage: graft sandbox --ttl <seconds>");
  const raw = flag(args, "ttl");
  if (raw === undefined) return undefined;
  const seconds = Number(raw);
  if (!Number.isFinite(seconds) || seconds <= 0 || seconds > 86_400)
    throw new Error(`--ttl must be seconds up to 86400 (got "${raw}")`);
  return Math.round(seconds * 1000);
}

interface LaunchPlan {
  url?: string;
  ttlMs?: number;
  port?: number;
  name: string;
}

function sandboxPortOf(args: Args): number | undefined {
  const rawPort = flag(args, "port");
  if (rawPort === undefined) return undefined;
  const port = Number(rawPort);
  if (!Number.isInteger(port) || port < 0 || port > 65_535)
    throw new Error(`Invalid --port: ${rawPort}`);
  return port;
}

function parseLaunchPlan(args: Args, deps: SandboxDeps): LaunchPlan {
  const url = flag(args, "url") ?? args.positional[0];
  const ttlMs = ttlMsOf(args);
  const port = sandboxPortOf(args);
  const name = deps.nextName?.() ?? sandboxProfileName();
  if (!isSandboxName(name)) throw new Error(`sandbox name must start with ${SANDBOX_PREFIX}`);
  return {
    name,
    ...(url ? { url } : {}),
    ...(ttlMs === undefined ? {} : { ttlMs }),
    ...(port === undefined ? {} : { port }),
  };
}

function announceLaunch(
  args: Args,
  deps: SandboxDeps,
  plan: LaunchPlan,
  entry: ProfileEntry,
): void {
  if (has(args, "json")) {
    deps.stdout(
      `${JSON.stringify({
        sandbox: plan.name,
        name: entry.name,
        pid: entry.pid,
        port: entry.port,
        userDataDir: entry.userDataDir,
        ...(plan.url ? { url: plan.url } : {}),
      })}\n`,
    );
    return;
  }
  deps.stdout(
    `Sandbox ${plan.name} open (pid ${entry.pid}, port ${entry.port}) in its own empty profile; ` +
      `your daily Chrome is untouched. Ctrl+C destroys it.${plan.url ? ` Opening ${plan.url}.` : ""}\n`,
  );
}

/** Waits until Ctrl+C, the window closes, or the TTL deadline passes — whichever is first. */
async function waitForSandboxEnd(
  deps: SandboxDeps,
  name: string,
  deadline: number | undefined,
): Promise<void> {
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? defaultSleep;
  while (!deps.signal?.aborted) {
    if (deadline !== undefined && now() >= deadline) return;
    const listed = await deps.manager.list().catch(() => [] as ProfileEntry[]);
    const current = listed.find((candidate) => candidate.name === name);
    if (!current || current.status !== "running") return;
    const remaining =
      deadline === undefined ? 1_000 : Math.max(1, Math.min(1_000, deadline - now()));
    await sleep(remaining, deps.signal);
  }
}

async function launchSandbox(args: Args, deps: SandboxDeps): Promise<number> {
  const plan = parseLaunchPlan(args, deps);
  const now = deps.now ?? Date.now;
  await recoverStaleSandboxes(deps);
  const deadline = plan.ttlMs === undefined ? undefined : now() + plan.ttlMs;
  let entry: ProfileEntry;
  let created = false;
  try {
    await deps.manager.create(plan.name);
    created = true;
    entry = await deps.manager.launch(plan.name, {
      headless: has(args, "headless"),
      ...(plan.port === undefined ? {} : { port: plan.port }),
      ...(plan.url ? { startUrl: plan.url } : {}),
      loadExtension: false,
      sandbox: {
        ownerPid: process.pid,
        ...(deadline === undefined ? {} : { deadlineAt: deadline }),
      },
    });
  } catch (error) {
    if (created) await deps.manager.remove(plan.name).catch(() => undefined);
    deps.stderr(`graft sandbox: ${message(error)}\n`);
    return 1;
  }
  let destroyed: boolean;
  try {
    announceLaunch(args, deps, plan, entry);
    await waitForSandboxEnd(deps, plan.name, deadline);
  } finally {
    destroyed = await destroy(deps, plan.name);
  }
  return destroyed ? 0 : 1;
}

/** Runs the command; 2 for usage, 1 for a failed launch/destroy, 0 when the sandbox ended. */
export async function runSandbox(args: Args, deps: SandboxDeps): Promise<number> {
  try {
    if (args.positional[0] === "stop") return await stopSandbox(args, deps);
    return await launchSandbox(args, deps);
  } catch (error) {
    const text = message(error);
    if (/^(Usage:|--ttl must|Invalid --port)/.test(text)) {
      deps.stderr(`${text}\n`);
      return 2;
    }
    deps.stderr(`graft sandbox: ${text}\n`);
    return 1;
  }
}

function defaultManager(): SandboxManager {
  return new ProfileManager({ dataDir: dataDirectory() });
}

export function sandboxCommand(): Command {
  return {
    name: "sandbox",
    group: "Browser",
    summary: "ephemeral throwaway Chrome profile for untrusted pages; destroyed on exit",
    help: SANDBOX_HELP,
    run: async (args) => {
      const controller = new AbortController();
      const stop = (): void => controller.abort();
      process.once("SIGINT", stop);
      process.once("SIGTERM", stop);
      process.once("SIGHUP", stop);
      try {
        return await runSandbox(args, {
          stdout: (text) => process.stdout.write(text),
          stderr: (text) => process.stderr.write(text),
          manager: defaultManager(),
          signal: controller.signal,
        });
      } finally {
        process.removeListener("SIGINT", stop);
        process.removeListener("SIGTERM", stop);
        process.removeListener("SIGHUP", stop);
      }
    },
  };
}
