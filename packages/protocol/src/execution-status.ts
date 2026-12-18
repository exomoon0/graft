// Shared execution-receipt vocabulary: every checked consequential operation reports one of
// three honest verdicts (Verified, Failed, Outcome unknown) and the guarantee behind it.
import { z } from "zod";

export const ExecutionReceiptStatusSchema = z.enum(["verified", "failed", "outcome_unknown"]);

export const ExecutionSurfaceSchema = z.enum(["cli", "sdk", "mcp", "watcher"]);

export const ReceiptGuaranteeSchema = z.enum([
  "durable_boundary",
  "checked_receipt",
  "structured_outcome",
  "not_exposed",
]);

export type ExecutionReceiptStatus = z.infer<typeof ExecutionReceiptStatusSchema>;
export type ExecutionSurface = z.infer<typeof ExecutionSurfaceSchema>;
export type ReceiptGuarantee = z.infer<typeof ReceiptGuaranteeSchema>;
