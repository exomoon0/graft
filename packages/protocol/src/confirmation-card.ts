import { assertNoSealedSecrets, scrubSecrets } from "./secret-scrub.js";

// The irreversible-action confirmation card: the fail-closed gate shown before a call that
// cannot be taken back (paying, ordering, sending, submitting, deleting and the other
// `irreversible` effects the catalog already classifies). The card's own channel is the
// existing ask/confirm surface — MCP tasks `input_required {kind: "confirm"}` today, the
// same shape the in-page pill's ask uses — so this module only decides whether a card is
// needed, what it safely says, and what happens on cancel or timeout. No confirm means no
// execution, and the timeout default is Cancel.
//
// The card is never a bypass. Payloads the standing policy already prohibits (sealed-secret
// handles and raw credentials, refused by assertNoSealedSecrets on egress paths) stay
// prohibited: the gate refuses them outright instead of asking. Callers keep their other
// gates (blocked sites, restriction notices) exactly as they are; this gate only ever adds
// a question, never removes one.

export const CONFIRMATION_TIMEOUT_MS = 300_000;
/** Bounded masked payload shown on the card, so a huge argument cannot flood the prompt. */
const MAX_SUMMARY = 500;

const IRREVERSIBLE_WORDS = /\b(payment|checkout|delete[- ]account|send|submit)\b/i;
const DESTROYS_WORDS = /\b(delete|remove|cancel|destroy|revoke|unsubscribe)\b/i;
const READ_WORDS = /^(get|list|read|search|fetch|find|show)/i;
const EFFECTS = new Set(["read", "write", "irreversible"]);

export type ConfirmationEffect = "read" | "write" | "irreversible";

export interface ConfirmationCardRequest {
  /** Tool or operation name, as the user would recognise it. */
  action: string;
  /** What it acts on: a site, tab, file or record, when known. */
  target?: string;
  /** Catalog effect when the caller has one; otherwise inferred from the name. */
  effect?: unknown;
  payload?: unknown;
}

export interface ConfirmationCard {
  kind: "confirm-card";
  action: string;
  target: string | null;
  effect: ConfirmationEffect;
  payloadSummary: string;
  confirmLabel: "Confirm";
  cancelLabel: "Cancel";
  timeoutMs: number;
  /** What happens when nobody answers: always cancel (fail-closed). */
  defaultAction: "cancel";
  message: string;
}

export class ConfirmationCancelledError extends Error {
  readonly code = "USER_CANCELLED" as const;
  constructor(message: string) {
    super(message);
    this.name = "ConfirmationCancelledError";
  }
}

export class ConfirmationProhibitedError extends Error {
  readonly code = "CONFIRMATION_PROHIBITED" as const;
  constructor(message: string) {
    super(message);
    this.name = "ConfirmationProhibitedError";
  }
}

/**
 * The card's effect for an action. An explicit catalog effect always wins; otherwise the
 * conservative inference the catalog uses (irreversible words, then destructive names, read
 * verbs first so getCancelledOrders stays a read).
 */
export function confirmationEffect(input: {
  effect?: unknown;
  action?: string;
  text?: string;
}): ConfirmationEffect {
  if (typeof input.effect === "string" && EFFECTS.has(input.effect))
    return input.effect as ConfirmationEffect;
  const action = input.action ?? "";
  if (READ_WORDS.test(action.trim())) return "read";
  const text = `${action} ${input.text ?? ""}`;
  // CamelCase names (sendMessage) only become words after splitting, so test both forms.
  if (IRREVERSIBLE_WORDS.test(text) || IRREVERSIBLE_WORDS.test(words(text))) return "irreversible";
  if (DESTROYS_WORDS.test(words(action))) return "irreversible";
  return "write";
}

function words(text: string): string {
  return text.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/[^A-Za-z0-9]+/g, " ");
}

export function requiresConfirmation(input: {
  effect?: unknown;
  action?: string;
  text?: string;
}): boolean {
  return confirmationEffect(input) === "irreversible";
}

/**
 * Why this payload must never reach a card at all, or null when it may be shown (masked).
 * Sealed-secret handles and raw bearer/JWT credentials are prohibited by the existing
 * SECRET_EGRESS policy; confirming them away would make the card a bypass of that policy.
 */
export function confirmationProhibited(payload: unknown): string | null {
  if (exceedsSecretScanDepth(payload))
    return (
      "SECRET_EGRESS: the confirmation card payload is nested too deeply to verify " +
      "for sealed secrets or raw credentials."
    );
  try {
    assertNoSealedSecrets(payload, "the confirmation card");
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

/**
 * True when some leaf sits deeper than assertNoSealedSecrets scans (its depth accounting
 * stops past 40, keys and values alike). Such a payload cannot be verified, so the card
 * refuses it instead of waving it through unseen. Iterative and hard-stopped, so a cyclic
 * value ends here too.
 */
function exceedsSecretScanDepth(payload: unknown): boolean {
  const stack: Array<[unknown, number]> = [[payload, 0]];
  while (stack.length) {
    const [value, depth] = stack.pop() as [unknown, number];
    if (typeof value === "string") {
      if (depth > 40) return true;
      continue;
    }
    if (!value || typeof value !== "object") continue;
    if (depth > 40) return true;
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      stack.push([item, depth + 1], [key, depth + 1]);
    }
  }
  return false;
}

// The five token shapes masked since #146 (browser engine token-patterns.ts), applied here
// on top of scrubSecrets so hf_ and xai- shapes scrubSecrets does not cover are masked too.
const TOKEN_SHAPES: readonly RegExp[] = [
  /\bhf_[A-Za-z0-9]{15,}\b/g,
  /\bsk-[A-Za-z0-9_-]{15,}\b/g,
  /\bghp_[A-Za-z0-9]{20,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\bxai-[A-Za-z0-9]{15,}\b/g,
];

/** Deep-masks token shapes in every string of a value, keys included. */
export function maskConfirmationPayload<T>(value: T, depth = 0): T {
  if (typeof value === "string") {
    let out: string = value;
    for (const pattern of TOKEN_SHAPES) out = out.replace(pattern, "[redacted]");
    return out as unknown as T;
  }
  if (!value || typeof value !== "object") return value;
  // Past the depth cap the subtree is replaced, never returned raw: returning it unseen
  // would leak token shapes nested deeper than the cap into the card summary.
  if (depth > 20) return "[truncated]" as T;
  if (Array.isArray(value))
    return value.map((item) => maskConfirmationPayload(item, depth + 1)) as T;
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>))
    out[maskConfirmationPayload(key, depth + 1)] = maskConfirmationPayload(item, depth + 1);
  return out as T;
}

/** The masked, bounded payload summary a card may show. Secret-named keys lose their values. */
export function confirmationPayloadSummary(payload: unknown): string {
  if (payload === undefined) return "(no payload)";
  const masked = maskConfirmationPayload(scrubSecrets(payload));
  const text = typeof masked === "string" ? masked : (JSON.stringify(masked) ?? String(masked));
  return text.length > MAX_SUMMARY ? `${text.slice(0, MAX_SUMMARY)}…` : text;
}

export function buildConfirmationCard(
  request: ConfirmationCardRequest,
  options: { timeoutMs?: number | undefined } = {},
): ConfirmationCard {
  const timeoutMs = boundedTimeout(options.timeoutMs);
  const effect = confirmationEffect(request);
  const target = request.target?.trim() ? request.target.trim() : null;
  const payloadSummary = confirmationPayloadSummary(request.payload);
  const message =
    `${request.action} is irreversible and cannot be undone.` +
    (target ? ` Target: ${target}.` : "") +
    ` Payload: ${payloadSummary}` +
    ` Confirm to run it, or cancel. Nothing runs without confirmation;` +
    ` without an answer within ${timeoutMs} ms this defaults to Cancel.`;
  return {
    kind: "confirm-card",
    action: request.action,
    target,
    effect,
    payloadSummary,
    confirmLabel: "Confirm",
    cancelLabel: "Cancel",
    timeoutMs,
    defaultAction: "cancel",
    message,
  };
}

/** The ask channel: the existing confirm surface (MCP tasks input_required, the pill ask). */
export type AskForConfirmation = (
  card: ConfirmationCard,
) => Promise<{ confirm?: unknown; confirmed?: unknown } | boolean | unknown>;

export interface RunWithConfirmationOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
}

/**
 * Runs `execute` behind the card when the action is irreversible, and directly otherwise
 * (a reversible action never gets a card: no prompt fatigue). Cancellation and timeout are
 * fail-closed and throw ConfirmationCancelledError, so the caller can report a clear
 * user-cancelled result and the model can act on it. Prohibited payloads throw
 * ConfirmationProhibitedError before anything is asked or run.
 */
export async function runWithConfirmation<T>(
  request: ConfirmationCardRequest,
  ask: AskForConfirmation,
  execute: () => Promise<T> | T,
  options: RunWithConfirmationOptions = {},
): Promise<T> {
  if (!requiresConfirmation(request)) return execute();
  const prohibited = confirmationProhibited(request.payload);
  if (prohibited)
    throw new ConfirmationProhibitedError(
      `CONFIRMATION_PROHIBITED: ${request.action} was not run and cannot be confirmed away. ${prohibited}`,
    );
  const card = buildConfirmationCard(request, { timeoutMs: options.timeoutMs });
  const answer = await askWithTimeout(card, ask, options);
  if (!isConfirmed(answer))
    throw new ConfirmationCancelledError(
      `USER_CANCELLED: the confirmation card for ${request.action} was cancelled; nothing was run.`,
    );
  return execute();
}

function cancelled(card: ConfirmationCard): ConfirmationCancelledError {
  return new ConfirmationCancelledError(
    `USER_CANCELLED: the confirmation card for ${card.action} was cancelled; nothing was run.`,
  );
}

async function askWithTimeout(
  card: ConfirmationCard,
  ask: AskForConfirmation,
  options: RunWithConfirmationOptions,
): Promise<unknown> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const racers: Promise<unknown>[] = [
    Promise.resolve().then(() => ask(card)),
    new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        reject(
          new ConfirmationCancelledError(
            `USER_CANCELLED: the confirmation card for ${card.action} timed out after ` +
              `${card.timeoutMs} ms with no answer, so it defaulted to Cancel; nothing was run.`,
          ),
        );
      }, card.timeoutMs);
    }),
  ];
  if (options.signal) {
    const signal = options.signal;
    racers.push(
      new Promise<never>((_resolve, reject) => {
        if (signal.aborted) reject(cancelled(card));
        else signal.addEventListener("abort", () => reject(cancelled(card)), { once: true });
      }),
    );
  }
  try {
    return await Promise.race(racers);
  } catch (error) {
    if (error instanceof ConfirmationCancelledError) throw error;
    // An ask channel that fails or aborts is fail-closed too: no answer, no execution.
    throw new ConfirmationCancelledError(
      `USER_CANCELLED: the confirmation card for ${card.action} could not be answered ` +
        `(${error instanceof Error ? error.message : String(error)}); nothing was run.`,
    );
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function isConfirmed(answer: unknown): boolean {
  if (answer === true) return true;
  if (!answer || typeof answer !== "object") return false;
  const record = answer as { confirm?: unknown; confirmed?: unknown };
  return record.confirm === true || record.confirmed === true;
}

function boundedTimeout(value: number | undefined): number {
  if (value === undefined) return CONFIRMATION_TIMEOUT_MS;
  if (!Number.isFinite(value) || value < 1) return CONFIRMATION_TIMEOUT_MS;
  return Math.floor(value);
}
