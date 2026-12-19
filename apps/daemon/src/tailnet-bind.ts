// Default private listener for hand-off and approvals links when the operator opted into the
// Tailscale listener (GRAFT_LISTEN_TAILNET=1). Unset or unset-like keeps the loopback default.
import { networkInterfaces } from "node:os";
import { findTailnetAddress } from "./remote-bind.js";

export function tailnetListenEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = env.GRAFT_LISTEN_TAILNET?.trim().toLowerCase();
  return value === "1" || value === "true";
}

/**
 * The Tailscale IPv4 address to bind hand-off/approval surfaces on when tailnet listening is
 * enabled; undefined keeps the loopback-only default. `interfaces` is injectable for tests.
 */
export function defaultTailnetBind(
  env: NodeJS.ProcessEnv = process.env,
  interfaces: ReturnType<typeof networkInterfaces> = networkInterfaces(),
): string | undefined {
  if (!tailnetListenEnabled(env)) return undefined;
  return findTailnetAddress(interfaces);
}
