import {
  BrowserStepSchema,
  completedActionsOf,
  lastStateExcerptOf,
  type BrowserStep,
} from "@browserkit/protocol";
import { executeLocalBrowserStep } from "./native-browser-executor.js";
import { settleWithin } from "./settle-within.js";
import type { Cell } from "./code-runtime-host.js";

/** True when a cell error indicates a timeout or deadline expiration. */
export function isTimeoutError(error: unknown): boolean {
  return typeof error === "string" && /timed?\s?out|timeout|deadline/i.test(error);
}

/** Records a Page.captureScreenshot step result onto the cell trace. */
export function recordScreenshot(cell: Cell, step: BrowserStep, result: unknown): void {
  if (step.op !== "cdp" || step.method !== "Page.captureScreenshot") return;
  const data = (result as { data?: { value?: { data?: unknown } } }).data?.value?.data;
  if (typeof data !== "string") return;
  const format = (step.params as { format?: string } | undefined)?.format;
  cell.steps.push({
    result: {
      kind: "screenshot",
      screenshotId: crypto.randomUUID(),
      dataBase64: data,
      mimeType: format === "jpeg" ? "image/jpeg" : format === "webp" ? "image/webp" : "image/png",
    },
  });
}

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

/** Maximum UTF-8 bytes of tail output returned on a timed-out browser_code cell. */
export const MAX_TIMEOUT_OUTPUT_BYTES = 8192;

export interface CapturedScreenshot {
  kind: "screenshot";
  screenshotId: string;
  dataBase64: string;
  mimeType: string;
}

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder("utf-8", { fatal: false });

/** Slice the tail of a string to at most `maxBytes` UTF-8 bytes without splitting code points. */
export function utf8TailSlice(text: string, maxBytes: number = MAX_TIMEOUT_OUTPUT_BYTES): string {
  const budget = Math.max(0, Math.floor(maxBytes));
  if (budget === 0) return "";
  const bytes = utf8Encoder.encode(text);
  if (bytes.length <= budget) return text;
  let start = bytes.length - budget;
  // Advance past any UTF-8 continuation bytes (10xxxxxx = 0x80..0xBF).
  while (start < bytes.length && (bytes[start]! & 0xc0) === 0x80) start++;
  return utf8Decoder.decode(bytes.subarray(start));
}

/** Collect any screenshots captured during a cell's execution steps. */
export function collectCapturedScreenshots(
  steps: readonly Record<string, unknown>[],
): CapturedScreenshot[] {
  const out: CapturedScreenshot[] = [];
  for (const step of steps) {
    const value = step.result as Partial<CapturedScreenshot> | undefined;
    if (
      value?.kind === "screenshot" &&
      typeof value.screenshotId === "string" &&
      typeof value.dataBase64 === "string" &&
      typeof value.mimeType === "string"
    ) {
      out.push({
        kind: "screenshot",
        screenshotId: value.screenshotId,
        dataBase64: value.dataBase64,
        mimeType: value.mimeType,
      });
    }
  }
  return out;
}

/** A timed-out cell returns tail-capped UTF-8 output, last page excerpt, and captured screenshots. */
export async function enrichTimeoutResult(
  cell: Cell,
  result: { error?: string; output?: string; capturedScreenshots?: CapturedScreenshot[] },
): Promise<void> {
  if (!result.error || !/^TIMEOUT\b/.test(result.error)) return;
  const excerpt =
    lastStateExcerptOf(cell.steps) ?? (await liveStateExcerpt(cell).catch(() => undefined));
  const combined = excerpt ? `${result.output ?? ""}\n${excerpt}` : (result.output ?? "");
  result.output = utf8TailSlice(combined, MAX_TIMEOUT_OUTPUT_BYTES);
  const screenshots = collectCapturedScreenshots(cell.steps);
  if (screenshots.length > 0) {
    result.capturedScreenshots = screenshots;
  }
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
