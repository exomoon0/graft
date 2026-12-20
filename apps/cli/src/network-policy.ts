import { lookup as dnsLookup } from "node:dns/promises";

// Transport-level destination policy for locally launched managed profiles. A destination is
// classified before any socket is opened: cloud instance-metadata endpoints and link-local
// addresses are always refused, while private-network and loopback access are configurable
// (both default true so ordinary local development keeps working). Hostnames are resolved
// once, every returned address is checked, and callers pin the connection to the checked
// address so a DNS rebind between the check and the connect cannot win.

export interface NetworkPolicy {
  allowPrivateNetwork: boolean;
  allowLoopback: boolean;
}

export type PolicyCategory = "metadata" | "link-local" | "loopback" | "private" | "resolution";

export interface PolicyViolation {
  category: PolicyCategory;
  reason: string;
}

export type AddressResolver = (host: string) => Promise<{ address: string; family: number }[]>;

export type DestinationCheck =
  | { ok: true; host: string; address: string; family: 4 | 6; literal: boolean }
  | { ok: false; violation: PolicyViolation };

export const DEFAULT_NETWORK_POLICY: NetworkPolicy = {
  allowPrivateNetwork: true,
  allowLoopback: true,
};

const METADATA_HOSTNAMES = new Set([
  "metadata.google.internal",
  "metadata.goog",
  "instance-data",
  "instance-data.ec2.internal",
]);

const METADATA_V4 = new Set(["169.254.169.254", "169.254.170.2", "100.100.100.200"]);
const METADATA_V6 = new Set(["fd00:ec2:0:0:0:0:0:254", "fd20:ce:0:0:0:0:0:254"]);

function bare(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "");
}

/** Hostnames drop one trailing root dot; address literals drop an IPv6 zone suffix. */
export function normalizeHost(host: string): string {
  const cleaned = bare(host).replace(/%[^:]*$/, "");
  return cleaned.endsWith(".") ? cleaned.slice(0, -1) : cleaned;
}

function ipv4Parts(text: string): number[] | undefined {
  if (!/^\d{1,3}(?:\.\d{1,3}){3}$/.test(text)) return undefined;
  const parts = text.split(".").map((part) => Number(part));
  return parts.every((part) => part <= 255) ? parts : undefined;
}

function ipv6Side(part: string): number[] | undefined {
  if (!part) return [];
  const groups: number[] = [];
  for (const group of part.split(":")) {
    if (!/^[0-9a-f]{1,4}$/.test(group)) return undefined;
    groups.push(Number.parseInt(group, 16));
  }
  return groups;
}

function expandDottedTail(text: string): string | undefined {
  const dotted = /^(.*:)(\d{1,3}(?:\.\d{1,3}){3})$/.exec(text);
  if (!dotted) return text;
  const parts = ipv4Parts(dotted[2] ?? "");
  if (!parts) return undefined;
  const hi = ((parts[0] ?? 0) * 256 + (parts[1] ?? 0)).toString(16);
  const lo = ((parts[2] ?? 0) * 256 + (parts[3] ?? 0)).toString(16);
  return `${dotted[1] ?? ""}${hi}:${lo}`;
}

function ipv6Groups(text: string): number[] | undefined {
  const value = expandDottedTail(text);
  if (value === undefined) return undefined;
  const halves = value.split("::");
  if (halves.length > 2) return undefined;
  const left = ipv6Side(halves[0] ?? "");
  if (!left) return undefined;
  if (halves.length === 1) return left.length === 8 ? left : undefined;
  const right = ipv6Side(halves[1] ?? "");
  if (!right) return undefined;
  const missing = 8 - left.length - right.length;
  if (missing < 1) return undefined;
  return [...left, ...Array<number>(missing).fill(0), ...right];
}

function embeddedIpv4(groups: readonly number[]): number[] | undefined {
  const zero = (count: number): boolean => groups.slice(0, count).every((group) => group === 0);
  const mapped = zero(5) && groups[5] === 0xffff;
  const compatible = zero(6);
  const nat64 =
    groups[0] === 0x64 &&
    groups[1] === 0xff9b &&
    groups[2] === 0 &&
    groups[3] === 0 &&
    groups[4] === 0 &&
    groups[5] === 0;
  if (!mapped && !compatible && !nat64) return undefined;
  const high = groups[6] ?? 0;
  const low = groups[7] ?? 0;
  return [Math.floor(high / 256), high % 256, Math.floor(low / 256), low % 256];
}

function canonicalIpv6(groups: readonly number[]): string {
  return groups.map((group) => group.toString(16)).join(":");
}

const PRIVATE_V4_RANGES: readonly [number, number, number][] = [
  [0, 0, 255],
  [10, 0, 255],
  [100, 64, 127],
  [172, 16, 31],
  [192, 168, 168],
  [224, 0, 255],
];

const LOOPBACK_V6 = new Set(["0:0:0:0:0:0:0:0", "0:0:0:0:0:0:0:1"]);

function inV4Range(parts: readonly number[], range: readonly [number, number, number]): boolean {
  const [first, low, high] = range;
  return parts[0] === first && (parts[1] ?? 0) >= low && (parts[1] ?? 0) <= high;
}

function isPrivateV4(parts: readonly number[]): boolean {
  return PRIVATE_V4_RANGES.some((range) => inV4Range(parts, range));
}

function ipv4Classification(
  parts: readonly number[],
  policy: NetworkPolicy,
): PolicyViolation | undefined {
  const text = parts.join(".");
  if (METADATA_V4.has(text)) return { category: "metadata", reason: `metadata address ${text}` };
  if (parts[0] === 169 && parts[1] === 254)
    return { category: "link-local", reason: `link-local address ${text}` };
  if (parts[0] === 127 && !policy.allowLoopback)
    return { category: "loopback", reason: `loopback address ${text}` };
  if (isPrivateV4(parts) && !policy.allowPrivateNetwork)
    return { category: "private", reason: `private address ${text}` };
  return undefined;
}

function ipv6SpecialViolation(
  canonical: string,
  groups: readonly number[],
  policy: NetworkPolicy,
): PolicyViolation | undefined {
  if (LOOPBACK_V6.has(canonical)) {
    if (policy.allowLoopback) return undefined;
    return { category: "loopback", reason: `loopback address ${canonical}` };
  }
  const embedded = embeddedIpv4(groups);
  if (!embedded) return undefined;
  const reason = ipv4Classification(embedded, policy);
  return reason ? { ...reason, reason: `${reason.reason} (via ${canonical})` } : undefined;
}

function ipv6RangeViolation(
  first: number,
  canonical: string,
  policy: NetworkPolicy,
): PolicyViolation | undefined {
  if (first >= 0xfe80 && first <= 0xfebf)
    return { category: "link-local", reason: `link-local address ${canonical}` };
  if ((first & 0xfe00) === 0xfc00 && !policy.allowPrivateNetwork)
    return { category: "private", reason: `private address ${canonical}` };
  return undefined;
}

function ipv6Classification(
  groups: readonly number[],
  policy: NetworkPolicy,
): PolicyViolation | undefined {
  const canonical = canonicalIpv6(groups);
  if (METADATA_V6.has(canonical))
    return { category: "metadata", reason: `metadata address ${canonical}` };
  const special = ipv6SpecialViolation(canonical, groups, policy);
  if (special) return special;
  return ipv6RangeViolation(groups[0] ?? 0, canonical, policy);
}

/** Why an address literal is refused under this policy, or undefined when it is allowed. */
export function classifyAddress(
  address: string,
  policy: NetworkPolicy,
): PolicyViolation | undefined {
  const value = normalizeHost(address);
  if (!value) return { category: "resolution", reason: "empty address" };
  const v4 = ipv4Parts(value);
  if (v4) return ipv4Classification(v4, policy);
  const v6 = ipv6Groups(value);
  if (v6) return ipv6Classification(v6, policy);
  return { category: "resolution", reason: `not an IP address: ${address}` };
}

/** Whether `host` is a literal IP address, and its normalized value and family when it is. */
export function parseAddressLiteral(host: string): { address: string; family: 4 | 6 } | undefined {
  const value = normalizeHost(host);
  const v4 = ipv4Parts(value);
  if (v4) return { address: v4.join("."), family: 4 };
  const v6 = ipv6Groups(value);
  if (v6) return { address: canonicalIpv6(v6), family: 6 };
  return undefined;
}

function metadataHostname(host: string): boolean {
  if (METADATA_HOSTNAMES.has(host)) return true;
  return host.endsWith(".metadata.goog") || host.endsWith(".metadata.google.internal");
}

/** Pre-resolution hostname checks: metadata names, reserved local names and address literals. */
export function classifyHostname(host: string, policy: NetworkPolicy): PolicyViolation | "resolve" {
  const value = normalizeHost(host);
  if (!value) return { category: "resolution", reason: "missing hostname" };
  if (metadataHostname(value)) return { category: "metadata", reason: `metadata host ${value}` };
  const literal = parseAddressLiteral(value);
  if (literal) return classifyAddress(literal.address, policy) ?? "resolve";
  if (value === "localhost" || value.endsWith(".localhost")) {
    if (!policy.allowLoopback) return { category: "loopback", reason: `loopback host ${value}` };
    return "resolve";
  }
  if (value.endsWith(".local") || value.endsWith(".internal")) {
    if (!policy.allowPrivateNetwork)
      return { category: "private", reason: `private host ${value}` };
    return "resolve";
  }
  return "resolve";
}

const defaultResolver: AddressResolver = (host) => dnsLookup(host, { all: true, verbatim: true });

async function resolveDestination(
  host: string,
  policy: NetworkPolicy,
  resolve: AddressResolver,
): Promise<DestinationCheck> {
  let found: { address: string; family: number }[];
  try {
    found = await resolve(host);
  } catch {
    return {
      ok: false,
      violation: { category: "resolution", reason: `could not resolve ${host}` },
    };
  }
  if (!Array.isArray(found) || found.length === 0)
    return {
      ok: false,
      violation: { category: "resolution", reason: `${host} did not resolve` },
    };
  for (const entry of found) {
    const violation = classifyAddress(entry.address, policy);
    if (violation)
      return {
        ok: false,
        violation: {
          category: violation.category,
          reason: `${host} resolved to ${violation.reason}`,
        },
      };
  }
  const first = found[0];
  if (!first)
    return {
      ok: false,
      violation: { category: "resolution", reason: `${host} did not resolve` },
    };
  const normalized = parseAddressLiteral(first.address);
  if (normalized)
    return {
      ok: true,
      host,
      address: normalized.address,
      family: normalized.family,
      literal: false,
    };
  const family = first.family === 6 || first.address.includes(":") ? 6 : 4;
  return { ok: true, host, address: first.address, family, literal: false };
}

/**
 * Checks a destination completely before any socket is opened: hostname rules first, then
 * every DNS answer (fail closed when any answer is refused or lookup fails). The returned
 * `address` is the pin the caller must connect to instead of resolving the name again.
 */
export async function checkDestination(
  rawHost: string,
  port: number,
  policy: NetworkPolicy,
  resolve: AddressResolver = defaultResolver,
): Promise<DestinationCheck> {
  const host = normalizeHost(rawHost);
  if (!host)
    return { ok: false, violation: { category: "resolution", reason: "missing hostname" } };
  if (!Number.isInteger(port) || port < 1 || port > 65_535)
    return { ok: false, violation: { category: "resolution", reason: `invalid port ${port}` } };
  const pre = classifyHostname(host, policy);
  if (pre !== "resolve") return { ok: false, violation: pre };
  const literal = parseAddressLiteral(host);
  if (literal)
    return { ok: true, host, address: literal.address, family: literal.family, literal: true };
  return resolveDestination(host, policy, resolve);
}

/** Formats a host for an authority/Host header, bracketing IPv6 literals. */
export function formatAuthorityHost(host: string): string {
  const value = normalizeHost(host);
  return value.includes(":") && !value.startsWith("[") ? `[${value}]` : value;
}
