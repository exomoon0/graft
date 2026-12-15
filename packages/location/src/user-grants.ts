import { randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { graftDataDirectory } from "./directory.js";
import {
  storedParamBounds,
  validParamBounds,
  validateMappedReadParams,
  type ParamBounds,
} from "./mapped-params.js";

// User-scoped, least-privilege grants for specific local read operations: which named local
// caller may read history, bookmarks, downloads, open tabs, top sites or the saved-sites
// registry. Grants persist in `<data dir>/user-grants.json` (mode 600, written atomically), so
// a revocation made by the CLI is seen on the next check by any process sharing the data dir —
// including after a daemon restart — and needs no restart itself. This is separate from the
// daemon's short-lived connection grants (grant-authority.ts) and from Chrome's own optional
// permissions: a grant here authorises Graft's local caller to ask; Chrome may still refuse.
//
// Least privilege by default: with no grant for that exact (user, operation) pair the check
// fails closed with a PERMISSION_NEEDED hint naming the grant command. One operation's grant
// never enables another (history.search does not enable history.top), one user's grant never
// enables another user, and an expired grant is refused rather than silently extended.

/** The local read operations a grant can enable. Writes are never grantable here. */
export const LOCAL_READ_OPERATIONS = [
  "tabs.list",
  "history.search",
  "history.top",
  "bookmarks.search",
  "downloads.list",
  "topSites.list",
  "savedSites.list",
] as const;

export type LocalReadOperation = (typeof LOCAL_READ_OPERATIONS)[number];

export interface UserGrant {
  id: string;
  /** The named local caller the grant is for (see resolveGrantUser). */
  user: string;
  operation: LocalReadOperation;
  createdAt: string;
  /** ISO time after which the grant stops working; absent means it does not expire. */
  expiresAt?: string;
  /** Optional cap on how many results one call may return under this grant. */
  maxResults?: number;
}

export type UserGrantCheck =
  | { ok: true; grant: UserGrant }
  | {
      ok: false;
      code: "PERMISSION_NEEDED" | "GRANT_EXPIRED";
      user: string;
      operation: LocalReadOperation;
      hint: string;
    };

export interface GrantInput {
  user: string;
  operation: string;
  /** Seconds until expiry. Absent (or 0) means no expiry. */
  ttlSeconds?: number;
  /** Cap results per call, 1..5000. Absent means uncapped (the caller's own limit applies). */
  maxResults?: number;
  /** Clock override for tests/deterministic expiry; defaults to Date.now. */
  now?: (() => number) | undefined;
}

export interface GrantCheckInput {
  user: string;
  operation: LocalReadOperation;
  /** Clock override for tests/deterministic expiry; defaults to Date.now. */
  now?: (() => number) | undefined;
}

// --- Restricted mapped-read operation grants ---------------------------------------------
// A second grant kind in the same store (same file, mode 600, atomic writes, re-read on every
// check): one trusted principal may call ONE exact mapped read operation on ONE exact host,
// with parameters bounded by the grant. It never enables a general browser surface: callers
// of the restricted MCP surface (apps/cli/src/mcp-mapped.ts) see only these operations.

export interface MappedReadGrant {
  id: string;
  kind: "mapped-read";
  /** The trusted principal the grant is for (see resolveTrustedPrincipal). */
  user: string;
  /** Exact host the grant names, normalised (lower-case hostname, no scheme/path/port). */
  site: string;
  /** Exact mapped operation name on that host. */
  operation: string;
  /** Only "read" is grantable: writes and irreversible effects are refused at grant time. */
  effect: "read";
  createdAt: string;
  expiresAt?: string;
  maxResults?: number;
  paramBounds: ParamBounds;
}

export type AnyUserGrant = UserGrant | MappedReadGrant;

export function isMappedReadGrant(grant: AnyUserGrant): grant is MappedReadGrant {
  return (grant as MappedReadGrant).kind === "mapped-read";
}

export type MappedReadDenyCode =
  | "PERMISSION_NEEDED"
  | "GRANT_EXPIRED"
  | "HOST_NOT_ALLOWED"
  | "OPERATION_NOT_ALLOWED"
  | "EFFECT_NOT_READ"
  | "UNKNOWN_PARAM"
  | "PARAM_OUT_OF_BOUNDS"
  | "PARAM_TYPE_MISMATCH";

export type MappedReadGrantCheck =
  | { ok: true; grant: MappedReadGrant; params: Record<string, unknown> }
  | {
      ok: false;
      code: MappedReadDenyCode;
      trustedPrincipal: string;
      site: string;
      operation: string;
      hint: string;
      reason: string;
    };

export interface MappedGrantInput {
  user: string;
  site: string;
  operation: string;
  /** Must be exactly "read"; anything else (write/irreversible) is refused at grant time. */
  effect: string;
  ttlSeconds?: number;
  maxResults?: number;
  paramBounds?: ParamBounds;
  now?: (() => number) | undefined;
}

export interface MappedGrantCheckInput {
  /** Principal resolved server-side from operator config — never from caller arguments. */
  trustedPrincipal: string;
  site: string;
  operation: string;
  params?: Record<string, unknown> | undefined;
  /** The operation's current classified effect, when the caller (server side) knows it. */
  effect?: string | undefined;
  now?: (() => number) | undefined;
}

const MAX_RESULTS = 5000;
const MAX_TTL_SECONDS = 365 * 24 * 60 * 60;

export function userGrantsPath(dataDir: string = graftDataDirectory()): string {
  return join(dataDir, "user-grants.json");
}

export function isLocalReadOperation(value: unknown): value is LocalReadOperation {
  return typeof value === "string" && (LOCAL_READ_OPERATIONS as readonly string[]).includes(value);
}

/**
 * The caller a grant is checked for: the operator-configured `GRAFT_GRANT_USER` (falling back
 * to `GRAFT_USER`), else "local". This is read server-side from the environment, never from a
 * tool call's arguments, so a caller cannot borrow another user's grant by naming them.
 */
export function resolveGrantUser(env: NodeJS.ProcessEnv = process.env): string {
  const configured = (env.GRAFT_GRANT_USER ?? env.GRAFT_USER ?? "").trim();
  return configured || "local";
}

/** `<data dir>/grant-principal.json`: the operator-written trusted-principal mapping file. */
export function grantPrincipalPath(dataDir: string = graftDataDirectory()): string {
  return join(dataDir, "grant-principal.json");
}

function trustedEnvPrincipal(env: NodeJS.ProcessEnv): string | undefined {
  const explicit = (env.GRAFT_GRANT_PRINCIPAL ?? "").trim();
  return explicit || undefined;
}

/**
 * The trusted principal for grant checks, from operator configuration only, in order:
 * `GRAFT_GRANT_PRINCIPAL`, then `grant-principal.json` beside the grant store
 * (`{ "principal": "agent1" }`, or `user`), then the legacy `GRAFT_GRANT_USER`/`GRAFT_USER`,
 * else "local". This is read server-side (environment / a file the operator owns); a caller-
 * supplied username in tool arguments is never consulted, so naming another user in a call
 * cannot borrow their grant. A principal file that names an invalid principal fails closed.
 */
export async function resolveTrustedPrincipal(
  dataDir: string = graftDataDirectory(),
  env: NodeJS.ProcessEnv = process.env,
): Promise<string> {
  const explicit = trustedEnvPrincipal(env);
  if (explicit) return explicit;
  const text = await readFile(grantPrincipalPath(dataDir), "utf8").catch(() => "");
  if (text.trim()) {
    let named: unknown;
    try {
      const parsed = JSON.parse(text) as Record<string, unknown> | string;
      named = typeof parsed === "string" ? parsed : (parsed.principal ?? parsed.user);
    } catch {
      throw new Error("grant-principal.json is not valid JSON; refusing to guess the principal.");
    }
    const candidate = typeof named === "string" ? named.trim() : "";
    if (!candidate || [...candidate].some((ch) => ch <= " " || ch === "\u007f"))
      throw new Error("grant-principal.json needs one principal name without spaces.");
    return candidate;
  }
  return resolveGrantUser(env);
}

/** The command that grants one operation to one user, used in every refusal hint. */
export function grantHint(operation: LocalReadOperation, user: string): string {
  return `graft permissions grant ${operation} --user ${user}`;
}

function nonEmpty(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function validMaxResults(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > MAX_RESULTS)
    throw new Error(`--max-results takes an integer from 1 to ${MAX_RESULTS}.`);
  return value;
}

function validUser(value: unknown): string {
  const user = nonEmpty(value);
  const hasControl = user !== undefined && [...user].some((ch) => ch <= " " || ch === "\u007f");
  if (!user || hasControl)
    throw new Error("--user needs one caller name without spaces (for example --user local).");
  return user;
}

function storedMaxResults(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= MAX_RESULTS
    ? value
    : undefined;
}

function storedExpiry(value: unknown): string | undefined {
  const expiresAt = nonEmpty(value);
  return expiresAt && Number.isFinite(Date.parse(expiresAt)) ? expiresAt : undefined;
}

function bareHost(trimmed: string): string {
  const stripped = trimmed.replace(/^https?:\/\//, "").split(/[/?#]/)[0] ?? trimmed;
  return stripped.replace(/:\d+$/, "").replace(/^\[|\]$/g, "");
}

function urlHost(trimmed: string): string | undefined {
  try {
    return new URL(trimmed).hostname || undefined;
  } catch {
    return undefined;
  }
}

function validHostShape(host: string): boolean {
  if (host === "localhost") return true;
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) return true;
  const labels = host.split(".");
  return (
    labels.length >= 2 && labels.every((label) => /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label))
  );
}

/** The host part of a site argument: lower-case hostname, no scheme, path, port or trailing dot. */
export function normalizeSiteHost(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim().toLowerCase();
  if (!trimmed || /\s/.test(trimmed)) return undefined;
  const host = (urlHost(trimmed) ?? bareHost(trimmed)).replace(/\.$/, "");
  if (!host || host.includes("*") || host.includes("_")) return undefined;
  return validHostShape(host) ? host : undefined;
}

function validSite(value: unknown): string {
  const host = normalizeSiteHost(value);
  if (!host) throw new Error("--site needs one exact host (for example --site shop.example.com).");
  return host;
}

function validMappedOperation(value: unknown): string {
  const operation = nonEmpty(value);
  if (!operation || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(operation))
    throw new Error("--op needs one mapped operation name (letters, digits, _ . -).");
  return operation;
}

function storedMappedOperation(value: unknown): string | undefined {
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(value)
    ? value
    : undefined;
}

function isMappedRecord(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return record.kind === "mapped-read" && record.effect === "read";
}

/** One stored mapped-read grant, or null (a stored write effect fails closed as unreadable). */
export function parseMappedReadGrant(value: unknown): MappedReadGrant | null {
  if (!isMappedRecord(value)) return null;
  const record = value as Record<string, unknown>;
  const id = nonEmpty(record.id);
  const user = nonEmpty(record.user);
  const createdAt = nonEmpty(record.createdAt);
  const site = normalizeSiteHost(record.site);
  const operation = storedMappedOperation(record.operation);
  const bounds = storedParamBounds(record.paramBounds);
  if (!id || !user || !createdAt || !site || !operation || !bounds) return null;
  const grant: MappedReadGrant = {
    id,
    kind: "mapped-read",
    user,
    site,
    operation,
    effect: "read",
    createdAt,
    paramBounds: bounds,
  };
  const expiresAt = storedExpiry(record.expiresAt);
  if (expiresAt) grant.expiresAt = expiresAt;
  const maxResults = storedMaxResults(record.maxResults);
  if (maxResults !== undefined) grant.maxResults = maxResults;
  return grant;
}

/** The command that grants one mapped read operation, used in every refusal hint. */
export function mappedGrantHint(site: string, operation: string, user: string): string {
  return `graft permissions grant mapped --site ${site} --op ${operation} --user ${user}`;
}

/** One stored grant, or null when the value is not a grant this build understands. */
export function parseUserGrant(value: unknown): UserGrant | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (record.kind === "mapped-read") return null;
  const id = nonEmpty(record.id);
  const user = nonEmpty(record.user);
  const createdAt = nonEmpty(record.createdAt);
  if (!id || !user || !isLocalReadOperation(record.operation) || !createdAt) return null;
  const grant: UserGrant = { id, user, operation: record.operation, createdAt };
  const expiresAt = storedExpiry(record.expiresAt);
  if (expiresAt) grant.expiresAt = expiresAt;
  const maxResults = storedMaxResults(record.maxResults);
  if (maxResults !== undefined) grant.maxResults = maxResults;
  return grant;
}

function parseStoredGrant(value: unknown): AnyUserGrant | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return (value as Record<string, unknown>).kind === "mapped-read"
    ? parseMappedReadGrant(value)
    : parseUserGrant(value);
}

/** Every stored grant of either kind ([] when none, or malformed: fail closed). */
export async function loadAllUserGrants(
  dataDir: string = graftDataDirectory(),
): Promise<AnyUserGrant[]> {
  const text = await readFile(userGrantsPath(dataDir), "utf8").catch(() => "");
  if (!text.trim()) return [];
  try {
    const parsed = JSON.parse(text) as { grants?: unknown } | unknown[];
    const list = Array.isArray(parsed) ? parsed : parsed?.grants;
    if (!Array.isArray(list)) return [];
    return list.map(parseStoredGrant).filter((grant): grant is AnyUserGrant => grant !== null);
  } catch {
    return [];
  }
}

/** Every stored local-read grant ([] when none, or the file is unreadable/malformed: fail closed). */
export async function loadUserGrants(dataDir: string = graftDataDirectory()): Promise<UserGrant[]> {
  return (await loadAllUserGrants(dataDir)).filter(
    (grant): grant is UserGrant => !isMappedReadGrant(grant),
  );
}

/** Every stored mapped-read grant. */
export async function loadMappedReadGrants(
  dataDir: string = graftDataDirectory(),
): Promise<MappedReadGrant[]> {
  return (await loadAllUserGrants(dataDir)).filter(isMappedReadGrant);
}

export async function saveUserGrants(
  grants: readonly AnyUserGrant[],
  dataDir: string = graftDataDirectory(),
): Promise<void> {
  const path = userGrantsPath(dataDir);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temp = `${path}.${process.pid}.tmp`;
  // 600 from the first write: the file names who may read the user's history and bookmarks.
  await writeFile(temp, `${JSON.stringify({ version: 1, grants }, null, 2)}\n`, { mode: 0o600 });
  await rename(temp, path);
  if (process.platform !== "win32") await chmod(path, 0o600).catch(() => undefined);
}

/**
 * Grant one operation to one user. Re-granting the same (user, operation) replaces the old
 * grant (new id, limits and expiry), so there is never more than one live grant per pair.
 */
export async function grantLocalRead(
  input: GrantInput,
  dataDir: string = graftDataDirectory(),
): Promise<UserGrant> {
  if (!isLocalReadOperation(input.operation))
    throw new Error(
      `--operation takes one of ${LOCAL_READ_OPERATIONS.join(", ")} (got "${input.operation}").`,
    );
  const user = validUser(input.user);
  const maxResults = validMaxResults(input.maxResults);
  const ttl = input.ttlSeconds ?? 0;
  if (!Number.isInteger(ttl) || ttl < 0 || ttl > MAX_TTL_SECONDS)
    throw new Error(`--ttl-seconds takes whole seconds from 0 to ${MAX_TTL_SECONDS}.`);
  const now = (input.now ?? Date.now)();
  const grant: UserGrant = {
    id: randomUUID(),
    user,
    operation: input.operation,
    createdAt: new Date(now).toISOString(),
    ...(ttl > 0 ? { expiresAt: new Date(now + ttl * 1000).toISOString() } : {}),
    ...(maxResults !== undefined ? { maxResults } : {}),
  };
  const kept = (await loadAllUserGrants(dataDir)).filter(
    (existing) =>
      !(
        !isMappedReadGrant(existing) &&
        existing.user === user &&
        existing.operation === grant.operation
      ),
  );
  await saveUserGrants([...kept, grant], dataDir);
  return grant;
}

/** Remove the grant for one (user, operation), or by grant id with `{ id }`. True when removed. */
export async function revokeLocalReadGrant(
  target: { user: string; operation: LocalReadOperation } | { id: string },
  dataDir: string = graftDataDirectory(),
): Promise<boolean> {
  const grants = await loadAllUserGrants(dataDir);
  const kept = grants.filter((grant) => {
    if (isMappedReadGrant(grant)) return true;
    return "id" in target
      ? grant.id !== target.id
      : !(grant.user === target.user && grant.operation === target.operation);
  });
  if (kept.length === grants.length) return false;
  await saveUserGrants(kept, dataDir);
  return true;
}

function isExpired(grant: { expiresAt?: string }, now: number): boolean {
  return grant.expiresAt !== undefined && Date.parse(grant.expiresAt) <= now;
}

/**
 * Check one (user, operation) against the store as it is on disk right now. Reading the file
 * on every check is what makes a CLI revocation take effect immediately in a long-lived
 * process and survive restarts: there is no cache to go stale.
 */
export async function checkLocalReadGrant(
  input: GrantCheckInput,
  dataDir: string = graftDataDirectory(),
): Promise<UserGrantCheck> {
  const grants = await loadUserGrants(dataDir);
  const grant = grants.find(
    (candidate) => candidate.user === input.user && candidate.operation === input.operation,
  );
  const refusal = (code: "PERMISSION_NEEDED" | "GRANT_EXPIRED"): UserGrantCheck => ({
    ok: false,
    code,
    user: input.user,
    operation: input.operation,
    hint: grantHint(input.operation, input.user),
  });
  if (!grant) return refusal("PERMISSION_NEEDED");
  if (isExpired(grant, (input.now ?? Date.now)())) return refusal("GRANT_EXPIRED");
  return { ok: true, grant };
}

/**
 * Grant one mapped read operation on one exact host to one trusted principal. Only a
 * `read` effect is grantable — writes and irreversible operations are refused here (the
 * CLI additionally verifies the operation's real classified effect before calling this).
 * Re-granting the same (user, site, operation) replaces the old grant.
 */
export async function grantMappedRead(
  input: MappedGrantInput,
  dataDir: string = graftDataDirectory(),
): Promise<MappedReadGrant> {
  if (input.effect !== "read")
    throw new Error(
      `--effect takes only "read" for a mapped-read grant (got "${input.effect}"): writes and irreversible operations cannot be granted.`,
    );
  const user = validUser(input.user);
  const site = validSite(input.site);
  const operation = validMappedOperation(input.operation);
  const paramBounds = validParamBounds(input.paramBounds);
  const maxResults = validMaxResults(input.maxResults);
  const ttl = input.ttlSeconds ?? 0;
  if (!Number.isInteger(ttl) || ttl < 0 || ttl > MAX_TTL_SECONDS)
    throw new Error(`--ttl-seconds takes whole seconds from 0 to ${MAX_TTL_SECONDS}.`);
  const now = (input.now ?? Date.now)();
  const grant: MappedReadGrant = {
    id: randomUUID(),
    kind: "mapped-read",
    user,
    site,
    operation,
    effect: "read",
    createdAt: new Date(now).toISOString(),
    ...(ttl > 0 ? { expiresAt: new Date(now + ttl * 1000).toISOString() } : {}),
    ...(maxResults !== undefined ? { maxResults } : {}),
    paramBounds,
  };
  const kept = (await loadAllUserGrants(dataDir)).filter(
    (existing) =>
      !(
        isMappedReadGrant(existing) &&
        existing.user === user &&
        existing.site === site &&
        existing.operation === operation
      ),
  );
  await saveUserGrants([...kept, grant], dataDir);
  return grant;
}

/** Remove one mapped-read grant by (user, site, operation), or by grant id. True when removed. */
export async function revokeMappedReadGrant(
  target: { user: string; site: string; operation: string } | { id: string },
  dataDir: string = graftDataDirectory(),
): Promise<boolean> {
  const grants = await loadAllUserGrants(dataDir);
  const site = "site" in target ? normalizeSiteHost(target.site) : undefined;
  const kept = grants.filter((grant) => {
    if (!isMappedReadGrant(grant)) return true;
    if ("id" in target) return grant.id !== target.id;
    return !(
      grant.user === target.user &&
      grant.site === site &&
      grant.operation === target.operation
    );
  });
  if (kept.length === grants.length) return false;
  await saveUserGrants(kept, dataDir);
  return true;
}

/** Live (unexpired at `now`) mapped-read grants for one trusted principal. */
export async function liveMappedReadGrants(
  trustedPrincipal: string,
  dataDir: string = graftDataDirectory(),
  now: (() => number) | undefined = undefined,
): Promise<MappedReadGrant[]> {
  const at = (now ?? Date.now)();
  return (await loadMappedReadGrants(dataDir)).filter(
    (grant) => grant.user === trustedPrincipal && !isExpired(grant, at),
  );
}

type GrantLookup = { grant: MappedReadGrant } | { code: MappedReadDenyCode; reason: string };

function lookupMappedGrant(
  grants: readonly MappedReadGrant[],
  principal: string,
  site: string,
  displaySite: string,
  operation: string,
): GrantLookup {
  const forPrincipal = grants.filter((grant) => grant.user === principal);
  const grant = forPrincipal.find(
    (candidate) => candidate.site === site && candidate.operation === operation,
  );
  if (grant) return { grant };
  if (forPrincipal.some((candidate) => candidate.site === site))
    return {
      code: "OPERATION_NOT_ALLOWED",
      reason: `${operation} on ${site} is not granted to "${principal}".`,
    };
  if (forPrincipal.some((candidate) => candidate.operation === operation))
    return {
      code: "HOST_NOT_ALLOWED",
      reason: `${displaySite} is not a granted host for ${operation} to "${principal}".`,
    };
  return {
    code: "PERMISSION_NEEDED",
    reason: `${operation} on ${displaySite} is not granted to "${principal}".`,
  };
}

/**
 * Check one mapped read call against the store as it is on disk right now: the trusted
 * principal (resolved server-side, never from caller arguments) must hold a live grant for
 * exactly this host and operation, the operation's current effect must still be a read when
 * the server supplies it, and every parameter must be within the grant's bounds. Revocation
 * and expiry therefore take effect on the very next check, in every process.
 */
export async function checkMappedReadGrant(
  input: MappedGrantCheckInput,
  dataDir: string = graftDataDirectory(),
): Promise<MappedReadGrantCheck> {
  const site = normalizeSiteHost(input.site) ?? "";
  const displaySite = site || input.site;
  const operation = input.operation;
  const hint = mappedGrantHint(displaySite, operation, input.trustedPrincipal);
  const refusal = (code: MappedReadDenyCode, reason: string): MappedReadGrantCheck => ({
    ok: false,
    code,
    trustedPrincipal: input.trustedPrincipal,
    site,
    operation,
    hint,
    reason,
  });
  if (input.effect !== undefined && input.effect !== "read")
    return refusal(
      "EFFECT_NOT_READ",
      `${operation} on ${displaySite} is a ${input.effect}, not a read; mapped-read grants cover reads only.`,
    );
  const grants = await loadMappedReadGrants(dataDir);
  const found = lookupMappedGrant(grants, input.trustedPrincipal, site, displaySite, operation);
  if (!("grant" in found)) return refusal(found.code, found.reason);
  const { grant } = found;
  if (isExpired(grant, (input.now ?? Date.now)()))
    return refusal("GRANT_EXPIRED", `the grant for ${operation} on ${site} expired.`);
  const validated = validateMappedReadParams(grant.paramBounds, input.params ?? {});
  if (!validated.ok) return refusal(validated.code, validated.reason);
  return { ok: true, grant, params: validated.params };
}

/** Throws a PERMISSION_NEEDED error when a mapped read call is not granted/bounded. */
export async function assertMappedReadGrant(
  input: MappedGrantCheckInput,
  dataDir: string = graftDataDirectory(),
): Promise<{ grant: MappedReadGrant; params: Record<string, unknown> }> {
  const check = await checkMappedReadGrant(input, dataDir);
  if (!check.ok)
    throw new Error(
      `PERMISSION_NEEDED: ${check.operation} on ${check.site} for principal "${check.trustedPrincipal}" is not granted (${check.code}: ${check.reason}). Grant it with: ${check.hint}`,
    );
  return { grant: check.grant, params: check.params };
}

/** Throws a PERMISSION_NEEDED error (the shape recall hints already parse) when not granted. */
export async function assertLocalReadGrant(
  input: GrantCheckInput,
  dataDir: string = graftDataDirectory(),
): Promise<UserGrant> {
  const check = await checkLocalReadGrant(input, dataDir);
  if (!check.ok)
    throw new Error(
      `PERMISSION_NEEDED: ${check.operation} for user "${check.user}" is not granted` +
        `${check.code === "GRANT_EXPIRED" ? " (the grant expired)" : ""}. ` +
        `Grant it with: ${check.hint}`,
    );
  return check.grant;
}
