// Explicit Verified / Failed / Outcome unknown receipts and the formal receipt-coverage matrix
// shared by CLI, SDK, MCP and watchers. A receipt never claims more than its surface can prove:
// durable_boundary means a persisted per-operation state index plus an at-most-once receipt
// ledger; checked_receipt means the operation returns a checked action/write verdict;
// structured_outcome means only a structured success/error result without a durable ledger.
import { z } from "zod";
import {
  CheckedActionReceiptSchema,
  type CheckedActionReceipt,
  ContinuationStepSchema,
  ContinuationUncertainSchema,
} from "./continuation.js";
import {
  ExecutionReceiptStatusSchema,
  ExecutionSurfaceSchema,
  ReceiptGuaranteeSchema,
  type ExecutionReceiptStatus,
  type ExecutionSurface,
  type ReceiptGuarantee,
} from "./execution-status.js";
import type { WriteOutcome } from "./write-outcome.js";

export {
  ExecutionReceiptStatusSchema,
  ExecutionSurfaceSchema,
  ReceiptGuaranteeSchema,
  type ExecutionReceiptStatus,
  type ExecutionSurface,
  type ReceiptGuarantee,
};

export const ExecutionReceiptSchema = z
  .object({
    version: z.literal(1),
    executionId: z.string().min(1).max(120),
    operation: z.string().min(1).max(80),
    surface: ExecutionSurfaceSchema,
    status: ExecutionReceiptStatusSchema,
    guarantee: ReceiptGuaranteeSchema,
    at: z.string().max(60),
    reason: z.string().max(300).optional(),
    next: z.string().max(300).optional(),
    actionReceipt: CheckedActionReceiptSchema.optional(),
    lastVerifiedStep: ContinuationStepSchema.optional(),
    uncertain: ContinuationUncertainSchema.optional(),
  })
  .strict();

export type ExecutionReceipt = z.infer<typeof ExecutionReceiptSchema>;

/** Maps a checked browser-action receipt plus the operation verdict to one receipt status. */
export function executionReceiptStatus(input: {
  ok?: boolean;
  error?: string;
  uncertain?: unknown;
  actionReceipt?: unknown;
}): ExecutionReceiptStatus {
  if (input.uncertain !== undefined) return "outcome_unknown";
  if (input.error && /OUTCOME_UNKNOWN|TIMEOUT|disconnect|may or may not/i.test(input.error))
    return "outcome_unknown";
  const parsed = CheckedActionReceiptSchema.safeParse(input.actionReceipt);
  if (parsed.success) return checkedStatus(parsed.data);
  if (input.actionReceipt !== undefined) return "outcome_unknown";
  if (input.ok === true) return "verified";
  if (input.error) return "failed";
  return "outcome_unknown";
}

function checkedStatus(receipt: CheckedActionReceipt): ExecutionReceiptStatus {
  if (receipt.effect === "refused" || receipt.effect === "suspected_noop") return "failed";
  if (receipt.effect === "unverifiable" || receipt.verification === "not_observed")
    return "outcome_unknown";
  return receipt.effect === "confirmed" || receipt.verification === "satisfied"
    ? "verified"
    : "outcome_unknown";
}

/** Maps a writeOutcome contract (site-to-api / MCP) to the shared receipt status. */
export function writeOutcomeReceiptStatus(
  outcome: WriteOutcome | undefined,
): ExecutionReceiptStatus {
  if (!outcome) return "outcome_unknown";
  if (outcome.writeStatus === "applied") return "verified";
  if (outcome.writeStatus === "not_applied" || outcome.writeStatus === "not_attempted")
    return "failed";
  return "outcome_unknown";
}

/** Maps a watcher run state to the shared receipt status. */
export function watcherReceiptStatus(state: string): ExecutionReceiptStatus {
  if (state === "completed") return "verified";
  if (state === "uncertain") return "outcome_unknown";
  return "failed";
}

function receiptStatusWithEvidence(
  input: Parameters<typeof executionReceiptStatus>[0] & { status?: ExecutionReceiptStatus },
): ExecutionReceiptStatus {
  const reduced = executionReceiptStatus(input);
  return input.status === "verified" &&
    reduced !== "verified" &&
    (input.actionReceipt !== undefined || input.uncertain !== undefined)
    ? reduced
    : (input.status ?? reduced);
}

export function buildExecutionReceipt(input: {
  executionId: string;
  operation: string;
  surface: ExecutionSurface;
  guarantee?: ReceiptGuarantee;
  ok?: boolean;
  status?: ExecutionReceiptStatus;
  error?: string;
  reason?: string;
  next?: string;
  actionReceipt?: unknown;
  lastVerifiedStep?: unknown;
  uncertain?: unknown;
  at?: string;
}): ExecutionReceipt {
  const status = receiptStatusWithEvidence(input);
  const actionReceipt = CheckedActionReceiptSchema.safeParse(input.actionReceipt);
  const lastVerifiedStep = ContinuationStepSchema.safeParse(input.lastVerifiedStep);
  const uncertain = ContinuationUncertainSchema.safeParse(input.uncertain);
  const reason = input.reason ?? input.error;
  return ExecutionReceiptSchema.parse({
    version: 1,
    executionId: input.executionId,
    operation: input.operation,
    surface: input.surface,
    status,
    guarantee: input.guarantee ?? receiptGuaranteeFor(input.surface, input.operation),
    at: input.at ?? new Date().toISOString(),
    ...(reason ? { reason: reason.slice(0, 300) } : {}),
    ...(input.next ? { next: input.next.slice(0, 300) } : {}),
    ...(actionReceipt.success ? { actionReceipt: actionReceipt.data } : {}),
    ...(lastVerifiedStep.success ? { lastVerifiedStep: lastVerifiedStep.data } : {}),
    ...(uncertain.success ? { uncertain: uncertain.data } : {}),
  });
}

export interface SurfaceReceiptCoverage {
  guarantee: ReceiptGuarantee;
  statuses: readonly ExecutionReceiptStatus[];
  notes: string;
}

export interface ReceiptCoverageRow {
  operation: string;
  description: string;
  consequential: boolean;
  surfaces: Record<ExecutionSurface, SurfaceReceiptCoverage>;
}

const ALL: readonly ExecutionReceiptStatus[] = ["verified", "failed", "outcome_unknown"];
const NONE: SurfaceReceiptCoverage = {
  guarantee: "not_exposed",
  statuses: [],
  notes: "Not exposed on this surface; callers use another surface for this operation.",
};

/**
 * The formal receipt coverage matrix. Every consequential operation names exactly what each
 * surface can prove; a surface with no coverage says not_exposed instead of implying a receipt.
 */
export const RECEIPT_COVERAGE_MATRIX: readonly ReceiptCoverageRow[] = [
  {
    operation: "tab.send",
    description: "Remote tab/group handoff to another Graft browser (checked consequential write).",
    consequential: true,
    surfaces: {
      cli: {
        guarantee: "durable_boundary",
        statuses: ALL,
        notes:
          "Per-operation state index (prepared/dispatched/confirmed/failed_before_dispatch/outcome_unknown/reconciled) plus append-only history and the remote at-most-once receipt ledger.",
      },
      sdk: NONE,
      mcp: NONE,
      watcher: NONE,
    },
  },
  {
    operation: "browser.action",
    description: "Checked page action (click/fill/press via browser_action or page.actionReceipt).",
    consequential: true,
    surfaces: {
      cli: {
        guarantee: "checked_receipt",
        statuses: ALL,
        notes: "Checked action receipt (effect/outcome/verification) from the browser cell.",
      },
      sdk: {
        guarantee: "checked_receipt",
        statuses: ALL,
        notes: "GraftClient.lastReceipt plus the checked action receipt returned by the cell.",
      },
      mcp: {
        guarantee: "checked_receipt",
        statuses: ALL,
        notes: "browser_action result carries executionReceipt derived from the cell verdict.",
      },
      watcher: {
        guarantee: "structured_outcome",
        statuses: ALL,
        notes: "Routine run state: completed=verified, failed=failed, uncertain=outcome_unknown.",
      },
    },
  },
  {
    operation: "browser_code.write",
    description: "Browser code cell that may write to a page or site.",
    consequential: true,
    surfaces: {
      cli: {
        guarantee: "structured_outcome",
        statuses: ALL,
        notes: "Cell value/error plus writeOutcome when the call returns one.",
      },
      sdk: {
        guarantee: "structured_outcome",
        statuses: ALL,
        notes: "GraftClient.lastReceipt and thrown cell errors; outcome_unknown on disconnects.",
      },
      mcp: {
        guarantee: "structured_outcome",
        statuses: ALL,
        notes: "Tool result executionReceipt; writeOutcome text on failure.",
      },
      watcher: {
        guarantee: "structured_outcome",
        statuses: ALL,
        notes: "Routine run state persisted by the scheduler.",
      },
    },
  },
  {
    operation: "mapped.call",
    description: "Mapped site-to-API operation or saved ability with a write/irreversible effect.",
    consequential: true,
    surfaces: {
      cli: {
        guarantee: "checked_receipt",
        statuses: ALL,
        notes: "writeOutcome contract (writeStatus/retryRule) when returned by the site runtime.",
      },
      sdk: {
        guarantee: "checked_receipt",
        statuses: ALL,
        notes: "GraftClient.call sets lastReceipt from writeOutcome or the call verdict.",
      },
      mcp: {
        guarantee: "checked_receipt",
        statuses: ALL,
        notes: "Catalog tool result carries executionReceipt derived from writeOutcome.",
      },
      watcher: NONE,
    },
  },
  {
    operation: "watcher.run",
    description: "Watcher/routine check run scheduled with no model.",
    consequential: false,
    surfaces: {
      cli: NONE,
      sdk: NONE,
      mcp: NONE,
      watcher: {
        guarantee: "structured_outcome",
        statuses: ALL,
        notes: "Persisted routine run state with receiptStatus in list/failing output.",
      },
    },
  },
];

export function receiptGuaranteeFor(
  surface: ExecutionSurface,
  operation: string,
): ReceiptGuarantee {
  const row =
    RECEIPT_COVERAGE_MATRIX.find((item) => item.operation === operation) ??
    RECEIPT_COVERAGE_MATRIX.find((item) => item.operation.startsWith(`${operation}.`));
  return row?.surfaces[surface].guarantee ?? "structured_outcome";
}

export function receiptCoverageFor(
  surface: ExecutionSurface,
  operation: string,
): SurfaceReceiptCoverage | undefined {
  const row =
    RECEIPT_COVERAGE_MATRIX.find((item) => item.operation === operation) ??
    RECEIPT_COVERAGE_MATRIX.find((item) => item.operation.startsWith(`${operation}.`));
  return row?.surfaces[surface];
}
