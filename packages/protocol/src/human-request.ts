// One typed cross-device human request: a login, captcha, approval or plain hand-off that pauses
// one tab for one browser profile. The same id is used by the approvals inbox/NDJSON stream,
// attention entries, MCP handoff events and one-tap remote-view links, so every surface names
// the same request. Previews and events carry only redacted fields; no cookie or token is here.
import { z } from "zod";

export const HUMAN_REQUEST_ID = /^[A-Za-z0-9_-]{1,64}$/;

export const HumanRequestProfileSchema = z
  .object({
    id: z.string().min(1).max(100),
    name: z.string().min(1).max(80).optional(),
  })
  .strict();

export const HumanRequestExpectedSchema = z
  .object({
    url: z.string().max(2048).optional(),
    origin: z.string().max(300).optional(),
    account: z.string().max(200).optional(),
    /** Observable confirmation text/signal for a destructive (cliff-edge) request. */
    confirmation: z.string().max(300).optional(),
  })
  .strict();

/** The canonical actions shared by CLI, MCP and the approvals/remote-view surfaces. */
export const HUMAN_REQUEST_ACTIONS = [
  "open",
  "takeover",
  "handback",
  "approve",
  "deny",
  "check",
] as const;
export type HumanRequestAction = (typeof HUMAN_REQUEST_ACTIONS)[number];

/** Shareable evidence from a browser cell, not an approval or resumption authority. */
export const HandoffCheckpointSchema = z
  .object({
    kind: z.enum(["auth", "captcha", "checkpoint", "stop-before-write", "stop-before-payment"]),
    decision: z.enum(["unknown", "handed-back", "cancelled", "choice-recorded"]),
    at: z.number().int().nonnegative().optional(),
  })
  .strict();

export type HandoffCheckpoint = z.infer<typeof HandoffCheckpointSchema>;

export const HumanRequestStateSchema = z.enum([
  "waiting",
  "opened",
  "resolved",
  "cancelled",
  "expired",
]);

/** The live tab group on the owning host, when the waiting tab belongs to one. */
export const HumanRequestGroupSchema = z
  .object({
    id: z.number().int().nonnegative(),
    title: z.string().min(1).max(120).optional(),
  })
  .strict();

export const HumanRequestSchema = z
  .object({
    version: z.literal(1),
    id: z.string().regex(HUMAN_REQUEST_ID),
    state: HumanRequestStateSchema,
    kind: z.string().min(1).max(40),
    message: z.string().max(500),
    site: z.string().max(253),
    url: z.string().max(2048),
    since: z.string().max(60),
    tabId: z.number().int().min(0).max(2_147_483_647),
    profile: HumanRequestProfileSchema,
    /** Owning host name: another host refuses to drive this live tab. */
    host: z.string().min(1).max(120).optional(),
    group: HumanRequestGroupSchema.optional(),
    expected: HumanRequestExpectedSchema.optional(),
    /** What the user is approving on a cliff-edge request ("Pay $42.10", "Delete 3 files"). */
    actionLabel: z.string().max(80).optional(),
    expiresAt: z.string().max(60).optional(),
    previewPath: z.string().max(200).optional(),
  })
  .strict();

export type HumanRequest = z.infer<typeof HumanRequestSchema>;
export type HumanRequestState = z.infer<typeof HumanRequestStateSchema>;
export type HumanRequestExpected = z.infer<typeof HumanRequestExpectedSchema>;
export type HumanRequestProfile = z.infer<typeof HumanRequestProfileSchema>;
export type HumanRequestGroup = z.infer<typeof HumanRequestGroupSchema>;
