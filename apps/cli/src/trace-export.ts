import { writeFile } from "node:fs/promises";
import { registrableDomainOf } from "@browserkit/credentials";
import { executionReceiptStatus, type RemoteTaskJournalEntry } from "@graft/protocol";
import type { Args } from "browserkit/dist/args.js";
import { projectTimeline, type ExecutionEvent } from "./execution-timeline.js";
import { readRemoteTaskJournal } from "./remote-task-journal.js";

const USAGE = "Usage: graft trace export <run-id|latest> --format md|html [--out <path>]";
const OMITTED =
  "Shareable metadata only. Site domains are shown when recorded. URLs, account and device names, page text, inputs, answers, and raw log data are omitted. Review before sharing.";

function publicSite(value: string | undefined): string | undefined {
  if (!value || !/^https?:\/\//i.test(value)) return undefined;
  const domain = registrableDomainOf(value);
  if (!domain || !/^[a-z0-9.-]+\.[a-z]{2,}$/.test(domain)) return undefined;
  return /\.(local|localhost|internal|lan|test|invalid|onion|corp|home)$/.test(domain)
    ? undefined
    : domain;
}

function utc(value: number | string): string | undefined {
  const parsed = typeof value === "number" ? value : Date.parse(value);
  return Number.isFinite(parsed) && Math.abs(parsed) <= 8.64e15
    ? new Date(parsed).toISOString()
    : undefined;
}

function operationPhase(event: ExecutionEvent): string {
  switch (event.phase) {
    case "completed":
      return "Execution completed (not proof of a website effect)";
    case "failed":
      return "Execution failed (website effect unknown)";
    case "intent":
      return "Operation prepared";
    case "dispatched":
      return "Operation dispatched";
    case "result":
      return "Operation returned a result";
    case "outcome-unknown":
      return "Operation outcome unknown";
    case "reconciled":
      return "Operation reconciled (not proof of a website effect)";
    default:
      return "Run event recorded";
  }
}

function observed(entry: RemoteTaskJournalEntry): string {
  const actionReceipt = entry.actionReceipt ?? entry.lastVerifiedStep?.receipt;
  if (
    entry.phase !== "result" ||
    entry.uncertain ||
    !actionReceipt ||
    actionReceipt.outcome === "unknown"
  )
    return "unknown (no conclusive readback)";
  // Only a freshly satisfied postcondition is an observed readback. A successful transport,
  // a pre-existing marker or even a confirmed unverified click does not prove the site's state.
  if (
    actionReceipt.verification !== "satisfied" ||
    executionReceiptStatus({ actionReceipt }) !== "verified"
  )
    return "unknown (no conclusive readback)";
  return "observed (recorded postcondition satisfied)";
}

function reportReadback(rows: RemoteTaskJournalEntry[]): string {
  // One receipt cannot lend its success to later or different operations in the same run.
  const latest = new Map(rows.map((row) => [row.requestId, row]));
  if (!latest.size) return "unknown (no conclusive readback)";
  const outcomes = [...latest.values()].map(observed);
  return outcomes.every((outcome) => outcome.startsWith("observed"))
    ? "observed (recorded postconditions satisfied)"
    : "unknown (one or more operations lack conclusive readback)";
}

const checkpointNames = {
  auth: "Sign-in",
  captcha: "Human verification",
  checkpoint: "Human handoff",
  "stop-before-write": "Stop before write / approval",
  "stop-before-payment": "Stop before payment / approval",
} as const;

const decisions = {
  unknown: "unknown",
  "handed-back": "handed back by human (not proof of a write or payment)",
  cancelled: "cancelled",
  "choice-recorded": "human choice recorded (answer withheld)",
} as const;

type Report = {
  sites: string[];
  readback: string;
  timeline: string[];
  checkpoints: string[];
  observedPage: boolean;
};

/** Render only typed, fixed vocabulary and public site domains. Never serialize a log object. */
function report(events: ExecutionEvent[], rows: RemoteTaskJournalEntry[]): Report {
  const sites = [...new Set(events.map((e) => publicSite(e.url)).filter((s) => s !== undefined))];
  return {
    sites,
    readback: reportReadback(rows),
    observedPage: events.some((event) => event.observedPageRead === true),
    timeline: events.map((event) => {
      const time = utc(event.ts);
      return time ? time + " | " + operationPhase(event) : operationPhase(event);
    }),
    checkpoints: events.flatMap((event) =>
      (event.handoffCheckpoints ?? []).map((checkpoint) => {
        const at = checkpoint.at === undefined ? undefined : utc(checkpoint.at);
        return (
          (at ? at + " | " : "") +
          checkpointNames[checkpoint.kind] +
          ": " +
          decisions[checkpoint.decision]
        );
      }),
    ),
  };
}

function markdown(value: Report): string {
  return [
    "# Graft run receipt",
    "",
    "- Recorded sites: " +
      (value.sites.map((site) => "\x60" + site + "\x60").join(", ") || "unknown"),
    "- Page observation: " +
      (value.observedPage ? "observed (browser returned a page snapshot)" : "unknown"),
    "- Checked website outcome: " + value.readback,
    "",
    "## Execution timeline",
    ...value.timeline.map((event) => "- " + event),
    "",
    "## Human checkpoints",
    ...(value.checkpoints.length
      ? value.checkpoints.map((checkpoint) => "- " + checkpoint)
      : ["- None recorded (does not rule out an unrecorded handoff)."]),
    "",
    OMITTED,
    "",
  ].join("\n");
}

function html(value: Report): string {
  const escape = (text: string) =>
    text.replace(/[&<>]/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[char] ?? char);
  const list = (items: string[]) =>
    "<ol>" + items.map((item) => "<li>" + escape(item) + "</li>").join("") + "</ol>";
  return [
    '<!doctype html><html lang="en"><head><meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width,initial-scale=1">',
    "<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; style-src 'unsafe-inline'\">",
    "<title>Graft run receipt</title>",
    "<style>body{font:1rem/1.55 system-ui,sans-serif;max-width:42rem;margin:3rem auto;padding:0 1.25rem;color:#182131;background:#fafafa}h1,h2{line-height:1.2}dt{font-weight:700}dd{margin:0 0 .65rem}li{margin:.4rem 0}footer{margin-top:2rem;border-top:1px solid #aeb7c4;padding-top:1rem;font-size:.9rem}</style>",
    "</head><body><main><h1>Graft run receipt</h1><dl>",
    "<dt>Recorded sites</dt><dd>" + escape(value.sites.join(", ") || "unknown") + "</dd>",
    "<dt>Page observation</dt><dd>" +
      (value.observedPage ? "observed (browser returned a page snapshot)" : "unknown") +
      "</dd>",
    "<dt>Checked website outcome</dt><dd>" + escape(value.readback) + "</dd></dl>",
    "<h2>Execution timeline</h2>" + list(value.timeline),
    "<h2>Human checkpoints</h2>" +
      (value.checkpoints.length
        ? list(value.checkpoints)
        : "<p>None recorded (does not rule out an unrecorded handoff).</p>"),
    "<footer>" + OMITTED + "</footer></main></body></html>",
    "",
  ].join("\n");
}

function parseExportArgs(args: Args) {
  const [, id] = args.positional;
  const { format = "md", out } = args.flags;
  if (
    !id ||
    args.positional.length !== 2 ||
    (format !== "md" && format !== "html") ||
    (out !== undefined && (typeof out !== "string" || !out.trim())) ||
    Object.keys(args.flags).some((flag) => flag !== "format" && flag !== "out")
  )
    throw new Error(USAGE);
  return { id, format, out };
}

export async function traceExport(args: Args): Promise<number> {
  const { id, format, out } = parseExportArgs(args);
  const timeline = await projectTimeline(
    id === "latest" ? { limit: 1, runsOnly: true } : { executionId: id },
  );
  const run = timeline.executions.find(
    (item) => item.kind === "execution" || item.kind === "operation" || item.kind === "receipt",
  );
  if (!run) {
    process.stderr.write("No recorded execution found. Use graft status to find local run IDs.\n");
    return 1;
  }
  const events = timeline.events.filter((event) => event.executionId === run.executionId);
  const hasRemoteJournal = events.some((event) => event.source === "remote-journal");
  const rows = hasRemoteJournal
    ? (await readRemoteTaskJournal(Infinity)).filter((row) => row.taskId === run.executionId)
    : [];
  const value = report(events, rows);
  const document = format === "html" ? html(value) : markdown(value);
  if (typeof out === "string") await writeFile(out, document, { flag: "wx", mode: 0o600 });
  else process.stdout.write(document);
  return 0;
}
