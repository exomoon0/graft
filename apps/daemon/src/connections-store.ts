// Connections store: derives the truthful, secret-free connections view from live mapped-read
// grants, sanitized verification records (connections-verifications.json, mode 0600), available
// operations, patches, and watchers. Enforces cross-profile, cross-origin, and cross-principal
// isolation and never stores or returns passwords, cookies, bearer tokens, or login secrets.
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  CONNECTION_STALE_MS,
  ConnectionSnapshotSchema,
  ConnectionVerificationRecordSchema,
  assertNoConnectionSecrets,
  connectionId,
  deriveConnectionState,
  normalizeConnectionSite,
  sanitizeConnectionOrigin,
  stripConnectionSecrets,
  type ConnectionCheckResult,
  type ConnectionEffect,
  type ConnectionEntry,
  type ConnectionOperation,
  type ConnectionPatchRef,
  type ConnectionSnapshot,
  type ConnectionVerificationRecord,
  type ConnectionWatcherRef,
} from "@graft/protocol";
import { loadMappedReadGrants, revokeMappedReadGrant, type MappedReadGrant } from "@graft/location";
import { daemonPatchSlugs } from "./core-targets.js";

export const CONNECTIONS_VERIFICATIONS_FILE = "connections-verifications.json";

export function verificationsPath(dataDirectory: string): string {
  return join(dataDirectory, CONNECTIONS_VERIFICATIONS_FILE);
}

export interface ConnectionsQuery {
  /** Exact site host or origin filter. */
  site?: string | undefined;
  /** Exact profile name filter. */
  profile?: string | undefined;
  /** When set, restricts results to entries where this exact principal holds a live grant,
   *  and hides all other principals' names from the returned entries. */
  scopedPrincipal?: string | undefined;
  /** Expected account filter for check probes. */
  expectedAccount?: string | undefined;
  /** Freshness window override (ms). Defaults to CONNECTION_STALE_MS. */
  staleAfterMs?: number | undefined;
  now?: number | undefined;
}

export interface ConnectionsDeps {
  dataDirectory: string;
  /** Optional override for reading site ops (defaults to empty when site-mapper unavailable). */
  readOps?: (site: string) => Promise<Array<{ id: string; effect?: ConnectionEffect }>>;
  /** Optional override for listing patch slugs (defaults to daemonPatchSlugs). */
  readPatches?: () => Promise<ConnectionPatchRef[]>;
  /** Optional override for listing watchers scoped to a principal. */
  readWatchers?: (site: string, scopedPrincipal?: string) => Promise<ConnectionWatcherRef[]>;
  /** Optional read-only probe callback to verify live site/profile account state. */
  probe?: (input: {
    site: string;
    origin: string;
    profile: string;
    account?: string | undefined;
  }) => Promise<
    | {
        signedIn: boolean | "unknown";
        account?: string | undefined;
        verifiedAt?: string | undefined;
      }
    | undefined
  >;
  defaultProfile?: string | undefined;
  now?: () => number;
}

function isGrantLive(grant: MappedReadGrant, nowMs: number): boolean {
  return grant.expiresAt === undefined || Date.parse(grant.expiresAt) > nowMs;
}

function extractRawRecords(parsed: unknown): unknown[] {
  if (Array.isArray(parsed)) return parsed;
  if (parsed && typeof parsed === "object") {
    const records = (parsed as { records?: unknown }).records;
    if (Array.isArray(records)) return records;
  }
  return [];
}

function nonEmptyStr(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function parseVerificationItem(item: unknown): ConnectionVerificationRecord | undefined {
  const cleaned = stripConnectionSecrets(item);
  if (!cleaned || typeof cleaned !== "object") return undefined;
  const raw = cleaned as Record<string, unknown>;
  const origin = sanitizeConnectionOrigin(nonEmptyStr(raw.origin) ?? nonEmptyStr(raw.site) ?? "");
  const profile = nonEmptyStr(raw.profile);
  if (!origin || !profile) return undefined;
  const account = nonEmptyStr(raw.account);
  const signedIn = typeof raw.signedIn === "boolean" ? raw.signedIn : "unknown";
  const checked = ConnectionVerificationRecordSchema.safeParse({
    site: new URL(origin).hostname.toLowerCase(),
    origin,
    profile,
    ...(account ? { account } : {}),
    signedIn,
    verifiedAt: nonEmptyStr(raw.verifiedAt) ?? "",
  });
  return checked.success ? checked.data : undefined;
}

/** Load sanitized verification records; malformed or secret-carrying entries fail closed. */
export async function loadConnectionVerifications(
  dataDirectory: string,
): Promise<ConnectionVerificationRecord[]> {
  const text = await readFile(verificationsPath(dataDirectory), "utf8").catch(() => "");
  if (!text.trim()) return [];
  try {
    return extractRawRecords(JSON.parse(text))
      .map(parseVerificationItem)
      .filter((item): item is ConnectionVerificationRecord => item !== undefined);
  } catch {
    return [];
  }
}

/** Persist one sanitized verification record atomically (mode 0600, zero secrets). */
export async function recordConnectionVerification(
  dataDirectory: string,
  input: {
    site: string;
    origin?: string | undefined;
    profile: string;
    account?: string | undefined;
    signedIn: boolean | "unknown";
    verifiedAt?: string | undefined;
  },
): Promise<ConnectionVerificationRecord> {
  const origin = sanitizeConnectionOrigin(input.origin ?? input.site);
  if (!origin) throw new Error("Invalid site or origin for connection verification.");
  const site = new URL(origin).hostname.toLowerCase();
  const profile = input.profile.trim();
  if (!profile) throw new Error("Profile is required for connection verification.");
  const scrubbedAccount =
    typeof input.account === "string" && input.account.trim()
      ? stripConnectionSecrets(input.account.trim())
      : undefined;
  const record = ConnectionVerificationRecordSchema.parse({
    site,
    origin,
    profile,
    ...(scrubbedAccount ? { account: scrubbedAccount } : {}),
    signedIn: input.signedIn,
    verifiedAt: input.verifiedAt ?? new Date().toISOString(),
  });
  assertNoConnectionSecrets(record, "connection.verification");

  const existing = await loadConnectionVerifications(dataDirectory);
  const kept = existing.filter(
    (item) => !(item.origin === record.origin && item.profile === record.profile),
  );
  const next = [...kept, record];
  const file = verificationsPath(dataDirectory);
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp, `${JSON.stringify({ version: 1, records: next }, null, 2)}\n`, {
    mode: 0o600,
  });
  await rename(tmp, file);
  if (process.platform !== "win32") await chmod(file, 0o600).catch(() => undefined);
  return record;
}

function defaultOriginForSite(site: string): string {
  return sanitizeConnectionOrigin(site) ?? `https://${site}`;
}

function matchSiteFilter(entry: { site: string; origin: string }, filterRaw?: string): boolean {
  if (!filterRaw) return true;
  const filterOrigin = sanitizeConnectionOrigin(filterRaw);
  if (!filterOrigin) return false;
  const hasScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(filterRaw.trim());
  if (hasScheme) return entry.origin === filterOrigin;
  const filterHost = new URL(filterOrigin).hostname.toLowerCase();
  return entry.site === filterHost;
}

async function patchRefsForSite(
  deps: ConnectionsDeps,
  site: string,
  allPatches?: ConnectionPatchRef[],
): Promise<ConnectionPatchRef[]> {
  const patches =
    allPatches ??
    (deps.readPatches
      ? await deps.readPatches().catch(() => [])
      : (await daemonPatchSlugs(deps.dataDirectory)).map((slug) => ({ slug })));
  const token = site.split(".")[0]?.toLowerCase() ?? "";
  return patches.filter((patch) => {
    const slug = patch.slug.toLowerCase();
    return (
      slug === site ||
      slug.includes(site) ||
      (token.length >= 3 && slug.includes(token)) ||
      (token.length > 0 &&
        (slug === token || slug.startsWith(`${token}-`) || slug.startsWith(`${token}_`)))
    );
  });
}

function buildOperations(
  siteGrants: MappedReadGrant[],
  extraOps: Array<{ id: string; effect?: ConnectionEffect }>,
  scopedPrincipal?: string,
): ConnectionOperation[] {
  const byOp = new Map<string, ConnectionOperation>();
  for (const op of extraOps) {
    byOp.set(op.id, {
      id: op.id,
      effect: op.effect ?? "unknown",
      grantedTo: [],
    });
  }
  for (const grant of siteGrants) {
    const existing = byOp.get(grant.operation) ?? {
      id: grant.operation,
      effect: grant.effect,
      grantedTo: [],
    };
    const showPrincipal = !scopedPrincipal || grant.user === scopedPrincipal;
    if (showPrincipal && !existing.grantedTo.includes(grant.user)) {
      existing.grantedTo.push(grant.user);
    }
    byOp.set(grant.operation, existing);
  }
  const ops = [...byOp.values()];
  return scopedPrincipal ? ops.filter((op) => op.grantedTo.includes(scopedPrincipal)) : ops;
}

function collectDaemonTargets(
  verifications: ConnectionVerificationRecord[],
  grantsForScope: MappedReadGrant[],
  defaultProfile: string,
  profileFilter?: string,
): Map<string, { site: string; origin: string; profile: string }> {
  const keys = new Map<string, { site: string; origin: string; profile: string }>();
  for (const record of verifications) {
    keys.set(connectionId(record.origin, record.profile), {
      site: record.site,
      origin: record.origin,
      profile: record.profile,
    });
  }
  for (const grant of grantsForScope) {
    const origin = defaultOriginForSite(grant.site);
    if (verifications.some((v) => v.site === grant.site)) continue;
    const profile = profileFilter ?? defaultProfile;
    const key = connectionId(origin, profile);
    if (!keys.has(key)) keys.set(key, { site: grant.site, origin, profile });
  }
  return keys;
}

async function buildDaemonEntry(input: {
  deps: ConnectionsDeps;
  id: string;
  target: { site: string; origin: string; profile: string };
  siteGrants: MappedReadGrant[];
  verification: ConnectionVerificationRecord | undefined;
  allPatches: ConnectionPatchRef[];
  expectedAccount?: string | undefined;
  scopedPrincipal?: string | undefined;
  nowMs: number;
  staleAfterMs: number;
}): Promise<ConnectionEntry> {
  const { deps, id, target, siteGrants, verification, allPatches, scopedPrincipal } = input;
  const derived = deriveConnectionState({
    signedIn: verification?.signedIn,
    account: verification?.account,
    expectedAccount: input.expectedAccount,
    verifiedAt: verification?.verifiedAt,
    now: input.nowMs,
    staleAfterMs: input.staleAfterMs,
  });
  const extraOps = deps.readOps ? await deps.readOps(target.site).catch(() => []) : [];
  const operations = buildOperations(siteGrants, extraOps, scopedPrincipal);
  const patches = await patchRefsForSite(deps, target.site, allPatches);
  const watchers = deps.readWatchers
    ? await deps.readWatchers(target.site, scopedPrincipal).catch(() => [])
    : [];
  const principals = [...new Set(siteGrants.map((grant) => grant.user))].sort();
  const safeAccount = verification?.account
    ? stripConnectionSecrets(verification.account)
    : undefined;
  const entry: ConnectionEntry = {
    id,
    site: target.site,
    origin: target.origin,
    profile: target.profile,
    ...(safeAccount ? { account: safeAccount } : {}),
    state: derived.state,
    ...(verification?.verifiedAt ? { verifiedAt: verification.verifiedAt } : {}),
    ...(derived.staleReason ? { staleReason: derived.staleReason } : {}),
    operations,
    patches,
    watchers,
    principals,
    grantIds: siteGrants.map((grant) => grant.id),
  };
  assertNoConnectionSecrets(entry, "connection.entry");
  return entry;
}

function targetMatchesDaemonQuery(
  target: { site: string; origin: string; profile: string },
  profileFilter: string | undefined,
  siteFilter: string | undefined,
): boolean {
  if (profileFilter && target.profile !== profileFilter) return false;
  return matchSiteFilter(target, siteFilter);
}

function readAllPatches(deps: ConnectionsDeps): Promise<ConnectionPatchRef[]> {
  if (deps.readPatches) return deps.readPatches().catch(() => []);
  return daemonPatchSlugs(deps.dataDirectory).then((slugs) => slugs.map((slug) => ({ slug })));
}

function hasLiveGrantFor(
  grants: MappedReadGrant[],
  site: string,
  nowMs: number,
  scopedPrincipal?: string,
): boolean {
  return grants.some(
    (g) =>
      g.site === site && isGrantLive(g, nowMs) && (!scopedPrincipal || g.user === scopedPrincipal),
  );
}

/** Build the secret-free Connections snapshot enforcing profile/origin/principal isolation. */
export async function buildConnectionsSnapshot(
  deps: ConnectionsDeps,
  query: ConnectionsQuery = {},
): Promise<ConnectionSnapshot> {
  const nowMs = query.now ?? (deps.now ?? Date.now)();
  const staleAfterMs = query.staleAfterMs ?? CONNECTION_STALE_MS;
  const scopedPrincipal = nonEmptyStr(query.scopedPrincipal);
  const profileFilter = nonEmptyStr(query.profile);
  const [allGrants, verifications, allPatches] = await Promise.all([
    loadMappedReadGrants(deps.dataDirectory),
    loadConnectionVerifications(deps.dataDirectory),
    readAllPatches(deps),
  ]);
  const liveGrants = allGrants.filter((grant) => isGrantLive(grant, nowMs));
  const grantsForScope = scopedPrincipal
    ? liveGrants.filter((grant) => grant.user === scopedPrincipal)
    : liveGrants;
  const keys = collectDaemonTargets(
    verifications,
    grantsForScope,
    nonEmptyStr(deps.defaultProfile) ?? "default",
    profileFilter,
  );
  const verificationByKey = new Map(
    verifications.map((r) => [connectionId(r.origin, r.profile), r]),
  );
  const connections: ConnectionEntry[] = [];
  for (const [id, target] of [...keys.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    if (!targetMatchesDaemonQuery(target, profileFilter, query.site)) continue;
    const siteGrants = grantsForScope.filter((grant) => grant.site === target.site);
    if (scopedPrincipal && !siteGrants.length) continue;
    connections.push(
      await buildDaemonEntry({
        deps,
        id,
        target,
        siteGrants,
        verification: verificationByKey.get(id),
        allPatches,
        expectedAccount: query.expectedAccount,
        scopedPrincipal,
        nowMs,
        staleAfterMs,
      }),
    );
  }
  const snapshot = ConnectionSnapshotSchema.parse({
    connections,
    generatedAt: new Date(nowMs).toISOString(),
    staleAfterMs,
    ...(scopedPrincipal ? { scopedPrincipal } : {}),
  });
  assertNoConnectionSecrets(snapshot, "connection.snapshot");
  return snapshot;
}

type ProbeObservation = {
  signedIn: boolean | "unknown";
  account?: string | undefined;
  verifiedAt?: string | undefined;
};

async function observeForCheck(
  deps: ConnectionsDeps,
  target: { site: string; origin: string; profile: string; account?: string | undefined },
): Promise<ProbeObservation | undefined> {
  if (deps.probe) {
    const live = await deps.probe(target).catch(() => undefined);
    if (live) return live;
  }
  const stored = (await loadConnectionVerifications(deps.dataDirectory)).find(
    (item) => item.origin === target.origin && item.profile === target.profile,
  );
  if (!stored) return undefined;
  return { signedIn: stored.signedIn, account: stored.account, verifiedAt: stored.verifiedAt };
}

function invalidCheck(site: string, profile: string): ConnectionCheckResult {
  return {
    ok: false,
    state: "unknown",
    site: site.trim() || "invalid",
    origin: "invalid",
    profile,
    reason: "Invalid site or origin.",
    hasGrant: false,
  };
}

function deniedCheck(
  site: string,
  origin: string,
  profile: string,
  principal: string,
): ConnectionCheckResult {
  return {
    ok: false,
    state: "unknown",
    site,
    origin,
    profile,
    reason: `PERMISSION_NEEDED: principal "${principal}" has no live grant for ${site}.`,
    hasGrant: false,
  };
}

function buildDaemonCheckResult(input: {
  site: string;
  origin: string;
  profile: string;
  hasGrant: boolean;
  scopedPrincipal: string | undefined;
  observed: ProbeObservation | undefined;
  derived: ReturnType<typeof deriveConnectionState>;
  connection: ConnectionEntry | undefined;
}): ConnectionCheckResult {
  const safeAccount = input.observed?.account
    ? stripConnectionSecrets(input.observed.account)
    : undefined;
  const reason =
    input.derived.state === "confirmed"
      ? `Confirmed active session for ${safeAccount} on ${input.origin} (${input.profile}).`
      : (input.derived.staleReason ?? `Connection state is ${input.derived.state}.`);
  const result: ConnectionCheckResult = {
    ok: input.derived.state === "confirmed" && (!input.scopedPrincipal || input.hasGrant),
    state: input.derived.state,
    site: input.site,
    origin: input.origin,
    profile: input.profile,
    ...(safeAccount ? { account: safeAccount } : {}),
    ...(input.observed?.verifiedAt ? { verifiedAt: input.observed.verifiedAt } : {}),
    reason,
    hasGrant: input.hasGrant,
    ...(input.connection ? { connection: input.connection } : {}),
  };
  assertNoConnectionSecrets(result, "connection.check");
  return result;
}

function checkOptions(
  deps: ConnectionsDeps,
  input: {
    profile?: string | undefined;
    scopedPrincipal?: string | undefined;
    staleAfterMs?: number | undefined;
    now?: number | undefined;
  },
) {
  return {
    profile: nonEmptyStr(input.profile) ?? nonEmptyStr(deps.defaultProfile) ?? "default",
    nowMs: input.now ?? (deps.now ?? Date.now)(),
    staleAfterMs: input.staleAfterMs ?? CONNECTION_STALE_MS,
    scopedPrincipal: nonEmptyStr(input.scopedPrincipal),
  };
}

/**
 * Read-only probe for one exact (site/origin, profile) scope.
 * Enforces explicit permission when `scopedPrincipal` is supplied.
 */
export async function checkConnection(
  deps: ConnectionsDeps,
  input: {
    site: string;
    profile?: string | undefined;
    account?: string | undefined;
    scopedPrincipal?: string | undefined;
    staleAfterMs?: number | undefined;
    now?: number | undefined;
  },
): Promise<ConnectionCheckResult> {
  const origin = sanitizeConnectionOrigin(input.site);
  const site = normalizeConnectionSite(input.site);
  const { profile, nowMs, staleAfterMs, scopedPrincipal } = checkOptions(deps, input);
  if (!origin || !site) return invalidCheck(input.site, profile);
  const allGrants = await loadMappedReadGrants(deps.dataDirectory);
  const hasGrant = hasLiveGrantFor(allGrants, site, nowMs, scopedPrincipal);
  if (scopedPrincipal && !hasGrant) return deniedCheck(site, origin, profile, scopedPrincipal);
  const observed = await observeForCheck(deps, { site, origin, profile, account: input.account });
  const derived = deriveConnectionState({
    signedIn: observed?.signedIn,
    account: observed?.account,
    expectedAccount: input.account,
    verifiedAt: observed?.verifiedAt,
    now: nowMs,
    staleAfterMs,
  });
  const snapshot = await buildConnectionsSnapshot(deps, {
    site: origin,
    profile,
    scopedPrincipal,
    expectedAccount: input.account,
    staleAfterMs,
    now: nowMs,
  });
  return buildDaemonCheckResult({
    site,
    origin,
    profile,
    hasGrant,
    scopedPrincipal,
    observed,
    derived,
    connection: snapshot.connections[0],
  });
}

/** Revoke effective access by grant id or by (principal, site[, operation]). */
export async function revokeConnectionAccess(
  dataDirectory: string,
  target: { grantId: string } | { principal: string; site: string; operation?: string | undefined },
): Promise<{ revoked: number }> {
  if ("grantId" in target) {
    const removed = await revokeMappedReadGrant({ id: target.grantId }, dataDirectory);
    return { revoked: removed ? 1 : 0 };
  }
  const site = normalizeConnectionSite(target.site);
  if (!site) return { revoked: 0 };
  if (target.operation) {
    const removed = await revokeMappedReadGrant(
      { user: target.principal, site, operation: target.operation },
      dataDirectory,
    );
    return { revoked: removed ? 1 : 0 };
  }
  const grants = await loadMappedReadGrants(dataDirectory);
  let revoked = 0;
  for (const grant of grants) {
    if (grant.user === target.principal && grant.site === site) {
      const removed = await revokeMappedReadGrant({ id: grant.id }, dataDirectory);
      if (removed) revoked += 1;
    }
  }
  return { revoked };
}
