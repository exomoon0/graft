// Up-front write and fixed-input contract hints plus batch write refusal guards.
// Surfaces write requirements on domain entry so callers avoid blind multi-turn write refusals.

export interface OperationContractSummary {
  name: string;
  effect?: "read" | "write" | string;
  fixedInputs?: Record<string, unknown>;
  requiresReadBack?: boolean;
  readBackAbility?: string;
}

export interface WriteContractHint {
  name: string;
  effect: "write";
  fixedInputs: Record<string, unknown>;
  requiresReadBack: boolean;
  readBackAbility?: string;
}

/** Project write operations with their fixed inputs and read-back expectations up front. */
export function extractWriteContractHints(
  operations: readonly OperationContractSummary[],
): WriteContractHint[] {
  const hints: WriteContractHint[] = [];
  for (const op of operations) {
    if (op.effect !== "write") continue;
    hints.push({
      name: op.name,
      effect: "write",
      fixedInputs: op.fixedInputs ? { ...op.fixedInputs } : {},
      requiresReadBack: Boolean(op.requiresReadBack || op.readBackAbility),
      ...(op.readBackAbility ? { readBackAbility: op.readBackAbility } : {}),
    });
  }
  return hints;
}

export interface BatchWriteRefusal {
  refused: true;
  code: "batch_write_refused";
  blockedOperations: string[];
  message: string;
}

/**
 * Refuse a batch execution request containing any write operation unless the caller
 * explicitly sets `allowWrites: true`. Returns undefined when the batch is safe to proceed.
 */
export function checkBatchWriteRefusal(
  operations: readonly Pick<OperationContractSummary, "name" | "effect">[],
  options: { allowWrites?: boolean } = {},
): BatchWriteRefusal | undefined {
  if (options.allowWrites === true) return undefined;
  const blocked = operations.filter((op) => op.effect === "write").map((op) => op.name);
  if (!blocked.length) return undefined;
  return {
    refused: true,
    code: "batch_write_refused",
    blockedOperations: blocked,
    message: `batch_write_refused: batch includes write operation(s) (${blocked.join(", ")}); run individually or pass allowWrites: true`,
  };
}
