import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  graftDataDirectory,
  ensureOwnerKey,
  ensurePrivateDir,
  foreignSocket,
  UntrustedDirError,
} from "@graft/location";
import { createProductionRuntime } from "./production-runtime.js";
import { startCoreTransport } from "./core-transport.js";
import { parseRemoteFlags, resolveRemoteListenConfig } from "./remote-bind.js";
import { clearOwner, serveOwner, type OwnerOptions } from "./core-owner.js";
import { startSessionKeepalive, type SessionKeepalive } from "./session-keepalive.js";
import {
  sharedDispatcherGuard,
  sharedGuardedFetch,
  stopSharedDispatcherGuard,
} from "./dispatcher-guard.js";
import { resetDaemonConnections } from "./wake-reset.js";
import { parseDaemonLifecycleFlags, watchOwnerPid } from "./lifecycle-flags.js";

export async function acquireCoreLock(
  directory: string,
  options: OwnerOptions = {},
): Promise<() => Promise<void>> {
  const fix = "Set GRAFT_DATA_DIR to a directory you own with mode 700.";
  if (process.platform === "win32") await mkdir(directory, { recursive: true });
  else await ensurePrivateDir(directory, { fix });
  // Verified before the socket is claimed: 0700 directory + 0600 owner-key, owned by this user.
  await ensureOwnerKey(directory, { fix });
  const identity = createHash("sha256").update(resolve(directory).toLowerCase()).digest("hex");
  const address =
    process.platform === "win32"
      ? "\\\\.\\pipe\\graft-core-owner-" + identity
      : join(directory, "core-owner.sock");
  if (process.platform !== "win32") {
    // A foreign socket is refused before connect.
    const problem = foreignSocket(address);
    if (problem) throw new UntrustedDirError(address, problem, fix);
  }
  await clearOwner(directory, address, options);
  const stop = await serveOwner(address, options);
  return async () => {
    await stop();
  };
}

function assertExistingDaemon(directory: string): void {
  const identity = createHash("sha256").update(resolve(directory).toLowerCase()).digest("hex");
  const address =
    process.platform === "win32"
      ? "\\\\.\\pipe\\graft-core-owner-" + identity
      : join(directory, "core-owner.sock");
  if (process.platform !== "win32" && !existsSync(address)) {
    throw new Error("EXISTING_DAEMON_REQUIRED: no running core daemon found in " + directory);
  }
}

export async function startStandaloneCore(): Promise<void> {
  const args = process.argv.slice(2);
  const lifecycle = parseDaemonLifecycleFlags(args);
  const directory = resolve(process.env.GRAFT_CORE_DATA_DIR ?? graftDataDirectory());
  if (lifecycle.requireExistingDaemon) assertExistingDaemon(directory);
  const remote = await resolveRemoteListenConfig(parseRemoteFlags(args), {
    dataDir: directory,
  });
  let stopNow: (() => void) | undefined;
  let stopOwnerWatch: (() => void) | undefined;
  const unlock = await acquireCoreLock(directory, { onYield: () => stopNow?.() });
  let runtime: ReturnType<typeof createProductionRuntime> | undefined;
  let core: Awaited<ReturnType<typeof startCoreTransport>> | undefined;
  let keepalive: SessionKeepalive | undefined;
  let stopWakeReset: (() => void) | undefined;
  try {
    runtime = createProductionRuntime(directory);
    await runtime.ready;
    const activity = runtime.activity;
    core = await startCoreTransport(directory, runtime, activity, remote ? { remote } : {});
    const guard = sharedDispatcherGuard();
    stopWakeReset = guard.subscribe(() => {
      resetDaemonConnections(runtime, core);
    });
    guard.start();
    const origin = process.env.GRAFT_BROWSER_ORIGIN;
    if (origin)
      throw new Error(
        "Browser bootstrap requires the installed native supervisor; omit GRAFT_BROWSER_ORIGIN.",
      );
    process.stdout.write("Core ready. Native clients can discover it in the data directory.\n");
    reportRemoteReady(core, remote);
    keepalive = await startSessionKeepalive(directory, { fetch: sharedGuardedFetch() });
    await new Promise<void>((resolveStop) => {
      stopNow = resolveStop;
      if (lifecycle.ownerPid !== undefined) {
        stopOwnerWatch = watchOwnerPid(lifecycle.ownerPid, () => resolveStop());
      }
      process.once("SIGINT", resolveStop);
      process.once("SIGTERM", resolveStop);
    });
  } finally {
    try {
      stopOwnerWatch?.();
      keepalive?.stop();
      stopWakeReset?.();
      await stopSharedDispatcherGuard();
      await core?.close();
      await runtime?.close();
    } finally {
      await unlock();
    }
  }
}

/** Prints where the opt-in remote listener is and what the operator still needs to copy. */
function reportRemoteReady(
  core: Awaited<ReturnType<typeof startCoreTransport>>,
  remote: Awaited<ReturnType<typeof resolveRemoteListenConfig>>,
): void {
  if (!core.remote) return;
  process.stdout.write(`Remote core listening on ${core.remote.endpoint}\n`);
  if (remote?.tokenFile && remote.tokenSource === "generated")
    process.stdout.write(`Remote token saved to ${remote.tokenFile} (mode 0600).\n`);
  if (remote?.readToken)
    process.stdout.write(
      "Remote read-only token active: health, browser list and tool list only.\n",
    );
}
