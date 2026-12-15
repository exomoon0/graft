import { BrowserStepSchema, completedActionsOf, lastStateExcerptOf } from "@browserkit/protocol";
import { executeLocalBrowserStep } from "./native-browser-executor.js";
import { settleWithin } from "./settle-within.js";
import type { Cell } from "./code-runtime-host.js";

/** Retry-safety fields for a result: sent on failure, and whenever actions completed. */
export function retrySafetyFields(steps: Record<string, unknown>[], hasError: boolean) {
  const completed = completedActionsOf(steps);
  return hasError || completed.length
    ? {
        actions_completed: completed.length > 0,
        completedActions: completed,
        completedSteps: completed.length,
      }
    : {};
}

/** A timed-out cell returns what the page last showed, not only its logs. */
export async function enrichTimeoutResult(
  cell: Cell,
  result: { error?: string; output?: string },
): Promise<void> {
  if (!result.error || !/^TIMEOUT\b/.test(result.error)) return;
  const excerpt =
    lastStateExcerptOf(cell.steps) ?? (await liveStateExcerpt(cell).catch(() => undefined));
  if (excerpt) result.output = `${result.output ?? ""}\n${excerpt}`;
}

async function liveStateExcerpt(cell: Cell): Promise<string | undefined> {
  let target: Cell["run"]["targets"][number] | undefined;
  for (let index = cell.steps.length - 1; index >= 0 && !target; index--) {
    const action = cell.steps[index]?.action as { target?: typeof target } | undefined;
    target = action?.target;
  }
  target ??= cell.run.targets[0] ?? [...cell.opened.values()].at(-1);
  if (!target) return undefined;
  const parsed = BrowserStepSchema.safeParse({ op: "observe", kind: "semantic", target });
  if (!parsed.success) return undefined;
  const settled = await settleWithin(
    executeLocalBrowserStep(
      cell.identity,
      cell.run.chatId,
      cell.run.toolCallId,
      cell.operationId,
      parsed.data,
    ),
    1500,
  ).catch(() => "pending" as const);
  if (settled === "pending" || settled.kind !== "semantic") return undefined;
  return lastStateExcerptOf([{ result: settled }]);
}

// Progress is for the live activity view; images and full observations wait for the result.
// An opened tab's target stays whole, so a cell that times out still reports, and hands its chat,
// the tab it opened.
export function progressSteps(
  steps: Record<string, unknown>[],
  max: number,
): Record<string, unknown>[] {
  return steps.slice(-max).map(({ result, ...rest }) => {
    const value = result as { kind?: unknown; tab?: { target?: unknown } } | undefined;
    const target = value?.kind === "tab" ? value.tab?.target : undefined;
    return {
      ...rest,
      ...(value ? { result: { kind: value.kind, ...(target ? { tab: { target } } : {}) } } : {}),
    };
  });
}
