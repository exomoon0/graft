import {
  CheckedActionReceiptSchema,
  executionReceiptStatus,
  writeOutcomeOf,
  writeOutcomeReceiptStatus,
  type CheckedActionReceipt,
  type ContinuationStep,
  type ExecutionReceiptStatus,
  type WriteOutcome,
} from "@graft/protocol";

export function errorTextOf(error: unknown): string | undefined {
  if (error === undefined) return undefined;
  return error instanceof Error ? error.message : String(error);
}

function objectOf(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : undefined;
}

export function receiptPartsOf(value: unknown): {
  writeOutcome?: WriteOutcome;
  actionReceipt?: CheckedActionReceipt;
} {
  const object = objectOf(value);
  if (!object) return {};
  const writeOutcome = writeOutcomeOf(object) ?? writeOutcomeOf(object.structuredContent);
  const explicit = object.actionReceipt
    ? CheckedActionReceiptSchema.safeParse(object.actionReceipt)
    : undefined;
  const parsedReceipt = CheckedActionReceiptSchema.safeParse(object);
  const actionReceipt = explicit?.success
    ? explicit.data
    : parsedReceipt.success
      ? parsedReceipt.data
      : undefined;
  return {
    ...(writeOutcome ? { writeOutcome } : {}),
    ...(actionReceipt ? { actionReceipt } : {}),
  };
}

export function receiptStatusOf(
  parts: { writeOutcome?: WriteOutcome; actionReceipt?: unknown },
  ok: boolean,
  errorText?: string,
): ExecutionReceiptStatus {
  const actionStatus =
    parts.actionReceipt === undefined
      ? undefined
      : executionReceiptStatus({
          actionReceipt: parts.actionReceipt,
        });
  if (actionStatus === "outcome_unknown") return actionStatus;
  if (parts.writeOutcome) return writeOutcomeReceiptStatus(parts.writeOutcome);
  return executionReceiptStatus({
    ok,
    ...(errorText ? { error: errorText } : {}),
    ...(parts.actionReceipt ? { actionReceipt: parts.actionReceipt } : {}),
  });
}

export function checkedStepStatus(
  status: ContinuationStep["status"],
  receipt: CheckedActionReceipt | undefined,
): ContinuationStep["status"] {
  return status === "verified" &&
    receipt &&
    executionReceiptStatus({ actionReceipt: receipt }) !== "verified"
    ? "outcome-unknown"
    : status;
}

/** A claimed last verified step cannot override an unobserved checked receipt. */
export function journalEvidenceStatus(input: {
  actionReceipt?: unknown;
  lastVerifiedStep?: ContinuationStep;
  uncertain?: unknown;
}): ExecutionReceiptStatus | undefined {
  const actionReceipt = input.actionReceipt ?? input.lastVerifiedStep?.receipt;
  if (actionReceipt === undefined && input.uncertain === undefined) return undefined;
  return executionReceiptStatus({ actionReceipt, uncertain: input.uncertain });
}
