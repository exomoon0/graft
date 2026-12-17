// Zero-config ephemeral tunnel setup for the hand-off relay. `cloudflared tunnel --url`
// needs no account, login or config file. If the binary is not on PATH, the official
// release binary for this platform/arch is downloaded into Graft's data `bin` directory
// on first use. Verification is fail-closed and never silent: the downloaded bytes must
// match a published SHA-256 (the release asset digest when the API provides one, and the
// release-body checksum — for tarball assets that checksum names the binary inside the
// archive, which is checked after extraction). Anything else refuses the install.
import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { access, mkdir, readFile, rename, writeFile, chmod } from "node:fs/promises";
import { gunzipSync } from "node:zlib";
import { constants } from "node:fs";
import { delimiter, join } from "node:path";
import { lookup as dnsLookup } from "node:dns";

export const TUNNEL_BINARY_NAME = "cloudflared";
const RELEASES_LATEST_URL = "https://api.github.com/repos/cloudflare/cloudflared/releases/latest";
const TUNNEL_TIMEOUT_MS = 20_000;
const DOWNLOAD_TIMEOUT_MS = 120_000;

export interface TunnelAsset {
  /** Release asset file name. */
  asset: string;
  /** True when the asset is a tarball holding the binary (extract member `cloudflared`). */
  tarball: boolean;
  executableName: string;
}

/**
 * The official release asset for a platform/arch, or undefined when none is published.
 * Detection is exactly `process.platform` + `process.arch` (darwin arm64/x64, linux
 * arm64/x64 and windows x64 are covered; the rest refuse with an actionable error).
 */
export function tunnelAssetFor(
  platform: string = process.platform,
  arch: string = process.arch,
): TunnelAsset | undefined {
  const arm64 = arch === "arm64";
  const x64 = arch === "x64";
  if (!arm64 && !x64) return undefined;
  if (platform === "darwin")
    return {
      asset: arm64 ? "cloudflared-darwin-arm64.tgz" : "cloudflared-darwin-amd64.tgz",
      tarball: true,
      executableName: TUNNEL_BINARY_NAME,
    };
  if (platform === "linux")
    return {
      asset: arm64 ? "cloudflared-linux-arm64" : "cloudflared-linux-amd64",
      tarball: false,
      executableName: TUNNEL_BINARY_NAME,
    };
  if (platform === "win32" && x64)
    return {
      asset: "cloudflared-windows-amd64.exe",
      tarball: false,
      executableName: "cloudflared.exe",
    };
  return undefined;
}

export interface TunnelBinaryResult {
  /** Command to spawn: a PATH name or an absolute cached path. */
  command: string;
  source: "path" | "cache" | "downloaded";
}

export interface EnsureTunnelBinaryDeps {
  binDir: string;
  platform?: string;
  arch?: string;
  fetchImpl?: typeof fetch;
  findOnPath?: (name: string) => Promise<string | undefined>;
  log?: (line: string) => void;
}

/**
 * Resolves the tunnel binary: PATH first, then a verified cache copy in `binDir`, then a
 * verified download. Throws an actionable Error when no verified binary can be provided.
 */
export async function ensureTunnelBinary(
  deps: EnsureTunnelBinaryDeps,
): Promise<TunnelBinaryResult> {
  const log = deps.log ?? (() => undefined);
  const asset = tunnelAssetFor(deps.platform, deps.arch);
  const executableName = asset?.executableName ?? TUNNEL_BINARY_NAME;
  const onPath = await (deps.findOnPath ?? findOnPath)(TUNNEL_BINARY_NAME);
  if (onPath) {
    log(`tunnel binary found on PATH: ${onPath}`);
    return { command: onPath, source: "path" };
  }
  const cached = join(deps.binDir, executableName);
  if (await verifiedCache(cached)) {
    log(`tunnel binary already installed and verified: ${cached}`);
    return { command: cached, source: "cache" };
  }
  if (!asset)
    throw new Error(
      "TUNNEL_UNSUPPORTED_PLATFORM: no official tunnel binary is published for " +
        `${deps.platform ?? process.platform}/${deps.arch ?? process.arch}; ` +
        "install the tunnel binary manually or use --bind instead of --tunnel",
    );
  const installed = await downloadVerified(deps, asset, cached, log);
  return { command: installed, source: "downloaded" };
}

interface ReleaseAsset {
  name: string;
  url: string;
  size?: number;
  digest?: string;
}

const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

async function downloadVerified(
  deps: EnsureTunnelBinaryDeps,
  asset: TunnelAsset,
  destination: string,
  log: (line: string) => void,
): Promise<string> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const release = await fetchJson(fetchImpl, RELEASES_LATEST_URL);
  const found = releaseAssets(release).find((entry) => entry.name === asset.asset);
  if (!found)
    throw new Error(
      `TUNNEL_DOWNLOAD_FAILED: the latest release has no ${asset.asset} asset; ` +
        "install the tunnel binary manually or use --bind instead of --tunnel",
    );
  const sizeNote = found.size ? ` (${found.size} bytes)` : "";
  log(`tunnel binary not found; downloading ${asset.asset}${sizeNote} from the official release…`);
  const bytes = await fetchBytes(fetchImpl, found.url);
  const bodyChecksum = bodyChecksums(release).get(asset.asset);
  const digestChecksum = found.digest?.startsWith("sha256:") ? found.digest.slice(7) : undefined;
  const requireMatch = (label: string, actual: string, expected: string | undefined) => {
    if (!expected) return;
    if (actual !== expected)
      throw new Error(
        `TUNNEL_CHECKSUM_MISMATCH: ${label} sha256 ${actual} does not match the published checksum ${expected}; ` +
          "refusing to install. Delete the download cache and retry, or install the tunnel binary manually",
      );
  };
  let binary: Uint8Array;
  if (asset.tarball) {
    requireMatch("downloaded archive", sha256(bytes), digestChecksum);
    binary = extractTarballMember(bytes, TUNNEL_BINARY_NAME);
    requireMatch("extracted binary", sha256(binary), bodyChecksum);
    if (!digestChecksum && !bodyChecksum)
      throw new Error(
        "TUNNEL_UNVERIFIABLE: no published checksum for this asset; refusing to install an unverified binary",
      );
  } else {
    requireMatch("downloaded binary", sha256(bytes), digestChecksum ?? bodyChecksum);
    if (!digestChecksum && !bodyChecksum)
      throw new Error(
        "TUNNEL_UNVERIFIABLE: no published checksum for this asset; refusing to install an unverified binary",
      );
    binary = bytes;
  }
  log(`verified sha256 ${sha256(binary)}`);
  await mkdir(deps.binDir, { recursive: true });
  const temporary = `${destination}.download`;
  await writeFile(temporary, binary);
  await chmod(temporary, 0o755);
  await rename(temporary, destination);
  await writeFile(`${destination}.sha256`, `${sha256(binary)}\n`);
  log(`installed tunnel binary: ${destination}`);
  return destination;
}

async function verifiedCache(path: string): Promise<boolean> {
  try {
    const [bytes, recorded] = await Promise.all([
      readFile(path),
      readFile(`${path}.sha256`, "utf8"),
    ]);
    return sha256(bytes) === recorded.trim();
  } catch {
    return false;
  }
}

function releaseAssets(release: Record<string, unknown>): ReleaseAsset[] {
  const assets = Array.isArray(release.assets) ? release.assets : [];
  return assets.flatMap((entry) => {
    if (!entry || typeof entry !== "object") return [];
    const asset = entry as Record<string, unknown>;
    if (typeof asset.name !== "string" || typeof asset.browser_download_url !== "string") return [];
    return [
      {
        name: asset.name,
        url: asset.browser_download_url,
        ...(typeof asset.size === "number" ? { size: asset.size } : {}),
        ...(typeof asset.digest === "string" ? { digest: asset.digest } : {}),
      },
    ];
  });
}

/** The release body's `assetname: hex` checksum list (tarball entries name the inner binary). */
export function parseBodyChecksums(body: string): Map<string, string> {
  const checksums = new Map<string, string>();
  for (const match of body.matchAll(/([A-Za-z0-9._-]+):\s*([0-9a-f]{64})/g)) {
    const [name, hex] = [match[1], match[2]];
    if (name && hex) checksums.set(name, hex.toLowerCase());
  }
  return checksums;
}

function bodyChecksums(release: Record<string, unknown>): Map<string, string> {
  return parseBodyChecksums(typeof release.body === "string" ? release.body : "");
}

async function fetchJson(fetchImpl: typeof fetch, url: string): Promise<Record<string, unknown>> {
  const reply = await fetchImpl(url, {
    headers: { accept: "application/vnd.github+json", "user-agent": "graft" },
    signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
  });
  if (!reply.ok)
    throw new Error(`TUNNEL_DOWNLOAD_FAILED: release metadata answered HTTP ${reply.status}`);
  return (await reply.json()) as Record<string, unknown>;
}

async function fetchBytes(fetchImpl: typeof fetch, url: string): Promise<Uint8Array> {
  const reply = await fetchImpl(url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
  if (!reply.ok)
    throw new Error(`TUNNEL_DOWNLOAD_FAILED: the release asset answered HTTP ${reply.status}`);
  return new Uint8Array(await reply.arrayBuffer());
}

/** Default PATH lookup: the first PATH directory holding an executable file of that name. */
export async function findOnPath(name: string): Promise<string | undefined> {
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, name);
    try {
      await access(candidate, constants.X_OK);
      return candidate;
    } catch {
      // Not here; keep walking PATH.
    }
  }
  return undefined;
}

/** Extracts one named member from a gzipped tar archive (ustar headers, no external tools). */
export function extractTarballMember(bytes: Uint8Array, member: string): Uint8Array {
  const tar = gunzipSync(bytes);
  let offset = 0;
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    const name = headerText(header, 0, 100);
    const prefix = headerText(header, 345, 155);
    const fullName = prefix ? `${prefix}/${name}` : name;
    const size = Number.parseInt(headerText(header, 124, 12).trim() || "0", 8);
    const type = String.fromCharCode(header[156] ?? 48);
    const dataStart = offset + 512;
    if ((type === "0" || type === "\0") && fullName.split("/").at(-1) === member)
      return tar.subarray(dataStart, dataStart + size);
    offset = dataStart + Math.ceil(size / 512) * 512;
  }
  throw new Error(`TUNNEL_DOWNLOAD_FAILED: the downloaded archive has no ${member} member`);
}

function headerText(header: Uint8Array, start: number, length: number): string {
  const slice = header.subarray(start, start + length);
  const end = slice.indexOf(0);
  return Buffer.from(end === -1 ? slice : slice.subarray(0, end)).toString("utf8");
}

type SpawnFn = (command: string, args: string[]) => ChildProcess;

/** Bounded DNS-propagation wait after the tunnel prints its host (see waitForTunnelDns). */
export const TUNNEL_DNS_TIMEOUT_MS = 8_000;
export const TUNNEL_DNS_INTERVAL_MS = 250;

export interface TunnelDnsDeps {
  /** Resolves one hostname; rejecting (e.g. ENOTFOUND) means "not propagated yet". */
  lookup?: (hostname: string) => Promise<unknown>;
  timeoutMs?: number;
  intervalMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  /** Stops the wait promptly (Ctrl-C / teardown) instead of sleeping out the timeout. */
  signal?: AbortSignal;
}

export interface EphemeralTunnel {
  publicUrl: string;
  stop(): void;
  /** Resolves once the tunnel child has exited (or was killed after stop()). */
  exited: Promise<void>;
}

function defaultLookup(hostname: string): Promise<unknown> {
  return new Promise((resolve, reject) =>
    dnsLookup(hostname, (error, address) => (error ? reject(error) : resolve(address))),
  );
}

const realSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function resolvesOnce(
  lookup: (hostname: string) => Promise<unknown>,
  hostname: string,
): Promise<boolean> {
  try {
    await lookup(hostname);
    return true;
  } catch {
    return false;
  }
}

function dnsAborted(signal: AbortSignal | undefined): boolean {
  return Boolean(signal?.aborted);
}

function dnsSettings(deps: TunnelDnsDeps): {
  lookup: (hostname: string) => Promise<unknown>;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  timeoutMs: number;
  intervalMs: number;
  signal: AbortSignal | undefined;
} {
  return {
    lookup: deps.lookup ?? defaultLookup,
    sleep: deps.sleep ?? realSleep,
    now: deps.now ?? Date.now,
    timeoutMs: deps.timeoutMs ?? TUNNEL_DNS_TIMEOUT_MS,
    intervalMs: Math.min(Math.max(deps.intervalMs ?? TUNNEL_DNS_INTERVAL_MS, 1), 1_000),
    signal: deps.signal,
  };
}

/**
 * Polls DNS until `hostname` resolves, bounded by `timeoutMs` (default 8s). A fresh
 * trycloudflare host is printed before Cloudflare DNS propagates it, and handing the URL
 * out immediately makes macOS cache the negative answer (`ERR_NAME_NOT_RESOLVED`) for
 * minutes. Returns true when DNS answered, false on timeout (the caller still hands out
 * the URL: other machines resolve it fine, only this one's cache was the problem).
 */
export async function waitForTunnelDns(
  hostname: string,
  deps: TunnelDnsDeps = {},
): Promise<boolean> {
  const settings = dnsSettings(deps);
  const deadline = settings.now() + settings.timeoutMs;
  while (!dnsAborted(settings.signal)) {
    if (await resolvesOnce(settings.lookup, hostname)) return !dnsAborted(settings.signal);
    if (dnsAborted(settings.signal)) return false;
    if (settings.now() >= deadline) return false;
    await settings.sleep(Math.min(settings.intervalMs, Math.max(deadline - settings.now(), 0)));
  }
  return false;
}

function tunnelHostname(publicUrl: string): string {
  try {
    return new URL(publicUrl).hostname;
  } catch {
    return "";
  }
}

/**
 * The quick-tunnel host in `cloudflared` stderr, or undefined. The banner prints other
 * `https://` URLs first (the Cloudflare terms and account pages), so a first-URL match
 * hands back the terms page; only a `trycloudflare.com` host is the tunnel.
 */
export function extractTunnelUrl(text: string): string | undefined {
  return /https:\/\/[a-z0-9-]+\.trycloudflare\.com/gi.exec(text)?.[0];
}

/** Tracks a tunnel child so stop() is idempotent, escalates to SIGKILL, and exited resolves. */
function trackTunnelChild(child: ChildProcess): { stop(): void; exited: Promise<void> } {
  let exited = false;
  let stopRequested = false;
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  let resolveExited: () => void = () => undefined;
  const exitedPromise = new Promise<void>((done) => {
    resolveExited = done;
  });
  const markExited = () => {
    if (exited) return;
    exited = true;
    if (killTimer) clearTimeout(killTimer);
    resolveExited();
  };
  child.once?.("exit", markExited);
  child.once?.("close", markExited);
  const stop = () => {
    if (exited || stopRequested) return;
    stopRequested = true;
    try {
      child.kill?.();
    } catch {
      // The child is already gone.
    }
    killTimer = setTimeout(() => {
      if (exited) return;
      try {
        child.kill?.("SIGKILL");
      } catch {
        // Nothing left to kill.
      }
    }, 1_500);
    killTimer.unref?.();
  };
  return { stop, exited: exitedPromise };
}

/**
 * Spawns the tunnel binary against a loopback URL and resolves with the public URL it prints.
 * The quick-tunnel URL needs no account or config. A missing binary rejects; callers treat
 * that as "no tunnel" (ensureTunnelBinary normally resolves the binary beforehand).
 */
export function spawnEphemeralTunnel(
  url: string,
  command: string = TUNNEL_BINARY_NAME,
  spawnFn: SpawnFn = spawn,
  dnsDeps: TunnelDnsDeps = {},
): Promise<EphemeralTunnel> {
  return new Promise((resolve, reject) => {
    const signal = dnsDeps.signal;
    if (signal?.aborted) {
      reject(new Error("tunnel aborted"));
      return;
    }
    let child: ChildProcess;
    try {
      child = spawnFn(command, ["tunnel", "--url", url]);
    } catch (error) {
      reject(
        new Error(
          `tunnel binary could not start: ${error instanceof Error ? error.message : String(error)}`,
        ),
      );
      return;
    }
    const tracked = trackTunnelChild(child);
    let settled = false;
    let urlSeen = false;
    const cleanupAbort = () => signal?.removeEventListener("abort", onAbort);
    const fail = (message: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(startTimer);
      cleanupAbort();
      tracked.stop();
      reject(new Error(message));
    };
    const stopAndReject = (message: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(startTimer);
      cleanupAbort();
      tracked.stop();
      const fallback = setTimeout(() => reject(new Error(message)), 2_000);
      fallback.unref?.();
      void tracked.exited.then(() => {
        clearTimeout(fallback);
        reject(new Error(message));
      });
    };
    const onAbort = () => stopAndReject("tunnel aborted");
    const startTimer = setTimeout(
      () => stopAndReject("tunnel did not print a public URL in time"),
      TUNNEL_TIMEOUT_MS,
    );
    startTimer.unref?.();
    signal?.addEventListener("abort", onAbort, { once: true });
    child.on("error", (error) => fail(`tunnel binary not available: ${error.message}`));
    // The banner arrives in pieces and prints the terms URL before the tunnel host, so
    // search the accumulated output for the trycloudflare host on every chunk.
    let output = "";
    child.stderr?.on("data", (chunk: Buffer | string) => {
      if (settled || urlSeen) return;
      output += chunk.toString();
      const publicUrl = extractTunnelUrl(output);
      if (!publicUrl) return;
      urlSeen = true;
      const clean = publicUrl.replace(/\/$/, "");
      // Do not hand the URL out until its DNS resolves (bounded): an immediate open on
      // this machine caches ENOTFOUND for minutes. The start timer stops once the URL
      // prints; the DNS wait has its own 8s bound.
      clearTimeout(startTimer);
      void waitForTunnelDns(tunnelHostname(clean), dnsDeps).then(() => {
        cleanupAbort();
        if (settled) return;
        if (signal?.aborted) {
          fail("tunnel aborted");
          return;
        }
        settled = true;
        resolve({ publicUrl: clean, stop: tracked.stop, exited: tracked.exited });
      });
    });
  });
}
