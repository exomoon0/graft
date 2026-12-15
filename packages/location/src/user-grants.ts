import { randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { graftDataDirectory } from "./directory.js";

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

/** One stored grant, or null when the value is not a grant this build understands. */
export function parseUserGrant(value: unknown): UserGrant | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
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

/** Every stored grant ([] when none, or the file is unreadable/malformed: fail closed). */
export async function loadUserGrants(dataDir: string = graftDataDirectory()): Promise<UserGrant[]> {
  const text = await readFile(userGrantsPath(dataDir), "utf8").catch(() => "");
  if (!text.trim()) return [];
  try {
    const parsed = JSON.parse(text) as { grants?: unknown } | unknown[];
    const list = Array.isArray(parsed) ? parsed : parsed?.grants;
    if (!Array.isArray(list)) return [];
    return list.map(parseUserGrant).filter((grant): grant is UserGrant => grant !== null);
  } catch {
    return [];
  }
}

export async function saveUserGrants(
  grants: readonly UserGrant[],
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
  const kept = (await loadUserGrants(dataDir)).filter(
    (existing) => !(existing.user === user && existing.operation === grant.operation),
  );
  await saveUserGrants([...kept, grant], dataDir);
  return grant;
}

/** Remove the grant for one (user, operation), or by grant id with `{ id }`. True when removed. */
export async function revokeLocalReadGrant(
  target: { user: string; operation: LocalReadOperation } | { id: string },
  dataDir: string = graftDataDirectory(),
): Promise<boolean> {
  const grants = await loadUserGrants(dataDir);
  const kept =
    "id" in target
      ? grants.filter((grant) => grant.id !== target.id)
      : grants.filter(
          (grant) => !(grant.user === target.user && grant.operation === target.operation),
        );
  if (kept.length === grants.length) return false;
  await saveUserGrants(kept, dataDir);
  return true;
}

function isExpired(grant: UserGrant, now: number): boolean {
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
