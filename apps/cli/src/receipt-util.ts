import {
  CheckedActionReceiptSchema,
  executionReceiptStatus,
  writeOutcomeOf,
  writeOutcomeReceiptStatus,
  type CheckedActionReceipt,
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
  if (parts.writeOutcome) return writeOutcomeReceiptStatus(parts.writeOutcome);
  return executionReceiptStatus({
    ok,
    ...(errorText ? { error: errorText } : {}),
    ...(parts.actionReceipt ? { actionReceipt: parts.actionReceipt } : {}),
  });
}
