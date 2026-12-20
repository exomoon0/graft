import { spawn, type ChildProcess } from "node:child_process";
import { createServer } from "node:net";

// Process helpers for managed Chrome profiles: spawning, liveness, signal escalation, port
// probing and the single Linux/headless --no-sandbox rule.

export function defaultSpawn(file: string, args: string[], env?: NodeJS.ProcessEnv): ChildProcess {
  return spawn(file, args, {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
    ...(env ? { env: { ...process.env, ...env } } : {}),
  });
}

export function defaultIsAlive(pid: number): boolean {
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

export function defaultKillPid(pid: number, signal: NodeJS.Signals): void {
  killChromePid(pid, signal);
}

/** True when nobody is listening on the port right now (a launch-time probe, not a reservation). */
export async function probeTcpPort(port: number): Promise<boolean> {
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
