// Types for the portable API Index client (OpenAPI 3.1.1 + SKILL.md pairs and versioned manifest).

export const SUPPORTED_RUNTIMES: ReadonlySet<string> = new Set(["generic-http/1.0"]);
export const SAFE_READ_METHODS: ReadonlySet<string> = new Set(["GET", "HEAD", "OPTIONS"]);

export type IndexErrorCode =
  | "UNTRUSTED_SOURCE"
  | "PATH_TRAVERSAL"
  | "UNSAFE_DESTINATION"
  | "DIGEST_MISMATCH"
  | "SCHEMA_INVALID"
  | "EXPANDED_HOST"
  | "EXPANDED_PERMISSION"
  | "WRITE_BLOCKED"
  | "WITHDRAWN"
  | "INCOMPATIBLE_CONTRACT"
  | "EXECUTABLE_DEFINITION"
  | "OFFLINE_NO_CACHE"
  | "VERSION_NOT_FOUND"
  | "OPERATION_NOT_FOUND"
  | "AUTH_FAILURE"
  | "HTML_LOGIN_TRAP"
  | "NON_JSON_RESPONSE"
  | "RATE_LIMITED"
  | "HTTP_ERROR"
  | "MISSING_PARAM";

export class ApiIndexError extends Error {
  constructor(
    readonly code: IndexErrorCode,
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(`${code}: ${message}`);
    this.name = "ApiIndexError";
  }
}

export interface ManifestOperation {
  id: string;
  operationId: string;
  path: string;
  method: string;
  effect: "read" | "reversible_write" | "irreversible";
  accountRequirement: "none" | "signed_in" | "role_scoped";
  providerScopes: string[];
  status: "active" | "fixture" | "withdrawn";
  withdrawnReason: string | null;
}

export interface ManifestCompatibility {
  minRuntime: string;
  breaking: boolean;
}

export interface ManifestProvenance {
  sourceKind: "controlled_fixture" | "authorized_capture" | "official_docs";
  recordedAtUtc: string;
  reviewStatus: "fixture_only" | "reviewed" | "withdrawn";
  evidenceRef: string;
}

export interface ManifestVersion {
  version: string;
  status: "active" | "fixture" | "withdrawn";
  apiPath: string;
  skillPath: string;
  apiSha256: string;
  skillSha256: string;
  pairDigest: string;
  compatibility: ManifestCompatibility;
  provenance: ManifestProvenance;
  origins: string[];
  effects: string[];
  accountRequirements: string[];
  operations: ManifestOperation[];
}

export interface ManifestSite {
  siteId: string;
  title: string;
  domain: string;
  latestVerifiedVersion: string | null;
  latestCompatibleVersion: string | null;
  versions: Record<string, ManifestVersion>;
}

export interface WithdrawalEntry {
  siteId: string;
  version: string;
  operationId: string | null;
  withdrawnAtUtc: string;
  reason: string;
  replacementVersion: string | null;
}

export interface IndexManifest {
  schemaVersion: "1.0.0";
  repository: "graft-site-apis";
  contractStandard: "openapi-3.1.1+skill-md-v1";
  generatedAtUtc: string;
  etag: string;
  sites: Record<string, ManifestSite>;
  withdrawals: WithdrawalEntry[];
}

export interface OpenApiParameter {
  name: string;
  in: "query" | "path" | "header" | "cookie";
  required?: boolean;
  description?: string;
  schema?: Record<string, unknown>;
}

export interface ApiIndexContract {
  identity: {
    id: string;
    version: string;
    task: string;
    synonyms: string[];
    entityType: string;
    minCompatibleRuntime: string;
    aliases: string[];
  };
  authority: {
    origins: string[];
    accountRequirement: "none" | "signed_in" | "role_scoped";
    workspaceRequirement: string | null;
    providerScopes: string[];
    visibility: "public" | "private" | "role_scoped";
    sensitivity: "low" | "medium" | "high";
    effect: "read" | "reversible_write" | "irreversible";
    confirmationRequired: boolean;
    humanOnly: boolean;
  };
  realization: Record<string, unknown>[];
  data: Record<string, unknown>;
  reliability: {
    timeoutMs: number;
    requestBudget: number;
    retryPolicy: string;
    cooldownMs: number;
    rateLimitHandling: string;
    challengeHandling: string;
    errors: string[];
    recovery: string;
  };
  incremental: Record<string, unknown>;
  assurance: {
    mode: string;
    context: string;
    versionDigest: string;
    timestampUtc: string;
    method: string;
    changedInputCheck: string;
    uiAgreement: string;
    negativeControls: string[];
    knownGaps: string[];
    nextReview: string;
    evidenceProvenance: string;
  };
  guidance: Record<string, unknown>;
}

export interface OpenApiOperation {
  operationId: string;
  summary?: string;
  description?: string;
  parameters?: OpenApiParameter[];
  security?: Record<string, string[]>[];
  responses: Record<string, unknown>;
  "x-api-index": ApiIndexContract;
}

export interface OpenApiDocument {
  openapi: string;
  info: { title: string; version: string; description?: string };
  servers?: { url: string; description?: string }[];
  paths: Record<string, Record<string, unknown>>;
  components?: Record<string, unknown>;
  "x-api-index-site"?: Record<string, unknown>;
}

export interface CachedManifestMeta {
  source: string;
  etag: string | null;
  lastSuccessfulCheckUtc: string | null;
  lastAttemptedCheckUtc: string | null;
}

export interface ActiveSiteRecord {
  siteId: string;
  version: string;
  pairDigest: string;
  apiSha256: string;
  skillSha256: string;
  status: "active" | "fixture" | "withdrawn";
  origins: string[];
  effects: string[];
  accountRequirements: string[];
  providerScopes: string[];
  cachedAtUtc: string;
}

export interface ResolvedSitePair {
  siteId: string;
  version: string;
  pairDigest: string;
  status: "active" | "fixture" | "withdrawn";
  pinned: boolean;
  cacheStatus: "fetched" | "revalidated_304" | "cache_hit" | "offline_stale";
  stale: boolean;
  lastSuccessfulCheckUtc: string | null;
  lastAttemptedCheckUtc: string | null;
  manifestVersion: ManifestVersion;
  apiDoc: OpenApiDocument;
  skillMarkdown: string;
  apiPath: string;
  skillPath: string;
}

export interface IndexExecuteResult {
  ok: true;
  siteId: string;
  operationId: string;
  id: string;
  version: string;
  pairDigest: string;
  pinned: boolean;
  cacheStatus: ResolvedSitePair["cacheStatus"];
  stale: boolean;
  lastSuccessfulCheckUtc: string | null;
  lastAttemptedCheckUtc: string | null;
  method: string;
  url: string;
  status: number;
  partial: boolean;
  data: unknown;
}
