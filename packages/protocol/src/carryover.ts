import { AccountDocumentSchema } from "./account-observation.js";
// Scoped on-demand per-site session carryover protocol: explicit approval-bound ephemeral
// AES-256-GCM envelopes over the authenticated daemon link, and redacted structured receipts.
// No cookie, token or storage value ever appears in these schemas or receipts.
import { z } from "zod";

export const CARRYOVER_OPERATION = "site-carryover" as const;
export const CARRYOVER_MAX_COOKIES = 300;
export const CARRYOVER_MAX_ORIGINS = 16;
export const CARRYOVER_MAX_STORAGE_ENTRIES = 1000;
export const CARRYOVER_MAX_VALUE_CHARS = 16_384;
export const CARRYOVER_MAX_ENVELOPE_BYTES = 1024 * 1024;
export const CARRYOVER_MAX_SESSIONS = 16;
export const CARRYOVER_PREPARE_TTL_MS = 60_000;

export const CarryoverBindingSchema = z
  .object({
    version: z.literal(1),
    operation: z.literal(CARRYOVER_OPERATION),
    /** Owning host name of the destination daemon. */
    host: z.string().min(1).max(120),
    /** Destination browser profile the imported session is scoped to. */
    profile: z.string().min(1).max(120),
    site: z.string().min(1).max(253),
    account: z.string().min(1).max(200),
    /** The approved HumanRequest id this carryover belongs to. */
    requestId: z.string().min(1).max(64),
  })
  .strict();
export type CarryoverBinding = z.infer<typeof CarryoverBindingSchema>;

export const CarryoverEnvelopeSchema = z
  .object({
    version: z.literal(1),
    cipher: z.literal("aes-256-gcm"),
    kdf: z.literal("x25519-hkdf-sha256"),
    /** Base64url raw 32-byte ephemeral X25519 public key of the sender. */
    publicKey: z.string().min(1).max(200),
    iv: z.string().min(1).max(64),
    authTag: z.string().min(1).max(64),
    ciphertext: z
      .string()
      .min(1)
      .max(Math.ceil(CARRYOVER_MAX_ENVELOPE_BYTES * 1.4)),
    createdAt: z.number().int().nonnegative(),
    meta: z
      .object({
        origins: z.number().int().nonnegative(),
        cookies: z.number().int().nonnegative(),
        localStorageEntries: z.number().int().nonnegative(),
        sessionStorageEntries: z.number().int().nonnegative(),
      })
      .strict(),
  })
  .strict();
export type CarryoverEnvelope = z.infer<typeof CarryoverEnvelopeSchema>;

export const CarryoverSummarySchema = z
  .object({
    origins: z.number().int().nonnegative(),
    cookies: z.number().int().nonnegative(),
    localStorageEntries: z.number().int().nonnegative(),
    sessionStorageEntries: z.number().int().nonnegative(),
    skippedCookies: z.number().int().nonnegative().optional(),
    importedCookies: z.number().int().nonnegative().optional(),
  })
  .strict();
export type CarryoverSummary = z.infer<typeof CarryoverSummarySchema>;

export const CarryoverObservedSchema = z
  .object({
    signedIn: z.union([z.boolean(), z.literal("unknown")]),
    document: AccountDocumentSchema.optional(),
    account: z.string().max(200).optional(),
    accounts: z.array(z.string().max(200)).max(20).optional(),
    evidence: z.array(z.string().max(200)).max(20).optional(),
    observedAt: z.string().max(60).optional(),
    challenge: z.string().max(40).optional(),
  })
  .strict();
export type CarryoverObserved = z.infer<typeof CarryoverObservedSchema>;

export const CARRYOVER_FALLBACK_REASONS = [
  "dbsc",
  "cookies-rejected",
  "two-factor",
  "account-mismatch",
  "isolation-unverified",
  "not-signed-in",
  "observation-unknown",
  "no-target-tab",
  "handoff-unavailable",
] as const;
export type CarryoverFallbackReason = (typeof CARRYOVER_FALLBACK_REASONS)[number];

export const CarryoverFallbackSchema = z
  .object({
    kind: z.literal("live-handoff"),
    reason: z.enum(CARRYOVER_FALLBACK_REASONS),
    url: z.string().max(2048).optional(),
    handoffId: z.string().max(80).optional(),
    expiresAt: z.number().int().nonnegative().optional(),
    requestPath: z.string().max(200).optional(),
    detail: z.string().max(500).optional(),
  })
  .strict();
export type CarryoverFallback = z.infer<typeof CarryoverFallbackSchema>;

export const CarryoverOutcomeSchema = z.enum(["verified-signed-in", "fallback"]);
export type CarryoverOutcome = z.infer<typeof CarryoverOutcomeSchema>;

export const CarryoverReceiptSchema = z
  .object({
    version: z.literal(1),
    ok: z.boolean(),
    operation: z.literal(CARRYOVER_OPERATION),
    outcome: CarryoverOutcomeSchema,
    binding: CarryoverBindingSchema,
    summary: CarryoverSummarySchema,
    observed: CarryoverObservedSchema.optional(),
    verifiedAccount: z.string().max(200).optional(),
    requestResolved: z.boolean().optional(),
    fallback: CarryoverFallbackSchema.optional(),
    detail: z.string().max(1000).optional(),
  })
  .strict();
export type CarryoverReceipt = z.infer<typeof CarryoverReceiptSchema>;

export const CarryoverInfoResultSchema = z
  .object({
    /** This daemon's owning host name, used to bind approval grants to the exact hosts. */
    hostName: z.string().min(1).max(120),
    /** Public key this daemon uses to sign single-use carryover approval grants. */
    grantPublicKey: z.string().min(1).max(200),
  })
  .strict();
export type CarryoverInfoResult = z.infer<typeof CarryoverInfoResultSchema>;

export const CarryoverPrepareResultSchema = z
  .object({
    sessionId: z.string().min(1).max(80),
    publicKey: z.string().min(1).max(200),
    binding: CarryoverBindingSchema,
    expiresAt: z.number().int().nonnegative(),
    targetHost: z.string().min(1).max(120),
    profile: z.string().min(1).max(120),
    tabId: z.number().int().nonnegative().max(2_147_483_647).optional(),
    /** Server-minted single-use human approval grant token (present under policy ask). */
    grant: z.string().min(1).max(4096).optional(),
    /** Owning host name of the daemon that issued the grant (the destination daemon). */
    grantIssuer: z.string().min(1).max(120).optional(),
    /** Public key pin for the daemon that issued the grant (fetched over the authenticated link). */
    grantIssuerPublicKey: z.string().min(1).max(200).optional(),
  })
  .strict();
export type CarryoverPrepareResult = z.infer<typeof CarryoverPrepareResultSchema>;

export const CarryoverExportResultSchema = z
  .object({
    publicKey: z.string().min(1).max(200),
    envelope: CarryoverEnvelopeSchema,
    binding: CarryoverBindingSchema,
    summary: CarryoverSummarySchema,
  })
  .strict();
export type CarryoverExportResult = z.infer<typeof CarryoverExportResultSchema>;

export const CoreCarryoverRequestSchema = z
  .object({
    kind: z.literal("core.carryover"),
    requestId: z.string().uuid(),
    action: z.enum(["info", "prepare", "export", "import"]),
    /** HumanRequest id the owner approved. */
    approvalId: z.string().min(1).max(64).optional(),
    /** Legacy caller flags are accepted only so they can be ignored; they never authorize. */
    approve: z.boolean().optional(),
    approved: z.boolean().optional(),
    site: z.string().min(1).max(253).optional(),
    account: z.string().min(1).max(200).optional(),
    profile: z.string().min(1).max(120).optional(),
    sourceHost: z.string().min(1).max(120).optional(),
    sourceProfile: z.string().min(1).max(120).optional(),
    targetProfile: z.string().min(1).max(120).optional(),
    host: z.string().min(1).max(120).optional(),
    /** Server-minted single-use human approval grant token from the approvals flow. */
    grant: z.string().min(1).max(4096).optional(),
    sessionId: z.string().min(1).max(80).optional(),
    publicKey: z.string().min(1).max(200).optional(),
    envelope: CarryoverEnvelopeSchema.optional(),
    binding: CarryoverBindingSchema.optional(),
    tabId: z.number().int().nonnegative().max(2_147_483_647).optional(),
    operation: z.literal(CARRYOVER_OPERATION).optional(),
  })
  .strict();
export type CoreCarryoverRequest = z.infer<typeof CoreCarryoverRequestSchema>;

export const CoreCarryoverResultSchema = z
  .object({
    kind: z.literal("core.carryover.result"),
    requestId: z.string().uuid(),
    ok: z.boolean(),
    action: z.string().max(40).optional(),
    result: z.unknown().optional(),
    error: z.string().max(2000).optional(),
  })
  .strict();
export type CoreCarryoverResult = z.infer<typeof CoreCarryoverResultSchema>;
