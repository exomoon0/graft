// Connections model: truthful, secret-free view of which sites/profiles are connected,
// the permitted username/account, verification freshness, available operations/patches/watchers,
// and which principals hold effective read access. Passwords, cookies, tokens, and raw login
// secrets are NEVER represented here and are actively rejected/scrubbed.
import { z } from "zod";
import { findSecretKeyPath, isSecretKeyName, scrubSecretText } from "./secret-scrub.js";

/** Default freshness window before a confirmed verification becomes stale (15 minutes). */
export const CONNECTION_STALE_MS = 15 * 60 * 1000;

export const ConnectionStateSchema = z.enum(["confirmed", "stale", "unknown", "signed_out"]);
export type ConnectionState = z.infer<typeof ConnectionStateSchema>;

export const ConnectionEffectSchema = z.enum(["read", "write", "irreversible", "unknown"]);
export type ConnectionEffect = z.infer<typeof ConnectionEffectSchema>;

export const ConnectionOperationSchema = z
  .object({
    id: z.string().min(1).max(160),
    effect: ConnectionEffectSchema,
    grantedTo: z.array(z.string().min(1).max(120)).max(100),
  })
  .strict();
export type ConnectionOperation = z.infer<typeof ConnectionOperationSchema>;

export const ConnectionPatchRefSchema = z
  .object({
    slug: z.string().min(1).max(64),
    title: z.string().min(1).max(200).optional(),
  })
  .strict();
export type ConnectionPatchRef = z.infer<typeof ConnectionPatchRefSchema>;

export const ConnectionWatcherRefSchema = z
  .object({
    id: z.string().min(1).max(160),
    title: z.string().min(1).max(200),
    enabled: z.boolean(),
  })
  .strict();
export type ConnectionWatcherRef = z.infer<typeof ConnectionWatcherRefSchema>;

export const ConnectionEntrySchema = z
  .object({
    id: z.string().min(1).max(256),
    site: z.string().min(1).max(253),
    origin: z.string().min(1).max(300),
    profile: z.string().min(1).max(120),
    account: z.string().max(200).optional(),
    state: ConnectionStateSchema,
    verifiedAt: z.string().max(60).optional(),
    staleReason: z.string().max(240).optional(),
    operations: z.array(ConnectionOperationSchema).max(200),
    patches: z.array(ConnectionPatchRefSchema).max(100),
    watchers: z.array(ConnectionWatcherRefSchema).max(100),
    principals: z.array(z.string().min(1).max(120)).max(100),
    grantIds: z.array(z.string().min(1).max(120)).max(200),
  })
  .strict();
export type ConnectionEntry = z.infer<typeof ConnectionEntrySchema>;

export const ConnectionVerificationRecordSchema = z
  .object({
    site: z.string().min(1).max(253),
    origin: z.string().min(1).max(300),
    profile: z.string().min(1).max(120),
    account: z.string().max(200).optional(),
    signedIn: z.union([z.boolean(), z.literal("unknown")]),
    verifiedAt: z.string().min(1).max(60),
  })
  .strict();
export type ConnectionVerificationRecord = z.infer<typeof ConnectionVerificationRecordSchema>;

export const ConnectionSnapshotSchema = z
  .object({
    connections: z.array(ConnectionEntrySchema).max(500),
    generatedAt: z.string().max(60),
    staleAfterMs: z.number().int().positive(),
    scopedPrincipal: z.string().min(1).max(120).optional(),
  })
  .strict();
export type ConnectionSnapshot = z.infer<typeof ConnectionSnapshotSchema>;

export const ConnectionCheckResultSchema = z
  .object({
    ok: z.boolean(),
    state: ConnectionStateSchema,
    site: z.string().min(1).max(253),
    origin: z.string().min(1).max(300),
    profile: z.string().min(1).max(120),
    account: z.string().max(200).optional(),
    verifiedAt: z.string().max(60).optional(),
    reason: z.string().max(300),
    hasGrant: z.boolean(),
    connection: ConnectionEntrySchema.optional(),
  })
  .strict();
export type ConnectionCheckResult = z.infer<typeof ConnectionCheckResultSchema>;

/** Canonical `scheme://host[:port]` origin with no path, query, hash, or userinfo. */
export function sanitizeConnectionOrigin(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed || /\s/.test(trimmed)) return undefined;
  let parsed: URL;
  try {
    parsed = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)
      ? new URL(trimmed)
      : new URL(`https://${trimmed}`);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return undefined;
  // Never preserve credentials, paths, query strings, or fragments.
  parsed.username = "";
  parsed.password = "";
  const host = parsed.hostname.toLowerCase().replace(/\.$/, "");
  if (!host || host.includes("*") || host.includes("_")) return undefined;
  const port = parsed.port ? `:${parsed.port}` : "";
  return `${parsed.protocol}//${host}${port}`;
}

/** Normalized lower-case hostname from a host or URL; rejects wildcards and invalid schemes. */
export function normalizeConnectionSite(raw: string): string | undefined {
  const origin = sanitizeConnectionOrigin(raw);
  if (!origin) return undefined;
  return new URL(origin).hostname.toLowerCase();
}

/** Deterministic id binding exact origin and profile together. */
export function connectionId(origin: string, profile: string): string {
  return `${origin}|${profile.trim() || "default"}`;
}

export interface DeriveConnectionStateInput {
  signedIn: boolean | "unknown" | undefined;
  account?: string | undefined;
  expectedAccount?: string | undefined;
  verifiedAt?: string | undefined;
  now?: number | undefined;
  staleAfterMs?: number | undefined;
}

export interface DerivedConnectionState {
  state: ConnectionState;
  staleReason?: string;
}

function checkTimestampFreshness(
  verifiedAt: string | undefined,
  now: number,
  staleAfterMs: number,
): DerivedConnectionState {
  if (!verifiedAt) return { state: "unknown", staleReason: "missing verification timestamp" };
  const verifiedMs = Date.parse(verifiedAt);
  if (!Number.isFinite(verifiedMs)) {
    return { state: "unknown", staleReason: "invalid verification timestamp" };
  }
  if (verifiedMs > now + 60_000) {
    return { state: "unknown", staleReason: "verification timestamp is in the future" };
  }
  if (now - verifiedMs > staleAfterMs) {
    return { state: "stale", staleReason: "verification older than freshness window" };
  }
  return { state: "confirmed" };
}

/**
 * Classifies one observed site/profile state into confirmed | stale | unknown | signed_out.
 * Fails closed to `unknown` on missing verification, invalid timestamps, or account mismatch.
 */
export function deriveConnectionState(input: DeriveConnectionStateInput): DerivedConnectionState {
  if (input.signedIn === false) {
    return { state: "signed_out", staleReason: "signed out on last check" };
  }
  if (input.signedIn !== true) {
    return { state: "unknown", staleReason: "no verified signed-in state" };
  }
  const account = input.account?.trim();
  if (!account) return { state: "unknown", staleReason: "signed-in account not confirmed" };
  const expected = input.expectedAccount?.trim();
  if (expected && account.toLowerCase() !== expected.toLowerCase()) {
    return { state: "unknown", staleReason: "active account does not match expected account" };
  }
  return checkTimestampFreshness(
    input.verifiedAt,
    input.now ?? Date.now(),
    input.staleAfterMs ?? CONNECTION_STALE_MS,
  );
}

/**
 * Recursively drops any secret-named keys and scrubs secret-like values from strings.
 * Unlike `scrubSecrets` (which replaces with `<redacted>`), connection outputs drop
 * forbidden keys outright so password/cookie/token fields never appear at all.
 */
export function stripConnectionSecrets<T>(value: T, depth = 0): T {
  if (typeof value === "string") return scrubSecretText(value) as T;
  if (!value || typeof value !== "object" || depth > 20) return value;
  if (Array.isArray(value)) {
    return value.map((item) => stripConnectionSecrets(item, depth + 1)) as T;
  }
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (isSecretKeyName(key)) continue;
    out[key] = stripConnectionSecrets(item, depth + 1);
  }
  return out as T;
}

const RAW_COOKIE_HEADER = /\b(?:set-)?cookie\s*:\s*[^;\n]{4,}/i;
const RAW_PASSWORD_FIELD = /<input[^>]+type\s*=\s*["']?password["']?/i;
const RAW_BEARER_HEADER = /\b(?:bearer|basic)\s+[\w~+/.=-]{10,}/i;
const RAW_JWT = /\beyJ[\w-]{6,}\.[\w-]{6,}\.[\w-]{6,}/;

/** Throws if a connection payload, export, or view carries secret keys or raw credentials. */
export function assertNoConnectionSecrets(value: unknown, label = "connections"): void {
  const keyPath = findSecretKeyPath(value, label);
  if (keyPath) {
    throw new Error(`CONNECTION_SECRET_LEAK: ${keyPath} must not contain secret-named fields.`);
  }
  const serialized = typeof value === "string" ? value : JSON.stringify(value ?? null);
  if (RAW_PASSWORD_FIELD.test(serialized)) {
    throw new Error(`CONNECTION_SECRET_LEAK: ${label} must not contain password fields.`);
  }
  if (RAW_COOKIE_HEADER.test(serialized)) {
    throw new Error(`CONNECTION_SECRET_LEAK: ${label} must not contain raw cookie values.`);
  }
  if (RAW_BEARER_HEADER.test(serialized) || RAW_JWT.test(serialized)) {
    throw new Error(`CONNECTION_SECRET_LEAK: ${label} must not contain bearer tokens or JWTs.`);
  }
}
