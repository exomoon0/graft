import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { networkInterfaces } from "node:os";
import { join } from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";

// Explicit opt-in remote Core listener. The default daemon stays on 127.0.0.1 only (see
// loopback-guard.ts); a remote listener exists only when the operator asks for it with
// --listen-tailnet or --listen-host, and every request must carry a bearer token. Only loopback
// and Tailscale (100.64.0.0/10) bind addresses are accepted: there is no all-interfaces escape.
// For HTTPS/WSS, put Tailscale Serve in front of a loopback listener.

export const DEFAULT_REMOTE_PORT = 4781;
export const REMOTE_TOKEN_FILE = "remote-token";

/** What a remote device credential may do, enforced server-side on every Core request. */
export type RemoteScope = "full" | "read";

export interface RemoteFlags {
  listenTailnet: boolean;
  listenHost?: string;
  remotePort?: number;
  remoteToken?: string;
  remoteReadToken?: string;
  remoteProfiles?: string;
}

export interface BindValidation {
  host: string;
}

export interface RemoteListenConfig {
  host: string;
  port: number;
  /** Full-privilege device credential, presented as the bearer at the upgrade. */
  token: string;
  tokenSource: "flag" | "env" | "file" | "generated";
  tokenFile?: string;
  /** Optional read-only device credential: health, browser list and tool list only. */
  readToken?: string;
  /** Optional server-side profile allowlist (names or client ids/prefixes); empty = unrestricted. */
  profiles?: string[];
  /** Tests only: refuse a non-matching Host header even from a loopback peer. */
  strictHost?: boolean;
}

export interface RemoteResolveOptions {
  dataDir: string;
  env?: NodeJS.ProcessEnv;
  interfaces?: ReturnType<typeof networkInterfaces>;
}

export function isLoopbackBindHost(host: string): boolean {
  const value = host.trim().toLowerCase();
  return value === "127.0.0.1" || value === "localhost" || value === "::1";
}

/** True only for an IPv4 address inside Tailscale's 100.64.0.0/10 carrier-grade NAT range. */
export function isTailnetAddress(host: string): boolean {
  const parts = host.trim().split(".");
  if (parts.length !== 4) return false;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return false;
    if (part.length > 1 && part.startsWith("0")) return false;
    if (Number(part) > 255) return false;
  }
  const first = Number(parts[0]);
  const second = Number(parts[1]);
  return first === 100 && second >= 64 && second <= 127;
}

/** Validates the remote bind address; throws on anything outside loopback/Tailscale. */
export function validateBindHost(host: string | undefined): BindValidation {
  const value = String(host ?? "").trim();
  if (!value)
    throw new Error(
      "Refusing to bind the remote core: no bind address was given. Use --listen-tailnet or --listen-host <address>.",
    );
  const lower = value.toLowerCase();
  if (isLoopbackBindHost(lower)) return { host: lower };
  if (isTailnetAddress(lower)) return { host: lower };
  if (lower === "0.0.0.0" || lower === "::")
    throw new Error(
      `Refusing to bind the remote core to ${lower}: that would expose it on every network interface. ` +
        "Bind a Tailscale address with --listen-tailnet, or put Tailscale Serve (HTTPS/WSS) in front of a loopback listener.",
    );
  throw new Error(
    `Refusing to bind the remote core to ${value}: only loopback or Tailscale 100.64.0.0/10 ` +
      "addresses are allowed. Use --listen-tailnet.",
  );
}

/** The machine's Tailscale IPv4 address (100.64.0.0/10), preferring the tailscale interface. */
export function findTailnetAddress(
  interfaces: ReturnType<typeof networkInterfaces> = networkInterfaces(),
): string | undefined {
  const entries = Object.entries(interfaces);
  const ordered = [
    ...entries.filter(([name]) => /tailscale/i.test(name)),
    ...entries.filter(([name]) => !/tailscale/i.test(name)),
  ];
  for (const [, list] of ordered) {
    for (const info of list ?? []) {
      if (info.internal) continue;
      if (info.family !== "IPv4") continue;
      if (isTailnetAddress(info.address)) return info.address;
    }
  }
  return undefined;
}

/** Constant-time token compare via fixed-length hashes, so neither length nor prefix leaks. */
export function tokensEqual(expected: string, actual: string): boolean {
  const left = createHash("sha256").update(expected).digest();
  const right = createHash("sha256").update(actual).digest();
  return timingSafeEqual(left, right);
}

export function isLoopbackPeerAddress(address: string | undefined): boolean {
  const value = String(address ?? "")
    .trim()
    .toLowerCase();
  return (
    value === "127.0.0.1" ||
    value === "::1" ||
    value === "::ffff:127.0.0.1" ||
    value === "::ffff:7f00:1"
  );
}

/** Splits a Host header into a lowercase host and an optional port, handling [IPv6]:port. */
function parseHostHeader(value: string): { host: string; port?: number } | undefined {
  const trimmed = value.trim().toLowerCase();
  if (!trimmed) return undefined;
  if (trimmed.startsWith("[")) {
    const end = trimmed.indexOf("]");
    if (end < 0) return undefined;
    const host = trimmed.slice(1, end);
    const rest = trimmed.slice(end + 1);
    if (!rest) return { host };
    if (!rest.startsWith(":")) return undefined;
    const port = Number(rest.slice(1));
    return Number.isInteger(port) ? { host, port } : undefined;
  }
  const colon = trimmed.lastIndexOf(":");
  if (colon < 0) return { host: trimmed };
  if (trimmed.indexOf(":") !== colon) return { host: trimmed };
  const port = Number(trimmed.slice(colon + 1));
  if (!Number.isInteger(port)) return undefined;
  return { host: trimmed.slice(0, colon), port };
}

/**
 * Host header check for the remote listener. A loopback peer is the trusted local proxy path
 * (for example Tailscale Serve forwarding to 127.0.0.1), so it may present the tailnet hostname;
 * a direct non-loopback peer must name the exact bound address and port. Bearer auth is still
 * required on every path, and any Origin header is refused before this check.
 */
export function hostAllowed(
  header: string | undefined,
  expectedHost: string,
  expectedPort: number,
  peerAddress: string | undefined,
  options: { strict?: boolean } = {},
): boolean {
  if (!options.strict && isLoopbackPeerAddress(peerAddress)) return true;
  const parsed = parseHostHeader(String(header ?? ""));
  if (!parsed) return false;
  const expected = expectedHost
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "");
  if (parsed.host !== expected) return false;
  return parsed.port === undefined || parsed.port === expectedPort;
}

interface ValueFlag {
  missing: string;
  apply: (flags: RemoteFlags, value: string) => void;
}

function parseRemotePort(value: string): number {
  const port = Number(value);
  if (!Number.isInteger(port) || port < 0 || port > 65_535)
    throw new Error(`Invalid --remote-port: ${value}`);
  return port;
}

const VALUE_FLAGS: Record<string, ValueFlag> = {
  "--listen-host": {
    missing: "--listen-host needs a bind address.",
    apply: (flags, value) => {
      flags.listenHost = value;
    },
  },
  "--remote-port": {
    missing: "--remote-port needs a port number.",
    apply: (flags, value) => {
      flags.remotePort = parseRemotePort(value);
    },
  },
  "--remote-token": {
    missing: "--remote-token needs a token value.",
    apply: (flags, value) => {
      flags.remoteToken = value;
    },
  },
  "--remote-read-token": {
    missing: "--remote-read-token needs a token value.",
    apply: (flags, value) => {
      flags.remoteReadToken = value;
    },
  },
  "--remote-profiles": {
    missing: "--remote-profiles needs a comma-separated list of profile names or ids.",
    apply: (flags, value) => {
      flags.remoteProfiles = value;
    },
  },
};

export function parseRemoteFlags(argv: readonly string[]): RemoteFlags {
  const flags: RemoteFlags = { listenTailnet: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (!arg || arg === "--core") continue;
    if (arg === "--listen-tailnet") {
      flags.listenTailnet = true;
      continue;
    }
    if (arg === "--allow-insecure-bind")
      throw new Error(
        "--allow-insecure-bind was removed: the remote core only binds loopback or Tailscale " +
          "addresses. Use --listen-tailnet, or put Tailscale Serve (HTTPS/WSS) in front of a loopback listener.",
      );
    const [name, inline] = splitFlag(arg);
    const spec = VALUE_FLAGS[name];
    if (!spec) throw new Error(`Unknown daemon option: ${arg}`);
    const value = inline ?? argv[++index];
    if (!value) throw new Error(spec.missing);
    spec.apply(flags, value);
  }
  return flags;
}

/** Parses opt-in remote bind settings from environment variables for supervised daemons. */
export function parseRemoteEnv(env: NodeJS.ProcessEnv = process.env): RemoteFlags {
  const flags: RemoteFlags = { listenTailnet: false };
  const tailnet = env.GRAFT_LISTEN_TAILNET?.trim().toLowerCase();
  if (tailnet === "1" || tailnet === "true") flags.listenTailnet = true;
  const host = env.GRAFT_LISTEN_HOST?.trim();
  if (host) flags.listenHost = host;
  const port = env.GRAFT_REMOTE_PORT?.trim();
  if (port) flags.remotePort = parseRemotePort(port);
  return flags;
}

function splitFlag(arg: string): [string, string | undefined] {
  const equals = arg.indexOf("=");
  if (equals < 0) return [arg, undefined];
  return [arg.slice(0, equals), arg.slice(equals + 1)];
}

function validateToken(token: string): string {
  const value = String(token ?? "");
  if (!/^[\x21-\x7e]{1,512}$/.test(value))
    throw new Error("The remote token must be 1-512 printable ASCII characters without spaces.");
  return value;
}

async function tokenFromFile(path: string): Promise<string | undefined> {
  try {
    const value = (await readFile(path, "utf8")).trim();
    if (!value) return undefined;
    return validateToken(value);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

async function writeTokenFile(dataDir: string, token: string): Promise<string> {
  await mkdir(dataDir, { recursive: true });
  const path = join(dataDir, REMOTE_TOKEN_FILE);
  const temp = `${path}.${process.pid}.tmp`;
  await writeFile(temp, `${token}\n`, { mode: 0o600 });
  if (process.platform !== "win32") await chmod(temp, 0o600);
  await rename(temp, path);
  if (process.platform !== "win32") await chmod(path, 0o600);
  return path;
}

function assertNoDanglingFlags(flags: RemoteFlags): void {
  if (flags.remoteToken !== undefined)
    throw new Error("--remote-token needs --listen-tailnet or --listen-host <address>.");
  if (flags.remoteReadToken !== undefined)
    throw new Error("--remote-read-token needs --listen-tailnet or --listen-host <address>.");
  if (flags.remotePort !== undefined)
    throw new Error("--remote-port needs --listen-tailnet or --listen-host <address>.");
  if (flags.remoteProfiles !== undefined)
    throw new Error("--remote-profiles needs --listen-tailnet or --listen-host <address>.");
}

function hostForFlags(
  flags: RemoteFlags,
  interfaces: ReturnType<typeof networkInterfaces> | undefined,
): string {
  if (flags.listenTailnet && flags.listenHost !== undefined)
    throw new Error("Pass either --listen-tailnet or --listen-host <address>, not both.");
  const host = flags.listenTailnet ? findTailnetAddress(interfaces) : flags.listenHost;
  if (!host)
    throw new Error(
      "--listen-tailnet found no Tailscale address in 100.64.0.0/10 on this machine. " +
        "Connect Tailscale, or pass --listen-host <tailnet-ip>.",
    );
  return host;
}

interface ResolvedDeviceToken {
  token: string;
  tokenSource: RemoteListenConfig["tokenSource"];
  tokenFile?: string;
}

async function resolveDeviceToken(
  flags: RemoteFlags,
  options: RemoteResolveOptions,
): Promise<ResolvedDeviceToken> {
  const env = options.env ?? process.env;
  if (flags.remoteToken !== undefined)
    return { token: validateToken(flags.remoteToken), tokenSource: "flag" };
  if (env.GRAFT_REMOTE_TOKEN?.trim())
    return { token: validateToken(env.GRAFT_REMOTE_TOKEN.trim()), tokenSource: "env" };
  const path = join(options.dataDir, REMOTE_TOKEN_FILE);
  const existing = await tokenFromFile(path);
  if (existing) {
    if (process.platform !== "win32") await chmod(path, 0o600).catch(() => undefined);
    return { token: existing, tokenSource: "file", tokenFile: path };
  }
  const token = randomBytes(32).toString("base64url");
  return {
    token,
    tokenSource: "generated",
    tokenFile: await writeTokenFile(options.dataDir, token),
  };
}

function resolveReadToken(flags: RemoteFlags, env: NodeJS.ProcessEnv): string | undefined {
  const raw = flags.remoteReadToken ?? env.GRAFT_REMOTE_READ_TOKEN?.trim();
  return raw !== undefined && raw !== "" ? validateToken(raw) : undefined;
}

function validateProfileName(value: string): string {
  const profile = value.trim();
  if (!profile || profile.length > 80)
    throw new Error("Remote profile must be 1-80 printable characters without commas.");
  for (const char of profile) {
    const code = char.charCodeAt(0);
    if (code < 32 || code === 127 || char === ",")
      throw new Error("Remote profile must be 1-80 printable characters without commas.");
  }
  return profile;
}

function resolveProfiles(flags: RemoteFlags, env: NodeJS.ProcessEnv): string[] | undefined {
  const raw = flags.remoteProfiles ?? env.GRAFT_REMOTE_PROFILES;
  if (raw === undefined) return undefined;
  const profiles: string[] = [];
  for (const part of raw.split(",")) {
    const profile = validateProfileName(part);
    if (!profiles.includes(profile)) profiles.push(profile);
  }
  if (!profiles.length) throw new Error("At least one authorized remote profile is required.");
  return profiles;
}

/** Resolves an explicit remote listener config, or undefined when the daemon stays loopback-only. */
export async function resolveRemoteListenConfig(
  flags: RemoteFlags,
  options: RemoteResolveOptions,
): Promise<RemoteListenConfig | undefined> {
  const wantsListen = flags.listenTailnet || flags.listenHost !== undefined;
  if (!wantsListen) {
    assertNoDanglingFlags(flags);
    return undefined;
  }
  const validated = validateBindHost(hostForFlags(flags, options.interfaces));
  const device = await resolveDeviceToken(flags, options);
  const readToken = resolveReadToken(flags, options.env ?? process.env);
  if (readToken !== undefined && tokensEqual(device.token, readToken))
    throw new Error("The read-only remote token must be different from the full remote token.");
  const profiles = resolveProfiles(flags, options.env ?? process.env);
  return {
    host: validated.host,
    port: flags.remotePort ?? DEFAULT_REMOTE_PORT,
    token: device.token,
    tokenSource: device.tokenSource,
    ...(device.tokenFile ? { tokenFile: device.tokenFile } : {}),
    ...(readToken !== undefined ? { readToken } : {}),
    ...(profiles !== undefined ? { profiles } : {}),
  };
}

export function writeRemoteReply(response: ServerResponse, status: number, error: string): void {
  const headers: Record<string, string> = {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  };
  if (status === 401) headers["www-authenticate"] = "Bearer";
  response.writeHead(status, headers);
  response.end(JSON.stringify({ error }));
}

export function upgradePath(request: IncomingMessage): string | undefined {
  try {
    return new URL(request.url ?? "/", "http://localhost").pathname;
  } catch {
    return undefined;
  }
}
