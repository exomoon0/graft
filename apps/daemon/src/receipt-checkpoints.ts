import type { HandoffCheckpoint } from "@graft/protocol";

function fields(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : undefined;
}

function checkpointKind(action: Record<string, unknown>): HandoffCheckpoint["kind"] {
  switch (action.kind) {
    case "cliff-edge":
      return action.order ? "stop-before-payment" : "stop-before-write";
    case "auth":
    case "captcha":
      return action.kind;
    default:
      return "checkpoint";
  }
}

function checkpointDecision(recorded: unknown): HandoffCheckpoint["decision"] {
  switch (recorded) {
    case "done":
      return "handed-back";
    case "cancelled":
    case "choice-recorded":
      return recorded;
    default:
      return "unknown";
  }
}

/** Only project host-recorded handoffs, never cell return values or human-entered answers. */
export function handoffCheckpointsOf(envelope: unknown): HandoffCheckpoint[] {
  const steps = fields(envelope)?.steps;
  if (!Array.isArray(steps)) return [];
  const checkpoints: HandoffCheckpoint[] = [];
  for (const item of steps) {
    const step = fields(item);
    const action = fields(step?.action);
    if (!step || action?.op !== "handoff") continue;
    const at = step.tStart;
    checkpoints.push({
      kind: checkpointKind(action),
      decision: checkpointDecision(step.handoffDecision),
      ...(typeof at === "number" && Number.isSafeInteger(at) && at >= 0 ? { at } : {}),
    });
  }
  return checkpoints.slice(-64);
}

/** A browser observation is evidence that a read happened, never that a write succeeded. */
export function observedPageReadOf(envelope: unknown): boolean {
  const steps = fields(envelope)?.steps;
  if (!Array.isArray(steps)) return false;
  return steps.some((item: unknown) => {
    const step = fields(item);
    const result = fields(step?.result);
    return (
      step?.disposition === "completed" &&
      step.internal !== true &&
      fields(step.action)?.op === "observe" &&
      result?.kind === "semantic" &&
      result.source === "website" &&
      result.loading !== true
    );
  });
}
