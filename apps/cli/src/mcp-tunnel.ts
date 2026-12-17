import { join } from "node:path";
import type { ChildProcess } from "node:child_process";
import { graftDataDirectory } from "@graft/location";
import {
  ensureTunnelBinary,
  spawnEphemeralTunnel,
  type EnsureTunnelBinaryDeps,
  type EphemeralTunnel,
  type TunnelDnsDeps,
} from "@graft/utilities";
import { redactSecret } from "./mcp-expose.js";

// Built-in quick tunnel for `graft mcp --http --tunnel`: reuses the verified cloudflared binary
// resolver and the shared DNS-propagation wait from @graft/utilities (the same path the hand-off
// relay uses), with one extra guarantee here: the public URL is only the origin, the bearer token
// is never placed in it, and the child is stopped and awaited on shutdown.

export const CLOUDFLARED_INSTALL_HINT =
  "Install cloudflared from https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/ " +
  "(macOS: brew install cloudflared; Windows: winget install --id Cloudflare.cloudflared; " +
  "Linux: use Cloudflare's package repository or download the release binary).";

export interface StartCloudflaredTunnelDeps {
  /** Test seam: resolves the cloudflared binary. Default: PATH, verified cache, or verified download. */
  ensureBinary?: (deps: EnsureTunnelBinaryDeps) => Promise<{ command: string; source: string }>;
  spawnFn?: (command: string, args: string[]) => ChildProcess;
  dns?: TunnelDnsDeps;
  signal?: AbortSignal;
  secret?: string;
  log?: (line: string) => void;
  binDir?: string;
  dataDirectory?: string;
}

export interface StartedTunnel {
  publicUrl: string;
  mcpUrl: string;
  hostname: string;
  stop(): void;
  exited: Promise<void>;
}

async function resolveCloudflared(
  deps: StartCloudflaredTunnelDeps,
  binDir: string,
  log: (line: string) => void,
): Promise<string> {
  try {
    const resolved = await (deps.ensureBinary ?? ensureTunnelBinary)({ binDir, log });
    return resolved.command;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(
      `cloudflared is not available: ${redactSecret(detail, deps.secret)}\n${CLOUDFLARED_INSTALL_HINT}`,
      { cause: error },
    );
  }
}

async function spawnCloudflared(
  localOrigin: string,
  command: string,
  deps: StartCloudflaredTunnelDeps,
): Promise<EphemeralTunnel> {
  try {
    return await spawnEphemeralTunnel(localOrigin, command, deps.spawnFn, {
      ...(deps.dns ?? {}),
      ...(deps.signal ? { signal: deps.signal } : {}),
    });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`cloudflared tunnel could not start: ${redactSecret(detail, deps.secret)}`, {
      cause: error,
    });
  }
}

/**
 * Resolves cloudflared and starts a quick tunnel to the local MCP origin. Throws an actionable
 * error with install guidance when no verified binary can be resolved, and a redacted error when
 * the child cannot start or is aborted.
 */
export async function startCloudflaredTunnel(
  localOrigin: string,
  deps: StartCloudflaredTunnelDeps = {},
): Promise<StartedTunnel> {
  const log =
    deps.log ?? ((line: string) => process.stderr.write(`${redactSecret(line, deps.secret)}\n`));
  const binDir = deps.binDir ?? join(deps.dataDirectory ?? graftDataDirectory(), "bin");
  const command = await resolveCloudflared(deps, binDir, log);
  if (deps.signal?.aborted) throw new Error("tunnel aborted");
  const tunnel = await spawnCloudflared(localOrigin, command, deps);
  let hostname: string;
  try {
    hostname = new URL(tunnel.publicUrl).hostname;
  } catch {
    tunnel.stop();
    throw new Error("cloudflared tunnel returned an invalid public URL");
  }
  const publicUrl = tunnel.publicUrl.replace(/\/+$/, "");
  return {
    publicUrl,
    mcpUrl: `${publicUrl}/mcp`,
    hostname,
    stop: tunnel.stop,
    exited: tunnel.exited,
  };
}
