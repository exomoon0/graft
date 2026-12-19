import { join } from "node:path";
import { graftDataDirectory } from "@graft/location";
import { ensureTunnelBinary, spawnEphemeralTunnel, type EphemeralTunnel } from "@graft/utilities";

// The tunnel helpers live in @graft/utilities so the CLI and daemon share one implementation.
export {
  TUNNEL_BINARY_NAME,
  tunnelAssetFor,
  ensureTunnelBinary,
  parseBodyChecksums,
  findOnPath,
  extractTarballMember,
  TUNNEL_DNS_TIMEOUT_MS,
  TUNNEL_DNS_INTERVAL_MS,
  waitForTunnelDns,
  extractTunnelUrl,
  spawnEphemeralTunnel,
  type TunnelAsset,
  type TunnelBinaryResult,
  type EnsureTunnelBinaryDeps,
  type TunnelDnsDeps,
  type EphemeralTunnel,
} from "@graft/utilities";

/** Find or verified-download the relay's tunnel binary. */
export async function spawnHandoffTunnel(
  url: string,
  directory?: string,
): Promise<EphemeralTunnel> {
  const resolved = await ensureTunnelBinary({
    binDir: join(directory ?? graftDataDirectory(), "bin"),
    log: (line) => process.stderr.write(`[graft-handoff] ${line}\n`),
  });
  return spawnEphemeralTunnel(url, resolved.command);
}
