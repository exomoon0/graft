// Shared read-only Connections query engine for CLI (`graft connections`) and the single
// scoped agent MCP tool (`graft_connections`). Built strictly on @graft/location and
// @graft/protocol so it respects workspace boundaries and works even with no daemon running.
import { readFile, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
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
  type ConnectionEntry,
  type ConnectionOperation,
  type ConnectionPatchRef,
  type ConnectionSnapshot,
  type ConnectionVerificationRecord,
} from "@graft/protocol";
import { loadMappedReadGrants, revokeMappedReadGrant, type MappedReadGrant } from "@graft/location";

const CONNECTIONS_VERIFICATIONS_FILE = "connections-verifications.json";
const PATCH_SLUG = /^[a-z0-9](?:[a-z0-9_-]{0,62}[a-z0-9])?$/;

export interface CliConnectionsQuery {
  dataDir: string;
  site?: string | undefined;
  profile?: string | undefined;
  /** When set, enforces explicit permission and hides all other principals. */
  scopedPrincipal?: string | undefined;
  /** Expected account for verification checks. */
  expectedAccount?: string | undefined;
  /** Optional session-bound profile; querying a different profile is refused. */
  boundProfile?: string | undefined;
  staleAfterMs?: number | undefined;
  now?: number | undefined;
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

async function loadVerifications(dataDir: string): Promise<ConnectionVerificationRecord[]> {
  const text = await readFile(join(dataDir, CONNECTIONS_VERIFICATIONS_FILE), "utf8").catch(
    () => "",
  );
  if (!text.trim()) return [];
  try {
    return extractRawRecords(JSON.parse(text))
      .map(parseVerificationItem)
      .filter((item): item is ConnectionVerificationRecord => item !== undefined);
  } catch {
    return [];
  }
}

function patchMatchesSite(name: string, site: string, token: string): boolean {
  const lower = name.toLowerCase();
  if (lower === site || lower.includes(site)) return true;
  if (token.length >= 3 && lower.includes(token)) return true;
  return (
    token.length > 0 &&
    (lower === token || lower.startsWith(`${token}-`) || lower.startsWith(`${token}_`))
  );
}

async function listPatchRefs(dataDir: string, site: string): Promise<ConnectionPatchRef[]> {
  const root = join(dataDir, "patches");
  const names = await readdir(root).catch(() => [] as string[]);
  const token = site.split(".")[0]?.toLowerCase() ?? "";
  const out: ConnectionPatchRef[] = [];
  for (const name of names.sort()) {
    if (!PATCH_SLUG.test(name) || !patchMatchesSite(name, site, token)) continue;
    const info = await stat(join(root, name, "index.html")).catch(() => undefined);
    if (info?.isFile()) out.push({ slug: name });
  }
  return out;
}

function matchSiteFilter(entry: { site: string; origin: string }, filterRaw?: string): boolean {
  if (!filterRaw) return true;
  const filterOrigin = sanitizeConnectionOrigin(filterRaw);
  if (!filterOrigin) return false;
  const hasScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(filterRaw.trim());
  if (hasScheme) return entry.origin === filterOrigin;
  return entry.site === new URL(filterOrigin).hostname.toLowerCase();
}

function buildOps(grants: MappedReadGrant[], scopedPrincipal?: string): ConnectionOperation[] {
  const byOp = new Map<string, ConnectionOperation>();
  for (const grant of grants) {
    const existing = byOp.get(grant.operation) ?? {
      id: grant.operation,
      effect: grant.effect,
      grantedTo: [],
    };
    const show = !scopedPrincipal || grant.user === scopedPrincipal;
    if (show && !existing.grantedTo.includes(grant.user)) existing.grantedTo.push(grant.user);
    byOp.set(grant.operation, existing);
  }
  return [...byOp.values()];
}

function checkProfileIsolation(query: CliConnectionsQuery): void {
  const bound = query.boundProfile?.trim();
  const requested = query.profile?.trim();
  if (bound && requested && bound !== requested) {
    throw new Error(
      `PROFILE_ISOLATION_REFUSED: session is bound to profile "${bound}" and cannot query profile "${requested}".`,
    );
  }
}

function collectScopeTargets(
  verifications: ConnectionVerificationRecord[],
  grantsInScope: MappedReadGrant[],
  effectiveProfile?: string,
): Map<string, { site: string; origin: string; profile: string }> {
  const keys = new Map<string, { site: string; origin: string; profile: string }>();
  for (const record of verifications) {
    keys.set(connectionId(record.origin, record.profile), {
      site: record.site,
      origin: record.origin,
      profile: record.profile,
    });
  }
  for (const grant of grantsInScope) {
    const origin = sanitizeConnectionOrigin(grant.site) ?? `https://${grant.site}`;
    if (verifications.some((v) => v.site === grant.site)) continue;
    const profile = effectiveProfile ?? "default";
    const key = connectionId(origin, profile);
    if (!keys.has(key)) keys.set(key, { site: grant.site, origin, profile });
  }
  return keys;
}

async function buildCliEntry(input: {
  id: string;
  target: { site: string; origin: string; profile: string };
  siteGrants: MappedReadGrant[];
  verification: ConnectionVerificationRecord | undefined;
  query: CliConnectionsQuery;
  nowMs: number;
  staleAfterMs: number;
  scopedPrincipal: string | undefined;
}): Promise<ConnectionEntry> {
  const { id, target, siteGrants, verification, query, nowMs, staleAfterMs, scopedPrincipal } =
    input;
  const derived = deriveConnectionState({
    signedIn: verification?.signedIn,
    account: verification?.account,
    expectedAccount: query.expectedAccount,
    verifiedAt: verification?.verifiedAt,
    now: nowMs,
    staleAfterMs,
  });
  const patches = await listPatchRefs(query.dataDir, target.site);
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
    operations: buildOps(siteGrants, scopedPrincipal),
    patches,
    watchers: [],
    principals,
    grantIds: siteGrants.map((grant) => grant.id),
  };
  assertNoConnectionSecrets(entry, "connection.entry");
  return entry;
}

function targetMatchesQuery(
  target: { site: string; origin: string; profile: string },
  effectiveProfile: string | undefined,
  siteFilter: string | undefined,
): boolean {
  if (effectiveProfile && target.profile !== effectiveProfile) return false;
  return matchSiteFilter(target, siteFilter);
}

/** Read-only list of connections obeying explicit permission, profile, origin & agent isolation. */
export async function queryConnections(query: CliConnectionsQuery): Promise<ConnectionSnapshot> {
  checkProfileIsolation(query);
  const nowMs = query.now ?? Date.now();
  const staleAfterMs = query.staleAfterMs ?? CONNECTION_STALE_MS;
  const scopedPrincipal = nonEmptyStr(query.scopedPrincipal);
  const effectiveProfile = nonEmptyStr(query.profile) ?? nonEmptyStr(query.boundProfile);
  const [allGrants, verifications] = await Promise.all([
    loadMappedReadGrants(query.dataDir),
    loadVerifications(query.dataDir),
  ]);
  const liveGrants = allGrants.filter((grant) => isGrantLive(grant, nowMs));
  const grantsInScope = scopedPrincipal
    ? liveGrants.filter((grant) => grant.user === scopedPrincipal)
    : liveGrants;
  const keys = collectScopeTargets(verifications, grantsInScope, effectiveProfile);
  const verificationMap = new Map(verifications.map((r) => [connectionId(r.origin, r.profile), r]));
  const connections: ConnectionEntry[] = [];
  for (const [id, target] of [...keys.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    if (!targetMatchesQuery(target, effectiveProfile, query.site)) continue;
    const siteGrants = grantsInScope.filter((grant) => grant.site === target.site);
    if (scopedPrincipal && !siteGrants.length) continue;
    connections.push(
      await buildCliEntry({
        id,
        target,
        siteGrants,
        verification: verificationMap.get(id),
        query,
        nowMs,
        staleAfterMs,
        scopedPrincipal,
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

function invalidSiteProbe(site: string, profile: string): ConnectionCheckResult {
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

function deniedSiteProbe(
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

function buildProbeResult(input: {
  site: string;
  origin: string;
  profile: string;
  hasGrant: boolean;
  scopedPrincipal: string | undefined;
  record: ConnectionVerificationRecord | undefined;
  derived: ReturnType<typeof deriveConnectionState>;
  connection: ConnectionEntry | undefined;
}): ConnectionCheckResult {
  const safeAccount = input.record?.account
    ? stripConnectionSecrets(input.record.account)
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
    ...(input.record?.verifiedAt ? { verifiedAt: input.record.verifiedAt } : {}),
    reason,
    hasGrant: input.hasGrant,
    ...(input.connection ? { connection: input.connection } : {}),
  };
  assertNoConnectionSecrets(result, "connection.check");
  return result;
}

/** Read-only connection probe for one exact (site/origin, profile) scope. */
export async function probeConnection(
  query: CliConnectionsQuery & { site: string },
): Promise<ConnectionCheckResult> {
  checkProfileIsolation(query);
  const origin = sanitizeConnectionOrigin(query.site);
  const site = normalizeConnectionSite(query.site);
  const profile = nonEmptyStr(query.profile) ?? nonEmptyStr(query.boundProfile) ?? "default";
  if (!origin || !site) return invalidSiteProbe(query.site, profile);
  const nowMs = query.now ?? Date.now();
  const staleAfterMs = query.staleAfterMs ?? CONNECTION_STALE_MS;
  const scopedPrincipal = nonEmptyStr(query.scopedPrincipal);
  const grants = await loadMappedReadGrants(query.dataDir);
  const hasGrant = grants.some(
    (g) =>
      g.site === site && isGrantLive(g, nowMs) && (!scopedPrincipal || g.user === scopedPrincipal),
  );
  if (scopedPrincipal && !hasGrant) return deniedSiteProbe(site, origin, profile, scopedPrincipal);
  const record = (await loadVerifications(query.dataDir)).find(
    (item) => item.origin === origin && item.profile === profile,
  );
  const derived = deriveConnectionState({
    signedIn: record?.signedIn,
    account: record?.account,
    expectedAccount: query.expectedAccount,
    verifiedAt: record?.verifiedAt,
    now: nowMs,
    staleAfterMs,
  });
  const snapshot = await queryConnections({
    ...query,
    site: origin,
    profile,
    now: nowMs,
    staleAfterMs,
  });
  return buildProbeResult({
    site,
    origin,
    profile,
    hasGrant,
    scopedPrincipal,
    record,
    derived,
    connection: snapshot.connections[0],
  });
}

/** Revoke mapped-read access immediately by grant id or (principal, site[, operation]). */
export async function revokeConnectionGrant(
  dataDir: string,
  target: { grantId: string } | { principal: string; site: string; operation?: string | undefined },
): Promise<number> {
  if ("grantId" in target) {
    return (await revokeMappedReadGrant({ id: target.grantId }, dataDir)) ? 1 : 0;
  }
  const site = normalizeConnectionSite(target.site);
  if (!site) return 0;
  if (target.operation) {
    return (await revokeMappedReadGrant(
      { user: target.principal, site, operation: target.operation },
      dataDir,
    ))
      ? 1
      : 0;
  }
  const grants = await loadMappedReadGrants(dataDir);
  let revoked = 0;
  for (const grant of grants) {
    if (grant.user === target.principal && grant.site === site) {
      if (await revokeMappedReadGrant({ id: grant.id }, dataDir)) revoked += 1;
    }
  }
  return revoked;
}
