// What a hand-off is for. A sign-in or a bot check is the site in the way; a cliff edge is the
// agent stopping on purpose at something that commits the user to a real-world outcome (pay, send,
// submit, delete) and waiting for their go-ahead. The cursor and the chat show the two
// differently, so the agent says which one it is. Both are optional: a bare bu.handoff(message)
// is exactly what it always was.
import { orderMeta, type CheckoutOrder } from "./order.js";

export const HANDOFF_KINDS = ["auth", "captcha", "cliff-edge"] as const;
export type HandoffKind = (typeof HANDOFF_KINDS)[number];

export interface HandoffMeta {
  kind?: HandoffKind;
  /** The commitment in words, for the confirm button: "Pay $42.10", "Send", "Delete 3 files". */
  actionLabel?: string;
  /** Structured checkout summary shown on /approvals and re-checked before later steps commit. */
  order?: CheckoutOrder;
  /** Auth handoffs: the exact account the destination/profile must show on handback. */
  expectedAccount?: string;
  /** Destructive handoffs: the observable confirmation (text/URL) that proves it finished. */
  confirmation?: string;
  /** Explicit choices the user picks between instead of typing; the answer comes back as one of these. */
  choices?: string[];
}

/** A hand-off answer that names one of the request's explicit choices. */
export interface HandoffChoice {
  choice: string;
}

const MAX_ACTION_LABEL = 40;
const MAX_EXPECTED_ACCOUNT = 200;
const MAX_CONFIRMATION = 300;
const MAX_CHOICES = 12;
const MAX_CHOICE_LENGTH = 120;

/** Cleans explicit hand-off choices: trimmed, de-duplicated, bounded and order-preserving. */
export function handoffChoices(raw: unknown): string[] | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw))
    throw new Error("INVALID_INPUT: handoff choices must be an array of strings");
  const choices: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const text = item.replace(/\s+/g, " ").trim().slice(0, MAX_CHOICE_LENGTH);
    if (!text || choices.includes(text)) continue;
    choices.push(text);
    if (choices.length >= MAX_CHOICES) break;
  }
  return choices.length ? choices : undefined;
}

/**
 * The kind and action label from a hand-off request, cleaned. An unknown kind is refused so a
 * typo does not quietly turn a go-ahead into an ordinary hand-off.
 */
export function handoffMeta(input: {
  kind?: unknown;
  actionLabel?: unknown;
  order?: unknown;
  expectedAccount?: unknown;
  confirmation?: unknown;
  choices?: unknown;
}): HandoffMeta {
  const meta: HandoffMeta = {};
  if (input.kind !== undefined && input.kind !== null) {
    if (!HANDOFF_KINDS.includes(input.kind as HandoffKind))
      throw new Error(
        `INVALID_INPUT: bu.handoff kind must be one of ${HANDOFF_KINDS.join(", ")}, not ${JSON.stringify(input.kind)}`,
      );
    meta.kind = input.kind as HandoffKind;
  }
  const label = typeof input.actionLabel === "string" ? input.actionLabel.trim() : "";
  if (label) meta.actionLabel = label.slice(0, MAX_ACTION_LABEL);
  const order = orderMeta(input.order);
  if (order) meta.order = order;
  const expectedAccount =
    typeof input.expectedAccount === "string" ? input.expectedAccount.trim() : "";
  if (expectedAccount) meta.expectedAccount = expectedAccount.slice(0, MAX_EXPECTED_ACCOUNT);
  const confirmation = typeof input.confirmation === "string" ? input.confirmation.trim() : "";
  if (confirmation) meta.confirmation = confirmation.slice(0, MAX_CONFIRMATION);
  const choices = handoffChoices(input.choices);
  if (choices) meta.choices = choices;
  return meta;
}
