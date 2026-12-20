import { ProfileUsageError } from "./profile-proxy.js";
import type { NetworkPolicy } from "./network-policy.js";
import type { LaunchOptions, ManagedProfile } from "./profile-manager.js";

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

export function normalizeTimezone(value: string | undefined): string | undefined {
  const text = value?.trim();
  if (!text) return undefined;
  if (!/^[A-Za-z0-9_+-]+(?:\/[A-Za-z0-9_+-]+)*$/.test(text) || text.length > 64)
    throw new Error(`--timezone is not a valid IANA zone name: ${value}`);
  return text;
}

export function normalizeLocale(value: string | undefined): string | undefined {
  const text = value?.trim().replace(/_/g, "-");
  if (!text) return undefined;
  if (!/^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/.test(text) || text.length > 32)
    throw new Error(`--locale is not a valid locale tag: ${value}`);
  return text;
}

/** Persists requested timezone/locale on the entry, keeping a stored value when omitted. */
export function withLocation<T extends ManagedProfile>(entry: T, options: LaunchOptions): T {
  const timezone = normalizeTimezone(options.timezone);
  const locale = normalizeLocale(options.locale);
  const next = { ...entry };
  if (timezone !== undefined) next.timezone = timezone;
  if (locale !== undefined) next.locale = locale;
  return next;
}

/** Reuse guard for timezone/locale: a running profile must match any explicit request. */
export function assertLocationMatches(
  name: string,
  options: LaunchOptions,
  current: ManagedProfile,
): void {
  const timezone = normalizeTimezone(options.timezone);
  const locale = normalizeLocale(options.locale);
  if (timezone !== undefined && timezone !== current.timezone)
    throw new Error(
      `Profile ${name} is already running with a different timezone; stop it first: graft browsers stop ${name}`,
    );
  if (locale !== undefined && locale !== current.locale)
    throw new Error(
      `Profile ${name} is already running with a different locale; stop it first: graft browsers stop ${name}`,
    );
}
