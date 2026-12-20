import { has, type Args } from "browserkit/dist/args.js";
import type { Command } from "browserkit/dist/usage.js";
import { dataDirectory } from "./client.js";
import { latestTraceSession, readTrace } from "./trace-log.js";

// `graft trace [<session>] [--last N] [--json]`: the per-tool-call JSONL the CLI appends (see
// trace-log.ts). With no session it shows the most recently active one. Output is compact
// JSONL — one record per line, the same shape the file holds — unless --json asks for an array.

/** `--last N`: a positive integer (default 20); anything else is a usage error, never a silent 20. */
export function parseTraceLast(raw: string | true | undefined): number {
  if (raw === undefined) return 20;
  if (raw === true || !/^\d+$/.test(raw.trim()) || Number(raw) < 1)
    throw new Error(`Usage: graft trace --last <positive integer> (got "${String(raw)}")`);
  return Number(raw);
}

async function runTrace(args: Args): Promise<number> {
  if (args.positional[0] === "export") {
    const { traceExport } = await import("./trace-export.js");
    return traceExport(args);
  }
  const dataDir = dataDirectory();
  const session = args.positional[0] ?? (await latestTraceSession(dataDir));
  if (!session) {
    process.stdout.write("No traces yet. Tool calls record themselves as they run.\n");
    return 0;
  }
  const last = parseTraceLast(args.flags.last);
  const records = await readTrace(session, last, dataDir);
  if (!records.length) {
    process.stdout.write(`No trace lines for session ${JSON.stringify(session)} yet.\n`);
    return 0;
  }
  if (has(args, "json")) process.stdout.write(`${JSON.stringify(records, null, 2)}\n`);
  else for (const record of records) process.stdout.write(`${JSON.stringify(record)}\n`);
  return 0;
}

export function traceCommand(): Command {
  return {
    name: "trace",
    group: "Graft",
    summary: "the last tool calls per session, one compact line each (no arguments or secrets)",
    help: `Usage: graft trace [<session>] [--last N] [--json]
       graft trace export <run-id|latest> --format md|html [--out <path>]

Export a recorded local run as shareable Markdown (default) or standalone HTML. Find run
IDs with graft status. An existing output file is never overwritten; omit --out for stdout.
Only recorded site domains, readback evidence and human checkpoints are included. Missing
evidence is reported as unknown. Export does not connect to Chrome or publish anything.


Prints the newest trace lines for a session (the most recently active one when none is named):
one compact JSON object per tool call — ts, session, tabId, op, durationMs, ok,
actionsCompleted, url (origin + path only). Call arguments, code and secrets are never
recorded. Lines live in traces/<session>.jsonl beside the data directory and prune after
7 days. --last N shows the newest N lines (default 20); --json prints an array instead.`,
    run: (args) => runTrace(args),
  };
}
