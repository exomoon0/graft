import { ProfileUsageError } from "./profile-proxy.js";
import type { NetworkPolicy } from "./network-policy.js";

// Per-profile transport network policy flags (--allow-private-network, --allow-loopback). The
// resolved policy is stored on the profile's state entry so a later launch without the flags
// reuses it, and a running profile is reused only when any explicitly requested policy values
// match the stored ones. Both default to true so ordinary local development keeps working;
// false fails closed at the guard proxy before any socket connects.

export interface NetworkPolicyFields {
  allowPrivateNetwork?: boolean | undefined;
  allowLoopback?: boolean | undefined;
}

export interface NetworkPolicyRequest {
  allowPrivateNetwork?: boolean | undefined;
  allowLoopback?: boolean | undefined;
}

function validateValue(name: string, value: unknown): boolean {
  if (typeof value !== "boolean") throw new ProfileUsageError(`--${name} must be true or false.`);
  return value;
}

/** The policy stored on a profile entry; missing fields take the safe local-dev default true. */
export function persistedNetworkPolicy(entry: NetworkPolicyFields): NetworkPolicy {
  const allowPrivateNetwork =
    entry.allowPrivateNetwork === undefined
      ? true
      : validateValue("allow-private-network", entry.allowPrivateNetwork);
  const allowLoopback =
    entry.allowLoopback === undefined ? true : validateValue("allow-loopback", entry.allowLoopback);
  return { allowPrivateNetwork, allowLoopback };
}

/** Only the flags a launch explicitly requested; an empty object means reuse stored policy. */
export function requestedNetworkPolicy(options: NetworkPolicyRequest): NetworkPolicyRequest {
  const requested: NetworkPolicyRequest = {};
  if (options.allowPrivateNetwork !== undefined)
    requested.allowPrivateNetwork = validateValue(
      "allow-private-network",
      options.allowPrivateNetwork,
    );
  if (options.allowLoopback !== undefined)
    requested.allowLoopback = validateValue("allow-loopback", options.allowLoopback);
  return requested;
}

/** Merges explicit flags over the stored (or default true) policy. */
export function resolveNetworkPolicy(
  stored: NetworkPolicyFields,
  requested: NetworkPolicyRequest,
): NetworkPolicy {
  const base = persistedNetworkPolicy(stored);
  return {
    allowPrivateNetwork: requested.allowPrivateNetwork ?? base.allowPrivateNetwork,
    allowLoopback: requested.allowLoopback ?? base.allowLoopback,
  };
}

/** A copy of the entry carrying the resolved policy as explicit booleans. */
export function withNetworkPolicy<T extends NetworkPolicyFields>(
  entry: T,
  policy: NetworkPolicy,
): T {
  return {
    ...entry,
    allowPrivateNetwork: policy.allowPrivateNetwork,
    allowLoopback: policy.allowLoopback,
  };
}

/** True when every explicitly requested field equals the stored policy. */
export function networkPolicyMatches(
  requested: NetworkPolicyRequest,
  current: NetworkPolicyFields,
): boolean {
  const stored = persistedNetworkPolicy(current);
  if (
    requested.allowPrivateNetwork !== undefined &&
    requested.allowPrivateNetwork !== stored.allowPrivateNetwork
  )
    return false;
  if (requested.allowLoopback !== undefined && requested.allowLoopback !== stored.allowLoopback)
    return false;
  return true;
}

/** Reuse guard: policy can only change via a restart, so a mismatched request says how. */
export function assertNetworkPolicyMatches(
  name: string,
  requested: NetworkPolicyRequest | undefined,
  current: NetworkPolicyFields,
): void {
  if (!requested) return;
  if (!networkPolicyMatches(requested, current))
    throw new Error(
      `Profile ${name} is already running with different network policy; ` +
        `stop it first: graft browsers stop ${name}`,
    );
}
