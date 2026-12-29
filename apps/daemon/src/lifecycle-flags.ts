// Orchestrator lifecycle flags for the standalone core daemon:
// - `requireExistingDaemon`: fail closed instead of starting a new daemon if none is running.
// - `ownerPid`: exit cleanly once the owning parent/orchestrator process is gone.

export interface DaemonLifecycleFlags {
  requireExistingDaemon: boolean;
  ownerPid?: number;
}

/**
 * Parses `--require-existing-daemon` and `--owner-pid <pid>` (or matching env vars).
 */
export function parseDaemonLifecycleFlags(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): DaemonLifecycleFlags {
  let requireExistingDaemon =
    env.GRAFT_REQUIRE_EXISTING_DAEMON === "1" || env.GRAFT_REQUIRE_EXISTING_DAEMON === "true";
  let ownerPid: number | undefined;
  if (env.GRAFT_OWNER_PID !== undefined && env.GRAFT_OWNER_PID.trim() !== "") {
    ownerPid = parsePid(env.GRAFT_OWNER_PID, "GRAFT_OWNER_PID");
  }

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? "";
    if (arg === "--require-existing-daemon") {
      requireExistingDaemon = true;
      continue;
    }
    if (arg === "--owner-pid") {
      const next = argv[i + 1];
      if (next === undefined) throw new Error("INVALID_INPUT: --owner-pid requires a PID");
      ownerPid = parsePid(next, "--owner-pid");
      i += 1;
      continue;
    }
    if (arg.startsWith("--owner-pid=")) {
      ownerPid = parsePid(arg.slice("--owner-pid=".length), "--owner-pid");
    }
  }

  return ownerPid !== undefined ? { requireExistingDaemon, ownerPid } : { requireExistingDaemon };
}

function parsePid(raw: string, name: string): number {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`INVALID_INPUT: ${name} must be a positive integer PID`);
  }
  const pid = Number(trimmed);
  if (!Number.isSafeInteger(pid) || pid <= 0) {
    throw new Error(`INVALID_INPUT: ${name} must be a positive integer PID`);
  }
  return pid;
}

/** True when `pid` still exists (`EPERM` counts as alive; `ESRCH` counts as dead). */
export function isPidAlive(pid: number, killFn: typeof process.kill = process.kill): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    killFn(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    return code === "EPERM";
  }
}

/**
 * Watches `ownerPid` and invokes `onOwnerExit` once when that process is no longer alive.
 * Returns a stop function that cancels the timer.
 */
export function watchOwnerPid(
  ownerPid: number,
  onOwnerExit: () => void,
  options: { intervalMs?: number; isAlive?: (pid: number) => boolean } = {},
): () => void {
  const intervalMs = options.intervalMs ?? 2_000;
  const check = options.isAlive ?? isPidAlive;
  let fired = false;
  const timer = setInterval(() => {
    if (fired) return;
    if (!check(ownerPid)) {
      fired = true;
      clearInterval(timer);
      onOwnerExit();
    }
  }, intervalMs);
  timer.unref?.();
  return () => {
    fired = true;
    clearInterval(timer);
  };
}
