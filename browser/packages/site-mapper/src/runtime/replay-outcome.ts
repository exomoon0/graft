// Standardized machine-readable replay outcome codes for `graft call` and `siteMapper.call`.
// Callers can branch deterministically on `replayCode` without parsing prose, and blind write
// retries are explicitly refused on `outcome_unknown` and `write_applied`.

import {
  DoorGate,
  OUTCOME_CODES,
  attachOutcomeCode,
  classifyRefusalMessage,
  isOutcomeCode,
  type Door,
  type DoorClearance,
  type DoorStorage,
  type OutcomeCode,
  type RefusalDetail,
  type RefusalOutcome,
} from "@browserkit/protocol";
import type { WriteVerdict } from "../write-outcome.js";
import { HttpError, SignedOut, SoftError } from "./errors.js";

export {
  DoorGate,
  OUTCOME_CODES,
  attachOutcomeCode,
  classifyRefusalMessage,
  isOutcomeCode,
  type Door,
  type DoorClearance,
  type DoorStorage,
  type OutcomeCode,
  type RefusalDetail,
  type RefusalOutcome,
};

export const REPLAY_OUTCOME_CODES = [
  "session_required",
  "auth_expired",
  "drifted",
  "request_signed",
  "address_refused",
  "outcome_unknown",
  "write_applied",
] as const;

export type ReplayOutcomeCode = (typeof REPLAY_OUTCOME_CODES)[number];

const REPLAY_CODE_SET: ReadonlySet<string> = new Set(REPLAY_OUTCOME_CODES);

export function isReplayOutcomeCode(value: unknown): value is ReplayOutcomeCode {
  return typeof value === "string" && REPLAY_CODE_SET.has(value);
}

export interface ReplayOutcomeContext {
  /** Whether a saved session/cookies were available for this call. */
  hasSession?: boolean;
  /** Whether response shape drift was detected. */
  drifted?: boolean;
  /** Whether the operation uses signed/sealed request headers or query params. */
  isSigned?: boolean;
}

function isAddressRefusedMessage(message: string): boolean {
  return /PRIVATE_NETWORK:|address_refused|pinned address|loopback|instance-metadata|169\.254\.169\.254/i.test(
    message,
  );
}

function isLoginWallReason(reason: string): boolean {
  return /sign-?in|log-?in|password/i.test(reason);
}

function authReplayCode(context: ReplayOutcomeContext): ReplayOutcomeCode {
  if (context.isSigned) return "request_signed";
  return context.hasSession === false ? "session_required" : "auth_expired";
}

function explicitReplayCode(error: unknown): ReplayOutcomeCode | undefined {
  if (!error || typeof error !== "object") return undefined;
  const record = error as { replayCode?: unknown; code?: unknown };
  if (isReplayOutcomeCode(record.replayCode)) return record.replayCode;
  if (isReplayOutcomeCode(record.code)) return record.code;
  return undefined;
}

function messageReplayCode(error: unknown): ReplayOutcomeCode | undefined {
  const message = error instanceof Error ? error.message : String(error);
  if (isAddressRefusedMessage(message)) return "address_refused";
  if (/request_signed/i.test(message)) return "request_signed";
  return undefined;
}

/** Classify a replay error into a standardized machine-readable outcome code. */
export function classifyReplayError(
  error: unknown,
  context: ReplayOutcomeContext = {},
): ReplayOutcomeCode | undefined {
  const byMessage = messageReplayCode(error);
  if (byMessage) return byMessage;
  if (context.drifted) return "drifted";
  if (error instanceof SignedOut) return authReplayCode(context);
  if (error instanceof SoftError) {
    return isLoginWallReason(error.reason) ? authReplayCode(context) : "drifted";
  }
  const explicit = explicitReplayCode(error);
  if (explicit) return explicit;
  if (
    error instanceof HttpError &&
    (error.response.status === 401 || error.response.status === 403)
  ) {
    return authReplayCode(context);
  }
  return undefined;
}

/** Build context flags from a mapped operation/session and attach `replayCode` to `error`. */
export function annotateCallError(
  error: unknown,
  operation: {
    signing?: { headers?: readonly string[]; query?: readonly string[] };
    params?: readonly { derived?: string }[];
  },
  hasSession: boolean,
): void {
  const isSigned = Boolean(
    operation.signing?.headers?.length ||
    operation.signing?.query?.length ||
    operation.params?.some((p) => p.derived === "session"),
  );
  const code = classifyReplayError(error, { hasSession, isSigned });
  if (code) attachReplayCode(error, code);
}

/** Await a mapped read call, annotating thrown errors with their standardized `replayCode`. */
export function withReplayOutcome<T>(
  promise: Promise<T>,
  operation: {
    signing?: { headers?: readonly string[]; query?: readonly string[] };
    params?: readonly { derived?: string }[];
  },
  hasSession: boolean,
): Promise<T> {
  return promise.catch((error) => {
    annotateCallError(error, operation, hasSession);
    throw error;
  });
}

/** Map a write verification verdict to a standardized replay outcome code. */
export function replayOutcomeFromWriteVerdict(
  verdict: WriteVerdict,
): ReplayOutcomeCode | undefined {
  if (verdict === "done") return "write_applied";
  if (verdict === "unknown") return "outcome_unknown";
  return undefined;
}

/** Returns false when blind write retries must be refused (`outcome_unknown`, `write_applied`). */
export function canRetryWrite(code: ReplayOutcomeCode | undefined): boolean {
  return code !== "outcome_unknown" && code !== "write_applied";
}

/** Throws if a caller attempts a blind write retry after `outcome_unknown` or `write_applied`. */
export function assertWriteRetryAllowed(
  code: ReplayOutcomeCode | undefined,
  operationId?: string,
): void {
  if (canRetryWrite(code)) return;
  const target = operationId ? `${operationId} ` : "";
  const err = new Error(
    `Refusing blind write retry: ${target}ended with ${code}; read the site back before retrying.`,
  ) as Error & { replayCode: ReplayOutcomeCode; code: ReplayOutcomeCode };
  err.replayCode = code as ReplayOutcomeCode;
  err.code = code as ReplayOutcomeCode;
  throw err;
}

/** Classify any replay or browser/policy refusal error into the unified closed OutcomeCode enum. */
export function classifyOutcomeError(
  error: unknown,
  context: ReplayOutcomeContext = {},
): OutcomeCode | undefined {
  const replay = classifyReplayError(error, context);
  if (replay) return replay;
  if (error && typeof error === "object") {
    const record = error as { code?: unknown; replayCode?: unknown };
    if (isOutcomeCode(record.code)) return record.code;
    if (isOutcomeCode(record.replayCode)) return record.replayCode;
  }
  const message = error instanceof Error ? error.message : String(error);
  return classifyRefusalMessage(message);
}

/** Attach `replayCode` to an error instance without altering its class or original message. */
export function attachReplayCode<T>(error: T, code: ReplayOutcomeCode | undefined): T {
  if (!code || !error || typeof error !== "object") return error;
  Object.defineProperty(error, "replayCode", {
    value: code,
    enumerable: true,
    configurable: true,
    writable: true,
  });
  return error;
}
