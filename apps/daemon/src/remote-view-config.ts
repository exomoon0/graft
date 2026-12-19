// Remote-view configuration: scoped bearer tokens, signing key for short-lived session tokens,
// idle-lock and stream bounds. Defaults are loopback-only and fail closed; a host integration
// (for example a remote-access config module) can pass a complete config or override fields.
import { createHash, randomBytes } from "node:crypto";
import { networkInterfaces } from "node:os";
import { validateHandoffBind, type HandoffBind } from "./tab-handoff-bind.js";
import { defaultTailnetBind } from "./tailnet-bind.js";

export type RemoteViewScope = "view" | "control";
export type RemoteViewFormat = "jpeg" | "webp";

export interface RemoteViewBearerToken {
  readonly token: string;
  readonly scopes: readonly RemoteViewScope[];
  /** Optional tab allowlist for this token; absent means every drivable tab. */
  readonly tabs?: readonly number[];
  /** Optional browser-profile allowlist (client ids/prefixes); absent means every profile. */
  readonly profiles?: readonly string[];
  readonly label?: string;
}

export interface RemoteViewConfig {
  readonly bearerTokens: RemoteViewBearerToken[];
  readonly signingKey: Buffer;
  readonly sessionTtlMs: number;
  readonly idleTimeoutMs: number;
  readonly ticketTtlMs: number;
  readonly drainMs: number;
  readonly maxFrameBytes: number;
  readonly bind: HandoffBind;
  readonly port: number;
  readonly maxSessions: number;
  readonly idleSweepMs: number;
  readonly maxMessageBytes: number;
  readonly minFps: number;
  readonly maxFps: number;
  readonly defaultQuality: number;
  readonly minQuality: number;
  readonly format: RemoteViewFormat;
  readonly maxWidth: number;
  readonly maxHeight: number;
  readonly highWaterBytes: number;
  readonly allowedOrigins: readonly string[];
  /** Extra Host header values a trusted reverse proxy may present. */
  readonly allowedHosts: readonly string[];
  /** Host-wide browser-profile allowlist; empty means profiles are not restricted by config. */
  readonly allowedProfiles: readonly string[];
}

export interface ResolvedRemoteViewConfig {
  readonly config: RemoteViewConfig;
  /** Set when no bearer token was configured and one was generated for this daemon. */
  readonly generatedToken?: string;
}

const DEFAULTS = {
  sessionTtlMs: 15 * 60_000,
  idleTimeoutMs: 5 * 60_000,
  ticketTtlMs: 30_000,
  drainMs: 100,
  maxFrameBytes: 512 * 1024,
  maxSessions: 8,
  idleSweepMs: 5_000,
  maxMessageBytes: 64 * 1024,
  minFps: 2,
  maxFps: 20,
  defaultQuality: 75,
  minQuality: 35,
  format: "jpeg" as RemoteViewFormat,
  maxWidth: 1600,
  maxHeight: 1000,
  highWaterBytes: 2 * 1024 * 1024,
};

export function remoteViewSigningKey(secret: Buffer | string): Buffer {
  if (Buffer.isBuffer(secret)) {
    if (secret.length >= 32) return Buffer.from(secret.subarray(0, 32));
    return createHash("sha256").update(secret).digest();
  }
  return createHash("sha256").update(secret).digest();
}

function parseScopes(raw: string | undefined): RemoteViewScope[] {
  if (raw === undefined) return ["view", "control"];
  const scopes = raw
    .split(",")
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);
  if (!scopes.length) return ["view", "control"];
  const parsed: RemoteViewScope[] = [];
  for (const scope of scopes) {
    if (scope !== "view" && scope !== "control")
      throw new Error("REMOTE_VIEW_CONFIG_INVALID: scopes must be view and/or control");
    if (!parsed.includes(scope)) parsed.push(scope);
  }
  return parsed;
}

function parseTabs(raw: string | undefined): number[] | undefined {
  if (!raw?.trim()) return undefined;
  const tabs: number[] = [];
  for (const part of raw.split(",")) {
    const value = Number(part.trim());
    if (!Number.isSafeInteger(value) || value < 0 || value > 2_147_483_647)
      throw new Error("REMOTE_VIEW_CONFIG_INVALID: tab allowlist must contain tab ids");
    tabs.push(value);
  }
  return tabs;
}

function intEnv(
  env: NodeJS.ProcessEnv,
  name: string,
  fallback: number,
  min: number,
  max: number,
): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || !Number.isInteger(value) || value < min || value > max)
    throw new Error(`REMOTE_VIEW_CONFIG_INVALID: ${name} must be an integer ${min}..${max}`);
  return value;
}

function listEnv(raw: string | undefined): string[] {
  if (!raw?.trim()) return [];
  return raw
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

/**
 * Reads the remote-view configuration from the environment. With no `GRAFT_REMOTE_VIEW_TOKEN`
 * (or `..._READ_TOKEN`) a random control token is generated and returned as `generatedToken`
 * so the daemon can write it to its owner-only connection file. Tokens are never logged.
 */
function hasControl(value: string): boolean {
  for (const char of value) {
    const code = char.charCodeAt(0);
    if (code < 32 || code === 127) return true;
  }
  return false;
}

function parseProfiles(raw: string | undefined): string[] | undefined {
  if (!raw?.trim()) return undefined;
  const profiles: string[] = [];
  for (const part of raw.split(",")) {
    const value = part.trim();
    if (!value || value.length > 80 || hasControl(value))
      throw new Error("REMOTE_VIEW_CONFIG_INVALID: profiles must be browser profile names or ids");
    if (!profiles.includes(value)) profiles.push(value);
  }
  return profiles;
}

function resolveTokens(
  env: NodeJS.ProcessEnv,
  allowedProfiles: readonly string[],
): {
  tokens: RemoteViewBearerToken[];
  generatedToken?: string;
} {
  const tokens: RemoteViewBearerToken[] = [];
  const tabs = parseTabs(env.GRAFT_REMOTE_VIEW_TABS);
  const profiles = allowedProfiles.length ? allowedProfiles : undefined;
  const control = env.GRAFT_REMOTE_VIEW_TOKEN?.trim();
  if (control) {
    tokens.push({
      token: control,
      scopes: parseScopes(env.GRAFT_REMOTE_VIEW_SCOPES),
      ...(tabs ? { tabs } : {}),
      ...(profiles ? { profiles } : {}),
      label: "primary",
    });
  }
  const read = env.GRAFT_REMOTE_VIEW_READ_TOKEN?.trim();
  if (read) {
    tokens.push({
      token: read,
      scopes: ["view"],
      ...(tabs ? { tabs } : {}),
      ...(profiles ? { profiles } : {}),
      label: "read",
    });
  }
  if (tokens.length) return { tokens };
  const generatedToken = randomBytes(32).toString("base64url");
  tokens.push({
    token: generatedToken,
    scopes: ["view", "control"],
    ...(profiles ? { profiles } : {}),
    label: "daemon",
  });
  return { tokens, generatedToken };
}

export interface RemoteViewConfigOptions {
  /** Test seam for interface inspection when GRAFT_LISTEN_TAILNET=1. */
  interfaces?: ReturnType<typeof networkInterfaces>;
  /** Named private P2P bind address when a pairing listener is active. */
  p2pBind?: string | undefined;
}

function resolveRemoteViewBind(
  env: NodeJS.ProcessEnv,
  options: RemoteViewConfigOptions,
): HandoffBind {
  const configured = env.GRAFT_REMOTE_VIEW_BIND?.trim();
  if (configured) return validateHandoffBind(configured);
  const tailnet = defaultTailnetBind(env, options.interfaces ?? networkInterfaces());
  return validateHandoffBind(tailnet ?? options.p2pBind);
}

export function resolveRemoteViewConfig(
  env: NodeJS.ProcessEnv = process.env,
  options: RemoteViewConfigOptions = {},
): ResolvedRemoteViewConfig {
  const allowedProfiles = parseProfiles(env.GRAFT_REMOTE_VIEW_PROFILES) ?? [];
  const { tokens, generatedToken } = resolveTokens(env, allowedProfiles);
  const signingSecret = env.GRAFT_REMOTE_VIEW_SIGNING_KEY;
  const signingKey = signingSecret ? remoteViewSigningKey(signingSecret) : randomBytes(32);
  const formatRaw = (env.GRAFT_REMOTE_VIEW_FORMAT ?? DEFAULTS.format).trim().toLowerCase();
  if (formatRaw !== "jpeg" && formatRaw !== "webp")
    throw new Error("REMOTE_VIEW_CONFIG_INVALID: format must be jpeg or webp");
  const minFps = intEnv(env, "GRAFT_REMOTE_VIEW_MIN_FPS", DEFAULTS.minFps, 1, 60);
  const maxFps = intEnv(env, "GRAFT_REMOTE_VIEW_MAX_FPS", DEFAULTS.maxFps, minFps, 60);
  const minQuality = intEnv(env, "GRAFT_REMOTE_VIEW_MIN_QUALITY", DEFAULTS.minQuality, 10, 95);
  const defaultQuality = intEnv(
    env,
    "GRAFT_REMOTE_VIEW_QUALITY",
    DEFAULTS.defaultQuality,
    minQuality,
    95,
  );
  const bind = resolveRemoteViewBind(env, options);
  const config: RemoteViewConfig = {
    bearerTokens: tokens,
    signingKey,
    sessionTtlMs: intEnv(
      env,
      "GRAFT_REMOTE_VIEW_SESSION_TTL_MS",
      DEFAULTS.sessionTtlMs,
      10_000,
      24 * 60 * 60_000,
    ),
    idleTimeoutMs: intEnv(
      env,
      "GRAFT_REMOTE_VIEW_IDLE_MS",
      DEFAULTS.idleTimeoutMs,
      5_000,
      24 * 60 * 60_000,
    ),
    bind,
    port: intEnv(env, "GRAFT_REMOTE_VIEW_PORT", 0, 0, 65_535),
    ticketTtlMs: intEnv(
      env,
      "GRAFT_REMOTE_VIEW_TICKET_TTL_MS",
      DEFAULTS.ticketTtlMs,
      1_000,
      300_000,
    ),
    drainMs: intEnv(env, "GRAFT_REMOTE_VIEW_DRAIN_MS", DEFAULTS.drainMs, 0, 5_000),
    maxFrameBytes: intEnv(
      env,
      "GRAFT_REMOTE_VIEW_MAX_FRAME_BYTES",
      DEFAULTS.maxFrameBytes,
      16 * 1024,
      16 * 1024 * 1024,
    ),
    maxSessions: intEnv(env, "GRAFT_REMOTE_VIEW_MAX_SESSIONS", DEFAULTS.maxSessions, 1, 64),
    idleSweepMs: intEnv(env, "GRAFT_REMOTE_VIEW_SWEEP_MS", DEFAULTS.idleSweepMs, 250, 60_000),
    maxMessageBytes: intEnv(
      env,
      "GRAFT_REMOTE_VIEW_MAX_MESSAGE_BYTES",
      DEFAULTS.maxMessageBytes,
      1024,
      1024 * 1024,
    ),
    minFps,
    maxFps,
    defaultQuality,
    minQuality,
    format: formatRaw,
    maxWidth: intEnv(env, "GRAFT_REMOTE_VIEW_MAX_WIDTH", DEFAULTS.maxWidth, 320, 3840),
    maxHeight: intEnv(env, "GRAFT_REMOTE_VIEW_MAX_HEIGHT", DEFAULTS.maxHeight, 240, 2160),
    highWaterBytes: intEnv(
      env,
      "GRAFT_REMOTE_VIEW_HIGH_WATER_BYTES",
      DEFAULTS.highWaterBytes,
      64 * 1024,
      64 * 1024 * 1024,
    ),
    allowedOrigins: listEnv(env.GRAFT_REMOTE_VIEW_ORIGINS),
    allowedHosts: listEnv(env.GRAFT_REMOTE_VIEW_HOSTS).map((host) => host.toLowerCase()),
    allowedProfiles,
  };
  return { config, ...(generatedToken ? { generatedToken } : {}) };
}
