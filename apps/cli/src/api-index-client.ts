import { join } from "node:path";
import { ApiIndexCache } from "./api-index-cache.js";
import {
  ApiIndexError,
  SAFE_READ_METHODS,
  type ActiveSiteRecord,
  type CachedManifestMeta,
  type IndexExecuteResult,
  type IndexManifest,
  type ManifestSite,
  type ManifestVersion,
  type ResolvedSitePair,
} from "./api-index-types.js";
import {
  assertSafeHttpUrl,
  assertSafeRelativePath,
  assertSafeVersionUpdate,
  assertTrustedSource,
  findOpenApiOperation,
  isLoopbackHost,
  validateManifest,
  validateOpenApiDocument,
  verifyPairDigests,
} from "./api-index-validate.js";

export const DEFAULT_API_INDEX_SOURCE = "https://graft.exomoon.dev/index";
export const DEFAULT_TRUSTED_ORIGINS: readonly string[] = ["https://graft.exomoon.dev"];

export interface IndexClientOptions {
  source?: string | undefined;
  cacheDir?: string | undefined;
  trustedOrigins?: readonly string[] | undefined;
  fetchImpl?: typeof fetch | undefined;
  now?: (() => Date) | undefined;
}

export interface ResolveSiteOptions {
  version?: string | undefined;
  allowFixture?: boolean | undefined;
  offline?: boolean | undefined;
}

export interface ExecuteOperationOptions extends ResolveSiteOptions {
  baseUrl?: string | undefined;
  bearerToken?: string | undefined;
}

function defaultCacheDir(dataDir: string): string {
  return join(dataDir, "api-index");
}

function joinSourceUrl(source: string, relPath: string): URL {
  assertSafeRelativePath(relPath, "manifest entry");
  const base = source.endsWith("/") ? source : `${source}/`;
  return new URL(relPath, base);
}

function allScopesOf(version: ManifestVersion): string[] {
  const scopes = new Set<string>();
  for (const op of version.operations) for (const scope of op.providerScopes) scopes.add(scope);
  return [...scopes].sort();
}

function pickVersion(
  site: ManifestSite,
  requested: string | undefined,
  allowFixture: boolean,
): { version: string; pinned: boolean } {
  if (requested) {
    if (!(requested in site.versions))
      throw new ApiIndexError(
        "VERSION_NOT_FOUND",
        `Version '${requested}' not found for site '${site.siteId}'.`,
      );
    return { version: requested, pinned: true };
  }
  if (site.latestVerifiedVersion) return { version: site.latestVerifiedVersion, pinned: false };
  if (allowFixture && site.latestCompatibleVersion)
    return { version: site.latestCompatibleVersion, pinned: false };
  throw new ApiIndexError(
    "VERSION_NOT_FOUND",
    `No verified compatible version available for '${site.siteId}'.`,
  );
}

function assertNotWithdrawn(
  manifest: IndexManifest,
  siteId: string,
  version: string,
  opId?: string,
): void {
  const match = manifest.withdrawals.find(
    (item) =>
      item.siteId === siteId &&
      item.version === version &&
      (item.operationId === null || (opId !== undefined && item.operationId === opId)),
  );
  if (match) {
    const replacement = match.replacementVersion
      ? ` Replacement: ${match.replacementVersion}.`
      : "";
    throw new ApiIndexError(
      "WITHDRAWN",
      `${siteId}@${version}${opId ? `.${opId}` : ""} is withdrawn: ${match.reason}.${replacement}`,
      { replacementVersion: match.replacementVersion },
    );
  }
}

function normalizeOriginKey(raw: string): { protocol: string; hostname: string; port: string } {
  const parsed = new URL(raw);
  return { protocol: parsed.protocol, hostname: parsed.hostname.toLowerCase(), port: parsed.port };
}

function assertOriginAllowed(candidateUrl: URL, declaredOrigins: readonly string[]): void {
  const cand = normalizeOriginKey(candidateUrl.origin);
  const allowed = declaredOrigins.some((origin) => {
    const decl = normalizeOriginKey(origin);
    if (decl.protocol !== cand.protocol || decl.hostname !== cand.hostname) return false;
    if (decl.port && decl.port !== "0") return decl.port === cand.port;
    return isLoopbackHost(decl.hostname) || decl.port === cand.port;
  });
  if (!allowed)
    throw new ApiIndexError(
      "EXPANDED_HOST",
      `Target origin '${candidateUrl.origin}' is not permitted by declared origins (${declaredOrigins.join(", ")}).`,
    );
}

function buildOperationUrl(
  baseUrl: string,
  pathTemplate: string,
  params: Record<string, unknown>,
  declaredParams: readonly { name: string; in: string; required?: boolean }[],
): URL {
  let path = pathTemplate;
  const query = new URLSearchParams();
  for (const param of declaredParams) {
    const value = params[param.name];
    if (value === undefined || value === null || value === "") {
      if (param.required)
        throw new ApiIndexError("MISSING_PARAM", `Missing required parameter '${param.name}'.`);
      continue;
    }
    if (param.in === "path")
      path = path.replace(`{${param.name}}`, encodeURIComponent(String(value)));
    else if (param.in === "query") query.set(param.name, String(value));
  }
  const url = new URL(path, baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`);
  url.search = query.toString();
  return url;
}

function parseJsonResponse(contentType: string, bodyText: string, status: number): unknown {
  const ct = contentType.toLowerCase();
  if (ct.includes("text/html") || /<form[\s>]|<input[^>]+type=['"]?password/i.test(bodyText))
    throw new ApiIndexError(
      "HTML_LOGIN_TRAP",
      `Received HTML login response (HTTP ${status}) instead of JSON.`,
    );
  if (!ct.includes("application/json"))
    throw new ApiIndexError(
      "NON_JSON_RESPONSE",
      `Expected application/json response, got '${contentType || "unknown"}' (HTTP ${status}).`,
    );
  try {
    return JSON.parse(bodyText) as unknown;
  } catch {
    throw new ApiIndexError("NON_JSON_RESPONSE", `Invalid JSON body (HTTP ${status}).`);
  }
}

function offlineManifestResult(
  cached: IndexManifest | undefined,
  meta: CachedManifestMeta | undefined,
): {
  manifest: IndexManifest;
  cacheStatus: "offline_stale";
  stale: true;
  lastSuccessfulCheckUtc: string | null;
  lastAttemptedCheckUtc: string | null;
} {
  if (!cached)
    throw new ApiIndexError("OFFLINE_NO_CACHE", "No cached manifest available for offline mode.");
  return {
    manifest: validateManifest(cached),
    cacheStatus: "offline_stale",
    stale: true,
    lastSuccessfulCheckUtc: meta?.lastSuccessfulCheckUtc ?? null,
    lastAttemptedCheckUtc: meta?.lastAttemptedCheckUtc ?? null,
  };
}

function cacheStatusFor(
  manifestStatus: "fetched" | "revalidated_304" | "offline_stale",
): ResolvedSitePair["cacheStatus"] {
  if (manifestStatus === "offline_stale") return "offline_stale";
  if (manifestStatus === "revalidated_304") return "revalidated_304";
  return "cache_hit";
}

function checkHttpErrorStatus(status: number): void {
  if (status === 401 || status === 403)
    throw new ApiIndexError("AUTH_FAILURE", `Authorization failed: HTTP ${status}.`);
  if (status === 429) throw new ApiIndexError("RATE_LIMITED", "Rate limited: HTTP 429.");
  if (status < 200 || status >= 300)
    throw new ApiIndexError("HTTP_ERROR", `Operation failed: HTTP ${status}.`);
}

function resolveOperationUrl(
  baseUrl: string | undefined,
  defaultServer: string | undefined,
  path: string,
  params: Record<string, unknown>,
  declaredParams: readonly { name: string; in: string; required?: boolean }[],
  origins: readonly string[],
): URL {
  const serverUrl = baseUrl ?? defaultServer ?? "";
  if (!serverUrl)
    throw new ApiIndexError("UNSAFE_DESTINATION", "No server URL available for operation.");
  const safeBase = assertSafeHttpUrl(serverUrl, "operation base");
  assertOriginAllowed(safeBase, origins);
  const targetUrl = buildOperationUrl(safeBase.href, path, params, declaredParams);
  assertSafeHttpUrl(targetUrl.href, "operation target");
  assertOriginAllowed(targetUrl, origins);
  return targetUrl;
}

export class ApiIndexClient {
  readonly source: string;
  readonly cache: ApiIndexCache;
  readonly trustedOrigins: readonly string[];
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => Date;

  constructor(options: IndexClientOptions & { dataDir: string }) {
    this.source = options.source ?? DEFAULT_API_INDEX_SOURCE;
    this.cache = new ApiIndexCache(options.cacheDir ?? defaultCacheDir(options.dataDir));
    this.trustedOrigins = options.trustedOrigins ?? DEFAULT_TRUSTED_ORIGINS;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.now = options.now ?? (() => new Date());
  }

  private manifestUrl(): URL {
    assertTrustedSource(this.source, this.trustedOrigins);
    return joinSourceUrl(this.source, "manifest.json");
  }

  private async persistManifestResult(
    manifest: IndexManifest,
    etag: string,
    attemptedAt: string,
    cacheStatus: "fetched" | "revalidated_304",
  ): Promise<{
    manifest: IndexManifest;
    cacheStatus: "fetched" | "revalidated_304";
    stale: false;
    lastSuccessfulCheckUtc: string;
    lastAttemptedCheckUtc: string;
  }> {
    if (cacheStatus === "fetched") await this.cache.writeManifest(manifest);
    await this.cache.writeMeta({
      source: this.source,
      etag,
      lastSuccessfulCheckUtc: attemptedAt,
      lastAttemptedCheckUtc: attemptedAt,
    });
    return {
      manifest,
      cacheStatus,
      stale: false,
      lastSuccessfulCheckUtc: attemptedAt,
      lastAttemptedCheckUtc: attemptedAt,
    };
  }

  async fetchManifest(offline = false): Promise<{
    manifest: IndexManifest;
    cacheStatus: "fetched" | "revalidated_304" | "offline_stale";
    stale: boolean;
    lastSuccessfulCheckUtc: string | null;
    lastAttemptedCheckUtc: string | null;
  }> {
    const cached = await this.cache.readManifest();
    const meta = await this.cache.readMeta();
    if (offline) return offlineManifestResult(cached, meta);

    const attemptedAt = this.now().toISOString();
    const requestHeaders: Record<string, string> = { accept: "application/json" };
    const cachedEtag = meta?.source === this.source ? meta.etag : null;
    if (cachedEtag) requestHeaders["if-none-match"] = cachedEtag;

    const response = await this.fetchImpl(this.manifestUrl(), { headers: requestHeaders });
    if (response.status === 304 && cached) {
      return this.persistManifestResult(
        validateManifest(cached),
        response.headers.get("etag") ?? cachedEtag ?? cached.etag,
        attemptedAt,
        "revalidated_304",
      );
    }
    if (!response.ok)
      throw new ApiIndexError("HTTP_ERROR", `Failed to fetch manifest: HTTP ${response.status}.`);

    const manifest = validateManifest((await response.json()) as unknown);
    return this.persistManifestResult(
      manifest,
      response.headers.get("etag") ?? manifest.etag,
      attemptedAt,
      "fetched",
    );
  }

  private async tryLoadCachedPair(
    siteId: string,
    versionInfo: ManifestVersion,
    pinned: boolean,
    manifestResult: {
      cacheStatus: "fetched" | "revalidated_304" | "offline_stale";
      stale: boolean;
      lastSuccessfulCheckUtc: string | null;
      lastAttemptedCheckUtc: string | null;
    },
  ): Promise<ResolvedSitePair | undefined> {
    const active = await this.cache.readActive(siteId);
    if (
      !active ||
      active.version !== versionInfo.version ||
      active.pairDigest !== versionInfo.pairDigest
    )
      return undefined;
    const existing = await this.cache.readPairBytes(siteId, versionInfo.version);
    if (!existing) return undefined;
    verifyPairDigests(versionInfo, existing.apiBytes, existing.skillBytes);
    const apiDoc = validateOpenApiDocument(
      JSON.parse(existing.apiBytes.toString("utf8")) as unknown,
      versionInfo.version,
    );
    return {
      siteId,
      version: versionInfo.version,
      pairDigest: versionInfo.pairDigest,
      status: versionInfo.status,
      pinned,
      cacheStatus: cacheStatusFor(manifestResult.cacheStatus),
      stale: manifestResult.stale,
      lastSuccessfulCheckUtc: manifestResult.lastSuccessfulCheckUtc,
      lastAttemptedCheckUtc: manifestResult.lastAttemptedCheckUtc,
      manifestVersion: versionInfo,
      apiDoc,
      skillMarkdown: existing.skillBytes.toString("utf8"),
      apiPath: existing.apiPath,
      skillPath: existing.skillPath,
    };
  }

  private async fetchAndVerifyPair(
    siteId: string,
    versionInfo: ManifestVersion,
  ): Promise<{
    apiDoc: ReturnType<typeof validateOpenApiDocument>;
    skillBytes: Uint8Array;
    committed: { apiPath: string; skillPath: string };
  }> {
    const apiUrl = joinSourceUrl(this.source, versionInfo.apiPath);
    const skillUrl = joinSourceUrl(this.source, versionInfo.skillPath);
    assertTrustedSource(apiUrl.href, this.trustedOrigins);
    assertTrustedSource(skillUrl.href, this.trustedOrigins);

    const [apiRes, skillRes] = await Promise.all([
      this.fetchImpl(apiUrl),
      this.fetchImpl(skillUrl),
    ]);
    if (!apiRes.ok)
      throw new ApiIndexError("HTTP_ERROR", `Failed to fetch api.json: HTTP ${apiRes.status}.`);
    if (!skillRes.ok)
      throw new ApiIndexError("HTTP_ERROR", `Failed to fetch SKILL.md: HTTP ${skillRes.status}.`);

    const apiBytes = new Uint8Array(await apiRes.arrayBuffer());
    const skillBytes = new Uint8Array(await skillRes.arrayBuffer());
    verifyPairDigests(versionInfo, apiBytes, skillBytes);

    let parsedApi: unknown;
    try {
      parsedApi = JSON.parse(Buffer.from(apiBytes).toString("utf8")) as unknown;
    } catch {
      throw new ApiIndexError(
        "SCHEMA_INVALID",
        `api.json for ${siteId}@${versionInfo.version} is not valid JSON.`,
      );
    }
    const apiDoc = validateOpenApiDocument(parsedApi, versionInfo.version);
    const record: ActiveSiteRecord = {
      siteId,
      version: versionInfo.version,
      pairDigest: versionInfo.pairDigest,
      apiSha256: versionInfo.apiSha256,
      skillSha256: versionInfo.skillSha256,
      status: versionInfo.status,
      origins: [...versionInfo.origins],
      effects: [...versionInfo.effects],
      accountRequirements: [...versionInfo.accountRequirements],
      providerScopes: allScopesOf(versionInfo),
      cachedAtUtc: this.now().toISOString(),
    };
    const committed = await this.cache.commitPair(record, apiBytes, skillBytes);
    return { apiDoc, skillBytes, committed };
  }

  async resolveSite(siteId: string, options: ResolveSiteOptions = {}): Promise<ResolvedSitePair> {
    const manifestResult = await this.fetchManifest(Boolean(options.offline));
    const { manifest } = manifestResult;
    const site = manifest.sites[siteId];
    if (!site)
      throw new ApiIndexError("VERSION_NOT_FOUND", `Site '${siteId}' not found in index manifest.`);

    const pins = await this.cache.readPins();
    const selected = pickVersion(
      site,
      options.version ?? pins[siteId],
      Boolean(options.allowFixture),
    );
    const versionInfo = site.versions[selected.version];
    if (!versionInfo)
      throw new ApiIndexError("VERSION_NOT_FOUND", `Version '${selected.version}' missing.`);

    assertNotWithdrawn(manifest, siteId, versionInfo.version);

    const cached = await this.tryLoadCachedPair(
      siteId,
      versionInfo,
      selected.pinned,
      manifestResult,
    );
    if (cached) return cached;

    if (options.offline)
      throw new ApiIndexError(
        "OFFLINE_NO_CACHE",
        `Cached pair for ${siteId}@${versionInfo.version} is not available offline.`,
      );

    assertSafeVersionUpdate(siteId, versionInfo, await this.cache.readActive(siteId));
    const { apiDoc, skillBytes, committed } = await this.fetchAndVerifyPair(siteId, versionInfo);
    return {
      siteId,
      version: versionInfo.version,
      pairDigest: versionInfo.pairDigest,
      status: versionInfo.status,
      pinned: selected.pinned,
      cacheStatus: "fetched",
      stale: false,
      lastSuccessfulCheckUtc: manifestResult.lastSuccessfulCheckUtc,
      lastAttemptedCheckUtc: manifestResult.lastAttemptedCheckUtc,
      manifestVersion: versionInfo,
      apiDoc,
      skillMarkdown: Buffer.from(skillBytes).toString("utf8"),
      apiPath: committed.apiPath,
      skillPath: committed.skillPath,
    };
  }

  private async performReadRequest(
    targetUrl: URL,
    method: string,
    timeoutMs: number,
    bearerToken: string | undefined,
  ): Promise<{ status: number; data: unknown; partial: boolean }> {
    const headers: Record<string, string> = { accept: "application/json" };
    if (bearerToken) headers.authorization = `Bearer ${bearerToken}`;
    const boundedTimeout = Math.min(Math.max(timeoutMs || 5000, 100), 60_000);
    const response = await this.fetchImpl(targetUrl, {
      method,
      headers,
      signal: AbortSignal.timeout(boundedTimeout),
    });
    const bodyText = await response.text();
    checkHttpErrorStatus(response.status);
    const data = parseJsonResponse(
      response.headers.get("content-type") ?? "",
      bodyText,
      response.status,
    );
    const partial =
      Boolean(data) && typeof data === "object" && (data as { partial?: unknown }).partial === true;
    return { status: response.status, data, partial };
  }

  async executeOperation(
    siteId: string,
    opId: string,
    params: Record<string, unknown>,
    options: ExecuteOperationOptions = {},
  ): Promise<IndexExecuteResult> {
    const resolved = await this.resolveSite(siteId, options);
    const found = findOpenApiOperation(resolved.apiDoc, opId);
    if (!found)
      throw new ApiIndexError(
        "OPERATION_NOT_FOUND",
        `Operation '${opId}' not found in ${siteId}@${resolved.version}.`,
      );
    const { method, path, operation } = found;
    const contract = operation["x-api-index"];
    if (!SAFE_READ_METHODS.has(method) || contract.authority.effect !== "read")
      throw new ApiIndexError("WRITE_BLOCKED", `Non-read operation blocked: ${method} ${path}.`);

    const manifest = await this.cache.readManifest();
    if (manifest) assertNotWithdrawn(manifest, siteId, resolved.version, operation.operationId);

    const targetUrl = resolveOperationUrl(
      options.baseUrl,
      resolved.apiDoc.servers?.[0]?.url,
      path,
      params,
      operation.parameters ?? [],
      contract.authority.origins,
    );
    const reply = await this.performReadRequest(
      targetUrl,
      method,
      contract.reliability.timeoutMs,
      options.bearerToken,
    );

    return {
      ok: true,
      siteId,
      operationId: operation.operationId,
      id: contract.identity.id,
      version: resolved.version,
      pairDigest: resolved.pairDigest,
      pinned: resolved.pinned,
      cacheStatus: resolved.cacheStatus,
      stale: resolved.stale,
      lastSuccessfulCheckUtc: resolved.lastSuccessfulCheckUtc,
      lastAttemptedCheckUtc: resolved.lastAttemptedCheckUtc,
      method,
      url: targetUrl.href,
      status: reply.status,
      partial: reply.partial,
      data: reply.data,
    };
  }
}
