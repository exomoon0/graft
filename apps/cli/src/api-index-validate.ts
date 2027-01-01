import { createHash } from "node:crypto";
import { classifyHostname, DEFAULT_NETWORK_POLICY, normalizeHost } from "./network-policy.js";
import {
  ApiIndexError,
  SAFE_READ_METHODS,
  SUPPORTED_RUNTIMES,
  type ApiIndexContract,
  type IndexManifest,
  type ManifestVersion,
  type OpenApiDocument,
  type OpenApiOperation,
} from "./api-index-types.js";

const SHA256_HEX = /^[0-9a-f]{64}$/;
const PAIR_DIGEST = /^sha256:[0-9a-f]{64}$/;
const ETAG_PATTERN = /^"sha256:[0-9a-f]{64}"$/;
const SEMVER_PATTERN = /^[0-9]+\.[0-9]+\.[0-9]+$/;
const SITE_ID_PATTERN = /^[a-z0-9-]+$/;

const ACCOUNT_RANK: Record<string, number> = {
  none: 0,
  signed_in: 1,
  role_scoped: 2,
};

const MANIFEST_KEYS = new Set([
  "schemaVersion",
  "repository",
  "contractStandard",
  "generatedAtUtc",
  "etag",
  "sites",
  "withdrawals",
]);
const SITE_KEYS = new Set([
  "siteId",
  "title",
  "domain",
  "latestVerifiedVersion",
  "latestCompatibleVersion",
  "versions",
]);
const VERSION_KEYS = new Set([
  "version",
  "status",
  "apiPath",
  "skillPath",
  "apiSha256",
  "skillSha256",
  "pairDigest",
  "compatibility",
  "provenance",
  "origins",
  "effects",
  "accountRequirements",
  "operations",
]);
const CONTRACT_SECTIONS = [
  "identity",
  "authority",
  "realization",
  "data",
  "reliability",
  "incremental",
  "assurance",
  "guidance",
] as const;

const FORBIDDEN_EXT_KEYS = new Set([
  "x-script",
  "x-code",
  "x-command",
  "x-shell",
  "x-exec",
  "x-eval",
  "x-hook",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function assertExactKeys(
  obj: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  label: string,
): void {
  for (const key of Object.keys(obj))
    if (!allowed.has(key))
      throw new ApiIndexError("SCHEMA_INVALID", `Unexpected key '${key}' in ${label}.`);
  for (const key of allowed)
    if (!(key in obj))
      throw new ApiIndexError("SCHEMA_INVALID", `Missing required key '${key}' in ${label}.`);
}

export function sha256Hex(bytes: Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function computePairDigest(apiSha256: string, skillSha256: string): string {
  return `sha256:${sha256Hex(`api.json:${apiSha256}\nSKILL.md:${skillSha256}\n`)}`;
}

export function isLoopbackHost(hostname: string): boolean {
  const host = normalizeHost(hostname);
  return host === "127.0.0.1" || host === "localhost" || host === "::1";
}

/** Rejects metadata/link-local addresses and restricts non-HTTPS to loopback unless allowed. */
export function assertSafeHttpUrl(rawUrl: string, label: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new ApiIndexError("UNSAFE_DESTINATION", `Invalid ${label} URL: ${rawUrl}`);
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:")
    throw new ApiIndexError(
      "UNSAFE_DESTINATION",
      `Unsupported scheme '${parsed.protocol}' in ${label} URL.`,
    );
  const check = classifyHostname(parsed.hostname, {
    ...DEFAULT_NETWORK_POLICY,
    allowLoopback: true,
    allowPrivateNetwork: false,
  });
  if (check !== "resolve")
    throw new ApiIndexError("UNSAFE_DESTINATION", `Blocked ${label} destination: ${check.reason}`);
  if (parsed.protocol === "http:" && !isLoopbackHost(parsed.hostname))
    throw new ApiIndexError(
      "UNSAFE_DESTINATION",
      `Plain HTTP is only permitted for loopback hosts in ${label}: ${parsed.origin}`,
    );
  return parsed;
}

/** Enforces that the index source is on the trusted allowlist (or loopback fixture). */
export function assertTrustedSource(source: string, trustedOrigins: readonly string[]): URL {
  const parsed = assertSafeHttpUrl(source, "index source");
  if (trustedOrigins.includes(parsed.origin)) return parsed;
  if (parsed.protocol === "http:" && isLoopbackHost(parsed.hostname)) return parsed;
  throw new ApiIndexError(
    "UNTRUSTED_SOURCE",
    `Index source origin '${parsed.origin}' is not in the trusted allowlist.`,
  );
}

/** Rejects traversal, backslashes, absolute paths, schemes, and null bytes. */
export function assertSafeRelativePath(relPath: string, label: string): string {
  if (!relPath || relPath.includes("\0") || relPath.includes("\\"))
    throw new ApiIndexError("PATH_TRAVERSAL", `Invalid ${label} path: ${relPath}`);
  if (relPath.startsWith("/") || /^[a-zA-Z]+:/.test(relPath))
    throw new ApiIndexError(
      "PATH_TRAVERSAL",
      `Absolute or schemed ${label} path blocked: ${relPath}`,
    );
  const parts = relPath.split("/");
  if (parts.some((part) => !part || part === "." || part === ".."))
    throw new ApiIndexError("PATH_TRAVERSAL", `Path traversal blocked in ${label}: ${relPath}`);
  return relPath;
}

function validateVersionEntry(siteId: string, versionKey: string, value: unknown): ManifestVersion {
  if (!SEMVER_PATTERN.test(versionKey) || !isRecord(value))
    throw new ApiIndexError("SCHEMA_INVALID", `Invalid version entry ${siteId}@${versionKey}.`);
  assertExactKeys(value, VERSION_KEYS, `sites.${siteId}.versions.${versionKey}`);
  if (value.version !== versionKey)
    throw new ApiIndexError("SCHEMA_INVALID", `Version mismatch in ${siteId}@${versionKey}.`);
  if (!["active", "fixture", "withdrawn"].includes(String(value.status)))
    throw new ApiIndexError("SCHEMA_INVALID", `Invalid status in ${siteId}@${versionKey}.`);
  assertSafeRelativePath(String(value.apiPath), "apiPath");
  assertSafeRelativePath(String(value.skillPath), "skillPath");
  if (!SHA256_HEX.test(String(value.apiSha256)) || !SHA256_HEX.test(String(value.skillSha256)))
    throw new ApiIndexError("SCHEMA_INVALID", `Invalid SHA-256 hex in ${siteId}@${versionKey}.`);
  if (!PAIR_DIGEST.test(String(value.pairDigest)))
    throw new ApiIndexError("SCHEMA_INVALID", `Invalid pairDigest in ${siteId}@${versionKey}.`);
  return value as unknown as ManifestVersion;
}

function validateSiteEntry(siteId: string, site: unknown): void {
  if (!SITE_ID_PATTERN.test(siteId) || !isRecord(site))
    throw new ApiIndexError("SCHEMA_INVALID", `Invalid site entry '${siteId}'.`);
  assertExactKeys(site, SITE_KEYS, `sites.${siteId}`);
  if (site.siteId !== siteId || !isRecord(site.versions))
    throw new ApiIndexError("SCHEMA_INVALID", `Invalid versions map for site '${siteId}'.`);
  for (const [verKey, ver] of Object.entries(site.versions))
    validateVersionEntry(siteId, verKey, ver);
}

/** Validates manifest.json structure strictly against the v1.0.0 schema. */
export function validateManifest(raw: unknown): IndexManifest {
  if (!isRecord(raw)) throw new ApiIndexError("SCHEMA_INVALID", "Manifest must be a JSON object.");
  assertExactKeys(raw, MANIFEST_KEYS, "manifest");
  if (raw.schemaVersion !== "1.0.0" || raw.repository !== "graft-site-apis")
    throw new ApiIndexError("SCHEMA_INVALID", "Unsupported manifest schemaVersion or repository.");
  if (raw.contractStandard !== "openapi-3.1.1+skill-md-v1")
    throw new ApiIndexError("SCHEMA_INVALID", "Unsupported contractStandard in manifest.");
  if (!ETAG_PATTERN.test(String(raw.etag)))
    throw new ApiIndexError("SCHEMA_INVALID", "Invalid etag format in manifest.");
  if (!isRecord(raw.sites) || !Array.isArray(raw.withdrawals))
    throw new ApiIndexError(
      "SCHEMA_INVALID",
      "Manifest sites must be object and withdrawals array.",
    );
  for (const [siteId, site] of Object.entries(raw.sites)) validateSiteEntry(siteId, site);
  return raw as unknown as IndexManifest;
}

/** Verifies SHA-256 digests of api.json, SKILL.md, and the combined pairDigest. */
export function verifyPairDigests(
  version: ManifestVersion,
  apiBytes: Uint8Array,
  skillBytes: Uint8Array,
): void {
  const apiSha = sha256Hex(apiBytes);
  if (apiSha !== version.apiSha256)
    throw new ApiIndexError("DIGEST_MISMATCH", `api.json digest mismatch for ${version.version}.`, {
      expected: version.apiSha256,
      actual: apiSha,
    });
  const skillSha = sha256Hex(skillBytes);
  if (skillSha !== version.skillSha256)
    throw new ApiIndexError("DIGEST_MISMATCH", `SKILL.md digest mismatch for ${version.version}.`, {
      expected: version.skillSha256,
      actual: skillSha,
    });
  const pairDigest = computePairDigest(apiSha, skillSha);
  if (pairDigest !== version.pairDigest)
    throw new ApiIndexError("DIGEST_MISMATCH", `pairDigest mismatch for ${version.version}.`, {
      expected: version.pairDigest,
      actual: pairDigest,
    });
}

function scanNoExecutableOrRemoteRef(node: unknown, path: string): void {
  if (typeof node === "string") {
    if (/^\s*javascript:/i.test(node))
      throw new ApiIndexError("EXECUTABLE_DEFINITION", `javascript: URI blocked at ${path}.`);
    return;
  }
  if (Array.isArray(node)) {
    node.forEach((item, index) => scanNoExecutableOrRemoteRef(item, `${path}[${index}]`));
    return;
  }
  if (!isRecord(node)) return;
  for (const [key, value] of Object.entries(node)) {
    if (FORBIDDEN_EXT_KEYS.has(key.toLowerCase()))
      throw new ApiIndexError("EXECUTABLE_DEFINITION", `Forbidden extension '${key}' at ${path}.`);
    if (key === "$ref" && typeof value === "string" && !value.startsWith("#/"))
      throw new ApiIndexError("SCHEMA_INVALID", `Remote $ref blocked at ${path}: ${value}`);
    scanNoExecutableOrRemoteRef(value, `${path}.${key}`);
  }
}

function validateOperationContract(contract: unknown, label: string): ApiIndexContract {
  if (!isRecord(contract))
    throw new ApiIndexError("SCHEMA_INVALID", `Missing x-api-index contract on ${label}.`);
  for (const section of CONTRACT_SECTIONS)
    if (!(section in contract))
      throw new ApiIndexError("SCHEMA_INVALID", `Missing x-api-index.${section} on ${label}.`);
  const authority = contract.authority;
  const identity = contract.identity;
  if (!isRecord(authority) || !isRecord(identity))
    throw new ApiIndexError("SCHEMA_INVALID", `Invalid contract sections on ${label}.`);
  if (!Array.isArray(authority.origins) || authority.origins.length === 0)
    throw new ApiIndexError("SCHEMA_INVALID", `Missing authority.origins on ${label}.`);
  for (const origin of authority.origins) assertSafeHttpUrl(String(origin), `${label} origin`);
  if (!SUPPORTED_RUNTIMES.has(String(identity.minCompatibleRuntime)))
    throw new ApiIndexError(
      "INCOMPATIBLE_CONTRACT",
      `Unsupported minCompatibleRuntime '${String(identity.minCompatibleRuntime)}' on ${label}.`,
    );
  return contract as unknown as ApiIndexContract;
}

function validatePathOperations(pathKey: string, item: unknown): void {
  if (!isRecord(item)) return;
  for (const [method, op] of Object.entries(item)) {
    if (!isRecord(op)) continue;
    const contract = validateOperationContract(
      op["x-api-index"],
      `${method.toUpperCase()} ${pathKey}`,
    );
    const upper = method.toUpperCase();
    if (!SAFE_READ_METHODS.has(upper) || contract.authority.effect !== "read")
      throw new ApiIndexError(
        "WRITE_BLOCKED",
        `Non-read operation blocked: ${upper} ${pathKey} (effect=${contract.authority.effect}).`,
      );
  }
}

/** Validates an OpenAPI 3.1.1 document, blocking remote refs, executable defs, and bad contracts. */
export function validateOpenApiDocument(raw: unknown, expectedVersion?: string): OpenApiDocument {
  if (!isRecord(raw)) throw new ApiIndexError("SCHEMA_INVALID", "api.json must be a JSON object.");
  if (typeof raw.openapi !== "string" || !raw.openapi.startsWith("3.1."))
    throw new ApiIndexError(
      "SCHEMA_INVALID",
      `Expected OpenAPI 3.1.x, got '${String(raw.openapi)}'.`,
    );
  if (!isRecord(raw.info) || !isRecord(raw.paths))
    throw new ApiIndexError("SCHEMA_INVALID", "api.json requires info and paths objects.");
  if (expectedVersion && raw.info.version !== expectedVersion)
    throw new ApiIndexError(
      "SCHEMA_INVALID",
      `OpenAPI info.version '${String(raw.info.version)}' !== '${expectedVersion}'.`,
    );
  scanNoExecutableOrRemoteRef(raw, "api");
  for (const [pathKey, item] of Object.entries(raw.paths)) validatePathOperations(pathKey, item);
  return raw as unknown as OpenApiDocument;
}

export function findOpenApiOperation(
  doc: OpenApiDocument,
  opId: string,
): { method: string; path: string; operation: OpenApiOperation } | undefined {
  for (const [pathKey, item] of Object.entries(doc.paths)) {
    for (const [method, rawOp] of Object.entries(item)) {
      if (!isRecord(rawOp)) continue;
      const op = rawOp as unknown as OpenApiOperation;
      if (op.operationId === opId || op["x-api-index"]?.identity?.id === opId)
        return { method: method.toUpperCase(), path: pathKey, operation: op };
    }
  }
  return undefined;
}

/** Fails closed if a new version expands hosts, permissions, writes, or breaks compatibility. */
export function assertSafeVersionUpdate(
  siteId: string,
  next: ManifestVersion,
  prev?: {
    origins: string[];
    accountRequirements: string[];
    providerScopes: string[];
    effects: string[];
  },
): void {
  if (next.status === "withdrawn")
    throw new ApiIndexError("WITHDRAWN", `Site ${siteId}@${next.version} is withdrawn.`);
  if (next.compatibility.breaking)
    throw new ApiIndexError(
      "INCOMPATIBLE_CONTRACT",
      `Site ${siteId}@${next.version} declares a breaking contract change.`,
    );
  if (!SUPPORTED_RUNTIMES.has(next.compatibility.minRuntime))
    throw new ApiIndexError(
      "INCOMPATIBLE_CONTRACT",
      `Site ${siteId}@${next.version} requires unsupported runtime '${next.compatibility.minRuntime}'.`,
    );
  if (next.effects.some((effect) => effect !== "read"))
    throw new ApiIndexError(
      "WRITE_BLOCKED",
      `Site ${siteId}@${next.version} includes write effects.`,
    );
  if (!prev) return;
  const prevOrigins = new Set(prev.origins);
  for (const origin of next.origins)
    if (!prevOrigins.has(origin))
      throw new ApiIndexError(
        "EXPANDED_HOST",
        `Site ${siteId}@${next.version} expands origins with '${origin}'.`,
      );
  const prevMaxAccount = Math.max(0, ...prev.accountRequirements.map((r) => ACCOUNT_RANK[r] ?? 0));
  const nextMaxAccount = Math.max(0, ...next.accountRequirements.map((r) => ACCOUNT_RANK[r] ?? 0));
  if (nextMaxAccount > prevMaxAccount)
    throw new ApiIndexError(
      "EXPANDED_PERMISSION",
      `Site ${siteId}@${next.version} escalates account requirement.`,
    );
  const prevScopes = new Set(prev.providerScopes);
  for (const op of next.operations)
    for (const scope of op.providerScopes)
      if (!prevScopes.has(scope))
        throw new ApiIndexError(
          "EXPANDED_PERMISSION",
          `Site ${siteId}@${next.version} adds scope '${scope}'.`,
        );
}
