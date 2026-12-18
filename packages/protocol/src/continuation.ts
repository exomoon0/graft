// Typed cross-device continuation and action-receipt records shared by the remote task journal,
// the daemon tab-send receipt ledger, HumanRequest previews and remote-view hand-back. These
// shapes reuse the checked-action receipt fields from browser action receipts: an effect,
// optional outcome, verification verdict, document epoch, snapshot delta and retry hint. Live tab
// references point at the owning host's tab/profile/group instead of reconstructing a tab elsewhere.
import { z } from "zod";
import { ExecutionReceiptStatusSchema } from "./execution-status.js";

export const CheckedActionEffectSchema = z.enum([
  "confirmed",
  "opened_tab",
  "unverifiable",
  "suspected_noop",
  "refused",
]);

export const CheckedActionOutcomeSchema = z.enum(["navigated", "changed", "unchanged", "unknown"]);

export const CheckedActionVerificationSchema = z.enum([
  "satisfied",
  "not_observed",
  "unknown",
  "preexisting",
  "not_requested",
]);

/** The postcondition checked by a browser action receipt (visible, hidden, text or URL). */
export const CheckedActionExpectSchema = z
  .object({
    kind: z.enum(["visible", "hidden", "text", "url"]),
    selector: z.string().min(1).max(300).optional(),
    contains: z.string().max(1000).optional(),
    exact: z.boolean().optional(),
  })
  .strict();

/** The compact result returned by `page.actionReceipt` (PR #232); never proof a write is safe to repeat. */
export const CheckedActionReceiptSchema = z
  .object({
    effect: CheckedActionEffectSchema,
    outcome: CheckedActionOutcomeSchema.optional(),
    verification: CheckedActionVerificationSchema,
    delta: z.string().max(4000).optional(),
    documentEpoch: z.number().int().nonnegative().optional(),
    next: z.string().max(500).optional(),
  })
  .strict();

export const ContinuationProfileSchema = z
  .object({
    id: z.string().min(1).max(100),
    name: z.string().min(1).max(80).optional(),
  })
  .strict();

export const ContinuationExpectedSchema = z
  .object({
    url: z.string().max(2048).optional(),
    origin: z.string().max(300).optional(),
    account: z.string().max(200).optional(),
  })
  .strict();

/** A live tab on its owning host. Tab ids are only meaningful on that host and profile. */
export const LiveTabRefSchema = z
  .object({
    host: z.string().min(1).max(120),
    profile: ContinuationProfileSchema,
    tabId: z.number().int().min(0).max(2_147_483_647),
    groupId: z.number().int().nonnegative().optional(),
    groupTitle: z.string().max(120).optional(),
    expected: ContinuationExpectedSchema.optional(),
  })
  .strict();

/** A live tab group on its owning host; its tabs are references, never reconstructed copies. */
export const LiveTabGroupRefSchema = z
  .object({
    host: z.string().min(1).max(120),
    profile: ContinuationProfileSchema,
    groupId: z.number().int().nonnegative(),
    title: z.string().max(120).optional(),
    tabs: z.array(LiveTabRefSchema).max(50),
  })
  .strict();

export const ContinuationStepStatusSchema = z.enum(["verified", "unverified", "outcome-unknown"]);

/** The last step whose postcondition was checked, or the step left uncertain after a disconnect. */
export const ContinuationStepSchema = z
  .object({
    id: z.string().min(1).max(80),
    action: z.enum(["read", "write", "submit"]).optional(),
    idempotent: z.boolean().optional(),
    status: ContinuationStepStatusSchema,
    receipt: CheckedActionReceiptSchema.optional(),
    postcondition: CheckedActionExpectSchema.optional(),
    at: z.string().max(60).optional(),
  })
  .strict();

export const ContinuationUncertainSchema = z
  .object({
    outcome: z.literal("outcome-unknown"),
    stepId: z.string().min(1).max(80),
    reason: z.string().max(300),
    receipt: CheckedActionReceiptSchema.optional(),
    postcondition: CheckedActionExpectSchema.optional(),
    next: z.enum(["inspect_postcondition", "ask_human"]),
    at: z.string().max(60).optional(),
  })
  .strict();

export const RemoteActionRequestSchema = z
  .object({
    stepId: z.string().min(1).max(80),
    kind: z.enum(["open", "write", "submit"]),
    idempotent: z.boolean(),
    postcondition: CheckedActionExpectSchema.optional(),
  })
  .strict();

/** Cross-host continuation state: live references on the owning host plus last verified/uncertain step. */
export const RemoteContinuationSchema = z
  .object({
    version: z.literal(1),
    sourceHost: z.string().min(1).max(120),
    targetHost: z.string().min(1).max(120).optional(),
    profile: ContinuationProfileSchema,
    tabs: z.array(LiveTabRefSchema).max(50),
    groups: z.array(LiveTabGroupRefSchema).max(50).optional(),
    lastVerifiedStep: ContinuationStepSchema.optional(),
    uncertain: ContinuationUncertainSchema.optional(),
  })
  .strict();

export const RemoteTaskPhaseSchema = z.enum([
  "intent",
  "dispatched",
  "result",
  "outcome-unknown",
  "reconciled",
]);
export const RemoteTaskKindSchema = z.enum(["tab.send", "tab.action"]);

/** Durable per-operation state index (separate from the append-only history journal). */
export const RemoteTaskOperationStateSchema = z.enum([
  "prepared",
  "dispatched",
  "confirmed",
  "failed_before_dispatch",
  "outcome_unknown",
  "reconciled",
]);

export const RemoteTaskOperationSchema = z
  .object({
    version: z.literal(1),
    ts: z.string().max(60),
    updatedAt: z.string().max(60),
    taskId: z.string().min(1).max(120),
    kind: RemoteTaskKindSchema,
    remote: z.string().min(1).max(120),
    requestId: z.string().uuid(),
    state: RemoteTaskOperationStateSchema,
    host: z.string().max(120).optional(),
    profile: ContinuationProfileSchema.optional(),
    summary: z
      .record(z.string(), z.union([z.number(), z.boolean(), z.string().max(300)]))
      .optional(),
    error: z.string().max(300).optional(),
    receiptStatus: ExecutionReceiptStatusSchema.optional(),
    actionReceipt: CheckedActionReceiptSchema.optional(),
    lastVerifiedStep: ContinuationStepSchema.optional(),
    uncertain: ContinuationUncertainSchema.optional(),
    liveTabs: z.array(LiveTabRefSchema).max(50).optional(),
    liveGroups: z.array(LiveTabGroupRefSchema).max(50).optional(),
  })
  .strict();

export const RemoteTaskIndexSchema = z
  .object({
    version: z.literal(1),
    operations: z.record(z.string(), RemoteTaskOperationSchema),
  })
  .strict();
/** One line in the owner-only remote task journal (no tokens, URLs, titles or note text). */
export const RemoteTaskJournalEntrySchema = z
  .object({
    version: z.literal(1),
    ts: z.string().max(60),
    taskId: z.string().min(1).max(120),
    kind: RemoteTaskKindSchema,
    phase: RemoteTaskPhaseSchema,
    remote: z.string().min(1).max(120),
    requestId: z.string().uuid(),
    host: z.string().max(120).optional(),
    profile: ContinuationProfileSchema.optional(),
    summary: z
      .record(z.string(), z.union([z.number(), z.boolean(), z.string().max(300)]))
      .optional(),
    error: z.string().max(300).optional(),
    actionReceipt: CheckedActionReceiptSchema.optional(),
    lastVerifiedStep: ContinuationStepSchema.optional(),
    uncertain: ContinuationUncertainSchema.optional(),
    liveTabs: z.array(LiveTabRefSchema).max(50).optional(),
    liveGroups: z.array(LiveTabGroupRefSchema).max(50).optional(),
  })
  .strict();

export type CheckedActionEffect = z.infer<typeof CheckedActionEffectSchema>;
export type CheckedActionOutcome = z.infer<typeof CheckedActionOutcomeSchema>;
export type CheckedActionVerification = z.infer<typeof CheckedActionVerificationSchema>;
export type CheckedActionExpect = z.infer<typeof CheckedActionExpectSchema>;
export type CheckedActionReceipt = z.infer<typeof CheckedActionReceiptSchema>;
export type ContinuationProfile = z.infer<typeof ContinuationProfileSchema>;
export type ContinuationExpected = z.infer<typeof ContinuationExpectedSchema>;
export type LiveTabRef = z.infer<typeof LiveTabRefSchema>;
export type LiveTabGroupRef = z.infer<typeof LiveTabGroupRefSchema>;
export type ContinuationStep = z.infer<typeof ContinuationStepSchema>;
export type ContinuationUncertain = z.infer<typeof ContinuationUncertainSchema>;
export type RemoteActionRequest = z.infer<typeof RemoteActionRequestSchema>;
export type RemoteContinuation = z.infer<typeof RemoteContinuationSchema>;
export type RemoteTaskPhase = z.infer<typeof RemoteTaskPhaseSchema>;
export type RemoteTaskOperationState = z.infer<typeof RemoteTaskOperationStateSchema>;
export type RemoteTaskOperation = z.infer<typeof RemoteTaskOperationSchema>;
export type RemoteTaskIndex = z.infer<typeof RemoteTaskIndexSchema>;
export type RemoteTaskKind = z.infer<typeof RemoteTaskKindSchema>;
export type RemoteTaskJournalEntry = z.infer<typeof RemoteTaskJournalEntrySchema>;

export function liveTabRefFromRequest(request: {
  host?: string | undefined;
  tabId: number;
  profile: { id: string; name?: string | undefined };
  expected?:
    | { url?: string | undefined; origin?: string | undefined; account?: string | undefined }
    | undefined;
  group?: { id: number; title?: string | undefined } | undefined;
}): LiveTabRef | undefined {
  if (!request.host) return undefined;
  return LiveTabRefSchema.parse({
    host: request.host,
    profile: request.profile,
    tabId: request.tabId,
    ...(request.group ? { groupId: request.group.id } : {}),
    ...(request.group?.title ? { groupTitle: request.group.title } : {}),
    ...(request.expected ? { expected: request.expected } : {}),
  });
}

export function liveGroupRefFromRequest(
  request: {
    host?: string | undefined;
    tabId: number;
    profile: { id: string; name?: string | undefined };
    expected?:
      | { url?: string | undefined; origin?: string | undefined; account?: string | undefined }
      | undefined;
    group?: { id: number; title?: string | undefined } | undefined;
  },
  tabs: readonly LiveTabRef[] = [],
): LiveTabGroupRef | undefined {
  if (!request.host || !request.group) return undefined;
  const own = liveTabRefFromRequest(request);
  const listed = tabs.filter((tab) => tab.groupId === request.group?.id);
  if (own && !listed.some((tab) => tab.tabId === own.tabId && tab.profile.id === own.profile.id))
    listed.push(own);
  return LiveTabGroupRefSchema.parse({
    host: request.host,
    profile: request.profile,
    groupId: request.group.id,
    ...(request.group.title ? { title: request.group.title } : {}),
    tabs: listed,
  });
}
