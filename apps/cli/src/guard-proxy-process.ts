import { spawn, type ChildProcess } from "node:child_process";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { managedProfilesRoot } from "./profile-lifecycle.js";

// Lifecycle for the detached loopback guard proxy that a managed Chrome profile uses as its
// --proxy-server. The proxy must outlive the short-lived `graft browsers launch` command, so
// it runs as a small Node helper and reports its chosen loopback port through a ready file.
// The profile's state records its pid/port; stop/remove signal it and clean the sidecar files.
// The helper also watches the profile's Chrome pid and exits on its own if Chrome disappears.

export interface GuardProxyConfig {
  allowPrivateNetwork: boolean;
  allowLoopback: boolean;
  upstreamProxy?: string | undefined;
}

export interface GuardProxyHandle {
  pid: number;
  port: number;
  /** Tells the helper which Chrome pid owns it, so it can exit when that process is gone. */
  attachChrome?: ((pid: number) => Promise<void> | void) | undefined;
}

const READY_TIMEOUT_MS = 5_000;
const READY_POLL_MS = 25;

export function guardProxyReadyPath(dataDir: string, name: string): string {
  return join(managedProfilesRoot(dataDir), `${name}.guard.json`);
}

export function guardProxyMonitorPath(dataDir: string, name: string): string {
  return `${guardProxyReadyPath(dataDir, name)}.chrome`;
}

function helperPath(): string {
  return fileURLToPath(new URL("./guard-proxy-main.js", import.meta.url));
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function readReady(path: string): Promise<{ pid: number; port: number } | undefined> {
  try {
    const parsed = JSON.parse(await readFile(path, "utf8")) as {
      pid?: unknown;
      port?: unknown;
    };
    if (
      typeof parsed.pid === "number" &&
      Number.isSafeInteger(parsed.pid) &&
      parsed.pid > 0 &&
      typeof parsed.port === "number" &&
      Number.isInteger(parsed.port) &&
      parsed.port >= 1 &&
      parsed.port <= 65_535
    )
      return { pid: parsed.pid, port: parsed.port };
  } catch {
    // Not written yet or mid-rename.
  }
  return undefined;
}

function killGuardPid(pid: number, signal: NodeJS.Signals = "SIGTERM"): void {
  try {
    process.kill(pid, signal);
  } catch {
    // Already gone.
  }
}

async function acceptReady(
  readyFile: string,
  ready: { pid: number; port: number },
  pid: number,
): Promise<number | undefined> {
  if (ready.pid !== pid) killGuardPid(ready.pid);
  await rm(readyFile, { force: true }).catch(() => undefined);
  if (ready.pid !== pid || !isAlive(pid)) {
    killGuardPid(pid);
    return undefined;
  }
  return ready.port;
}

async function waitForGuardReady(readyFile: string, pid: number): Promise<number> {
  const deadline = Date.now() + READY_TIMEOUT_MS;
  for (;;) {
    const ready = await readReady(readyFile);
    if (ready) {
      const port = await acceptReady(readyFile, ready, pid);
      if (port === undefined)
        throw new Error(
          "Graft network policy guard proxy exited before it was ready; nothing was launched.",
        );
      return port;
    }
    if (!isAlive(pid)) {
      await rm(readyFile, { force: true }).catch(() => undefined);
      throw new Error(
        "Graft network policy guard proxy exited before it was ready; nothing was launched.",
      );
    }
    if (Date.now() >= deadline) {
      killGuardPid(pid);
      await rm(readyFile, { force: true }).catch(() => undefined);
      throw new Error(
        "Graft network policy guard proxy did not become ready in time; nothing was launched.",
      );
    }
    await new Promise((done) => setTimeout(done, READY_POLL_MS));
  }
}

/** Starts a detached guard-proxy helper and waits (bounded) for its ready file. */
export async function spawnGuardProxyProcess(options: {
  dataDir: string;
  name: string;
  config: GuardProxyConfig;
  spawnProcess?: (file: string, args: string[], env: NodeJS.ProcessEnv) => ChildProcess;
}): Promise<GuardProxyHandle> {
  const { dataDir, name, config } = options;
  const readyFile = guardProxyReadyPath(dataDir, name);
  const monitorFile = guardProxyMonitorPath(dataDir, name);
  await mkdir(dirname(readyFile), { recursive: true });
  await rm(readyFile, { force: true }).catch(() => undefined);
  await rm(monitorFile, { force: true }).catch(() => undefined);
  const env = {
    ...process.env,
    GRAFT_GUARD_PROXY_CONFIG: JSON.stringify(config),
    GRAFT_GUARD_PROXY_READY: readyFile,
    GRAFT_GUARD_PROXY_MONITOR: monitorFile,
  };
  const spawnProcess =
    options.spawnProcess ??
    ((file: string, args: string[], childEnv: NodeJS.ProcessEnv) =>
      spawn(file, args, { env: childEnv, detached: true, stdio: "ignore", windowsHide: true }));
  const child = spawnProcess(process.execPath, [helperPath()], env);
  const pid = child.pid;
  if (pid === undefined)
    throw new Error(
      "Graft network policy guard proxy did not start (no pid); nothing was launched.",
    );
  child.unref();
  const port = await waitForGuardReady(readyFile, pid);
  return {
    pid,
    port,
    attachChrome: async (chromePid: number) => {
      await writeFile(monitorFile, `${chromePid}\n`).catch(() => undefined);
    },
  };
}

/** Stops a profile's guard proxy helper and removes its sidecar files. */
export async function stopGuardProxyProcess(
  dataDir: string,
  name: string,
  pid: number | undefined,
): Promise<void> {
  if (pid !== undefined) killGuardPid(pid);
  await rm(guardProxyReadyPath(dataDir, name), { force: true }).catch(() => undefined);
  await rm(guardProxyMonitorPath(dataDir, name), { force: true }).catch(() => undefined);
}
