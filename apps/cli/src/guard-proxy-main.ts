// Detached entry point for a managed profile's network-policy guard proxy. The parent CLI
// launches it before Chrome, reads the loopback port from GRAFT_GUARD_PROXY_READY, and later
// writes Chrome's pid to GRAFT_GUARD_PROXY_MONITOR so the helper exits when that Chrome dies.

import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { createNetworkPolicyProxy } from "./network-policy-proxy.js";

interface Config {
  allowPrivateNetwork?: boolean;
  allowLoopback?: boolean;
  upstreamProxy?: string;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function main(): Promise<void> {
  const configText = process.env.GRAFT_GUARD_PROXY_CONFIG;
  const readyPath = process.env.GRAFT_GUARD_PROXY_READY;
  const monitorPath = process.env.GRAFT_GUARD_PROXY_MONITOR;
  if (!configText || !readyPath) {
    process.stderr.write("guard proxy: missing configuration\n");
    process.exit(2);
  }
  let config: Config;
  try {
    config = JSON.parse(configText) as Config;
  } catch (error) {
    process.stderr.write(`guard proxy: invalid configuration: ${errorText(error)}\n`);
    process.exit(2);
  }
  const proxy = await createNetworkPolicyProxy({
    ...(typeof config.allowPrivateNetwork === "boolean"
      ? { allowPrivateNetwork: config.allowPrivateNetwork }
      : {}),
    ...(typeof config.allowLoopback === "boolean" ? { allowLoopback: config.allowLoopback } : {}),
    ...(config.upstreamProxy ? { upstreamProxy: config.upstreamProxy } : {}),
  });
  const payload = JSON.stringify({ pid: process.pid, port: proxy.port, host: proxy.host });
  await writeFile(`${readyPath}.tmp`, payload, { mode: 0o600 });
  await rename(`${readyPath}.tmp`, readyPath);

  let stopping = false;
  const shutdown = (): void => {
    if (stopping) return;
    stopping = true;
    clearInterval(watcher);
    void proxy
      .close()
      .catch(() => undefined)
      .finally(() => {
        void rm(readyPath, { force: true }).catch(() => undefined);
        if (monitorPath) void rm(monitorPath, { force: true }).catch(() => undefined);
        process.exit(0);
      });
    const forced = setTimeout(() => process.exit(0), 750);
    forced.unref();
  };

  const watcher = setInterval(() => {
    if (!monitorPath) return;
    void readFile(monitorPath, "utf8")
      .then((text) => {
        const pid = Number(text.trim());
        if (Number.isSafeInteger(pid) && pid > 0 && !alive(pid)) shutdown();
      })
      .catch(() => undefined);
  }, 1_000);
  watcher.unref();

  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
  process.on("SIGHUP", shutdown);
  process.on("uncaughtException", (error) => {
    process.stderr.write(`guard proxy: ${errorText(error)}\n`);
    shutdown();
  });
  process.on("unhandledRejection", (error) => {
    process.stderr.write(`guard proxy: ${errorText(error)}\n`);
    shutdown();
  });
}

void main().catch((error) => {
  process.stderr.write(`guard proxy: ${errorText(error)}\n`);
  process.exit(1);
});
