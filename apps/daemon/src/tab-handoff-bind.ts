// Hand-off bind-address policy, split out of tab-handoff.ts (which carries the relay
// itself) so the pure validation lives in one small module: loopback, or a named
// private/shared (mesh-VPN) address. No wildcards.

export interface HandoffBind {
  /** Address to listen on. */
  listen: string;
  /** Address to print in the link. */
  display: string;
}

/** Bindable addresses: loopback, or a named private/shared (mesh-VPN) address. No wildcards. */
export function validateHandoffBind(address: string | undefined): HandoffBind {
  const named = (address ?? "").trim();
  if (!named || named === "127.0.0.1" || named === "localhost")
    return { listen: "127.0.0.1", display: "127.0.0.1" };
  if (named === "::1") return { listen: "::1", display: "::1" };
  if (named === "0.0.0.0" || named === "::")
    throw new Error(
      "HANDOFF_BIND_REFUSED: name one loopback or private address instead of every interface",
    );
  if (isPrivateIpv4(named)) return { listen: named, display: named };
  throw new Error(
    "HANDOFF_BIND_REFUSED: bind loopback or a named private address (for example a LAN or mesh-VPN address of this machine)",
  );
}

const PRIVATE_IPV4_RANGES: ReadonlyArray<readonly [number, number]> = [
  [0x0a00_0000, 0x0aff_ffff],
  [0x7f00_0000, 0x7fff_ffff],
  [0xac10_0000, 0xac1f_ffff],
  [0xc0a8_0000, 0xc0a8_ffff],
  [0x6440_0000, 0x647f_ffff],
];

function isPrivateIpv4(address: string): boolean {
  const parts = address.split(".");
  if (parts.length !== 4 || parts.some((part) => !/^\d{1,3}$/.test(part))) return false;
  const octets = parts.map(Number);
  if (octets.some((octet) => octet > 255)) return false;
  const value = octets.reduce((acc, octet) => acc * 256 + octet, 0);
  return PRIVATE_IPV4_RANGES.some(([lo, hi]) => value >= lo && value <= hi);
}
