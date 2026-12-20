import type { HandoffCheckpoint } from "@graft/protocol";
import { appendFile, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { type GraftClient, dataDirectory } from "./client.js";
import { withBrowserHint } from "./hints.js";
import { appendTrace, traceFieldsOfResult } from "./trace-log.js";
import { appendExecutionEvent, newExecutionId } from "./execution-timeline.js";

// Running one browser cell through the daemon and keeping it in the CLI journal. Light on purpose:
// `graft repl` loads only this and the client (see repl-fast.ts).

export interface BrowserCell {
  value?: unknown;
  output?: string;
  error?: string;
  detail?: string;
  /** Daemon-derived trace fields off the cell envelope (never from the cell's value). */
  tabId?: number;
  url?: string;
  actions_completed?: boolean;
  /** Allowlisted per-action recorder metadata from the envelope steps. */
  actions?: unknown;
  observedPageRead?: boolean;
  handoffCheckpoints?: HandoffCheckpoint[];
  adBlock?: { enabled: boolean; blocked: number };
}

export interface CellOptions {
  session?: string;
  tidyOnExit?: boolean;
  timeoutMs?: number;
  browser?: string;
  browserId?: string;
  adBlock?: boolean;
}

export const journalPath = (): string => join(dataDirectory(), "cli-journal.jsonl");

/** Runs the cell and journals it; the cell's own error stays in the result. */
export async function runCellOn(
  client: GraftClient,
  code: string,
  options: CellOptions = {},
): Promise<BrowserCell> {
  const session = options.session ?? "cli";
  const executionId = newExecutionId();
  const started = Date.now();
  const result = (await client.browserRun({
    code,
    session,
    ...(options.tidyOnExit ? { tidyOnExit: true } : {}),
    ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.browser ? { browser: options.browser } : {}),
    ...(options.browserId ? { browserId: options.browserId } : {}),
    ...(options.adBlock !== undefined ? { adBlock: options.adBlock } : {}),
  })) as BrowserCell;
  await record(session, result, Date.now() - started, executionId, options.browser);
  return result;
}

export const offline = (result: BrowserCell): boolean =>
  result.error === "BROWSER_OFFLINE" || result.error === "AMBIGUOUS_BROWSER";

/** What a failed cell says, and for a missing browser how Graft recovers. */
export function cellErrorMessage(result: BrowserCell): string {
  const code = result.error ?? "INTERNAL";
  if (code === "AMBIGUOUS_BROWSER")
    return "Several browsers are connected. Pick one with --browser <name> (see graft browsers).";
  if (code === "BROWSER_OFFLINE")
    return "Graft's browser is not connected. Open Chrome with Graft loaded, then retry.";
  const message = result.detail ? `${code}: ${result.detail}` : code;
  return withBrowserHint(message);
}

function cellErrorText(result: BrowserCell): string {
  if (!result.error) return "";
  return result.detail ? `${result.error}: ${result.detail}` : result.error;
}

function cellPreview(result: BrowserCell): string {
  return (
    result.error ?? result.detail ?? stringify(result.value) ?? result.output?.slice(0, 200) ?? ""
  );
}

function executionEventOf(
  session: string,
  result: BrowserCell,
  durationMs: number,
  executionId: string,
  ts: string,
  traceUrl: unknown,
  browser?: string,
) {
  const error = cellErrorText(result);
  return {
    executionId,
    ts,
    kind: "execution" as const,
    phase: result.error ? "failed" : "completed",
    source: "cli" as const,
    ok: !result.error,
    durationMs,
    session,
    ...(browser ? { browser } : {}),
    summary: error || "browser_code completed",
    ...(result.observedPageRead === true ? { observedPageRead: true } : {}),
    ...(result.handoffCheckpoints?.length ? { handoffCheckpoints: result.handoffCheckpoints } : {}),
    ...(typeof traceUrl === "string" && traceUrl ? { url: traceUrl } : {}),
  };
}

async function record(
  session: string,
  result: BrowserCell,
  durationMs: number,
  executionId: string,
  browser?: string,
): Promise<void> {
  // One allowlisted trace line per finished cell (graft trace). Never the code or its value:
  // tabId/url/actionsCompleted come from the daemon's envelope derivation (traceFieldsOfResult).
  const trace = traceFieldsOfResult(result);
  void appendTrace(session, {
    op: "browser_code",
    durationMs,
    ok: !result.error,
    tabId: trace.tabId,
    url: trace.url,
    actionsCompleted: trace.actionsCompleted,
    actions: trace.actions,
  }).catch(() => undefined);
  const ts = new Date().toISOString();
  await appendExecutionEvent(
    executionEventOf(session, result, durationMs, executionId, ts, trace.url, browser),
  ).catch(() => undefined);
  const line = JSON.stringify({
    ts,
    session,
    executionId,
    isError: Boolean(result.error),
    durationMs,
    resultPreview: cellPreview(result).slice(0, 200),
  });
  const file = journalPath();
  await mkdir(dirname(file), { recursive: true });
  await appendFile(file, line + "\n").catch(() => undefined);
}

function stringify(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  try {
    return JSON.stringify(value) ?? undefined;
  } catch {
    return String(value);
  }
}
