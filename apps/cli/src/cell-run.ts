import { appendFile, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { type GraftClient, dataDirectory } from "./client.js";
import { withBrowserHint } from "./hints.js";
import { appendTrace, traceFieldsOfResult } from "./trace-log.js";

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
}

export interface CellOptions {
  session?: string;
  timeoutMs?: number;
  browser?: string;
}

export const journalPath = (): string => join(dataDirectory(), "cli-journal.jsonl");

/** Runs the cell and journals it; the cell's own error stays in the result. */
export async function runCellOn(
  client: GraftClient,
  code: string,
  options: CellOptions = {},
): Promise<BrowserCell> {
  const session = options.session ?? "cli";
  const started = Date.now();
  const result = (await client.browserRun({
    code,
    session,
    ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.browser ? { browser: options.browser } : {}),
  })) as BrowserCell;
  await record(session, result, Date.now() - started);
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

async function record(session: string, result: BrowserCell, durationMs: number): Promise<void> {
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
  const preview =
    result.error ?? result.detail ?? stringify(result.value) ?? result.output?.slice(0, 200) ?? "";
  const line = JSON.stringify({
    ts: new Date().toISOString(),
    session,
    isError: Boolean(result.error),
    durationMs,
    resultPreview: preview.slice(0, 200),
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
