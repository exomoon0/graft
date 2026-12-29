import { flag, has, type Args } from "browserkit/dist/args.js";
import type { Command } from "browserkit/dist/usage.js";
import type { DaemonHost } from "./host.js";
import { routineLine } from "./list-lines.js";
import { runEvents } from "./events-cmd.js";

// `graft watchers`: persistent work that checks on a schedule with no model. Create requires an
// executable check (browser code) so a watcher can never be saved with nothing to run.
// `automation` and `routine` stay as hidden aliases of the same command; `graft watch`, `poll`
// and `trigger` remain available as utilities.

const ACTIONS = new Set([
  "list",
  "create",
  "run",
  "pause",
  "resume",
  "remove",
  "delete",
  "events",
  "history",
]);

const USAGE = `Usage: graft watchers list [--json]
       graft watchers create "<instruction>" --check "<browser code>" [--schedule "every 15 minutes"]
         [--title t] [--sites a.com,b.com] [--browser <profile>]
         [--webhook <url> [--webhook-secret <secret>] [--webhook-only]] [--effect read|write|irreversible]
       graft watchers run <watcherId> [--wait] [--json]
       graft watchers pause <watcherId> [--json]
       graft watchers resume <watcherId> [--json]
       graft watchers remove <watcherId> [--json]
       graft watchers events [<watcherId>] [--stream] [--limit 50] [--json]
       graft watchers history <name|watcherId> [--limit N] [--since <time>] [--until <time>]
         [--field <name>] [--last-n N] [--bucket-ms N] [--raw] [--json]`;

export const WATCHERS_HELP = `${USAGE}

list     every watcher you created: id, state, title, next run and last result
create   save a watcher whose --check runs on schedule with no model; it needs an executable
         --check (truthy fires unless fired or met is explicitly false)
         browser.fetch returns { status, ok, url, headers, via, json | text, mapped }.
         JSON responses come back in .json (use as: "text" or non-JSON for .text), not .body.
run      start one run now (resume paused watchers first). --wait prints the outcome and value
pause    stop scheduled runs until resumed
resume   re-enable a paused watcher and schedule its next run
remove   delete a watcher (its run history stays)
events   watcher firings from the event log; pass a watcher id to filter to it
history  SQLite time-series entries for one watcher, by name or id: oldest first, each with
         timestamp, outcome (fired/unmet/failed), extracted values and summary/diff. --limit
         defaults to 100 (max 1000); --since is inclusive and --until exclusive (ISO time or
         epoch ms; a date-only --until includes that UTC day); --field filters one field;
         --last-n returns the newest N; --bucket-ms aggregates count/min/max/mean; --raw
         returns raw points. Secret values are redacted and retention keeps 90 days and at
         most 10,000 points per watcher.

When the check passes, Graft alerts you, fires the watcher event over MCP and POSTs
--webhook {id, routineId, title, value, firedAt} if set (X-Graft-Delivery: <id>; a secret adds
X-Graft-Signature: t=<unix>,v1=<hex HMAC of t.body>). --webhook-only skips the alert. --browser
pins a connected Chrome profile. A watcher is a read unless --effect says otherwise.

\`graft automation\` and \`graft routine\` are aliases of \`graft watchers\`. For one-shot HTTP
diffs use \`graft poll\`; for instant browser-event reflexes use \`graft trigger\`; for a mapped
site read that returns only new items use \`graft watch\`.`;

async function callRoutine(host: DaemonHost, input: Record<string, unknown>): Promise<unknown> {
  const client = await host.connect();
  const reply = await client.tool({
    kind: "core.tool.call",
    tool: "routine",
    session: "cli",
    arguments: input,
  });
  const text = ((reply.content as { text?: string }[] | undefined) ?? [])
    .map((part) => part.text ?? "")
    .join("");
  if (reply.isError === true) throw new Error(text || "The watchers command failed.");
  return JSON.parse(text || "null") as unknown;
}

function createFields(args: Args): Record<string, unknown> {
  const instruction = args.positional.slice(1).join(" ").trim();
  if (!instruction)
    throw new Error('Usage: graft watchers create "<instruction>" --check "<browser code>"');
  const check = flag(args, "check")?.trim();
  if (!check)
    throw new Error(
      'A watcher needs an executable --check "<browser code>"; without one it can never run.',
    );
  const fields: Record<string, unknown> = { action: "create", instruction, check };
  for (const name of ["title", "schedule"] as const) {
    const value = flag(args, name);
    if (value) fields[name] = value;
  }
  const sites = flag(args, "sites");
  if (sites)
    fields.sites = sites
      .split(",")
      .map((site) => site.trim())
      .filter(Boolean);
  const webhook = flag(args, "webhook");
  if (webhook) fields.webhook = webhook;
  const webhookSecret = flag(args, "webhook-secret");
  if (webhookSecret) fields.webhookSecret = webhookSecret;
  if (has(args, "webhook-only")) fields.webhookOnly = true;
  const browser = flag(args, "browser");
  if (browser) fields.browser = browser;
  const effect = flag(args, "effect");
  if (effect) fields.effect = effect;
  return fields;
}

function watcherEvents(args: Args): Promise<number> {
  const watcherId = args.positional[1];
  return runEvents({
    ...args,
    positional: [],
    flags: { ...args.flags, ...(watcherId ? { watcher: watcherId } : {}) },
  });
}

function historyFields(args: Args): Record<string, unknown> {
  const name = args.positional.slice(1).join(" ").trim();
  if (!name)
    throw new Error(
      "Usage: graft watchers history <name|watcherId> [--limit N] [--since <time>] [--until <time>] [--json]",
    );
  const fields: Record<string, unknown> = { action: "history", name };
  const limit = boundedFlag(args, "limit", 1, 1000);
  if (limit !== undefined) fields.limit = limit;
  const lastN = boundedFlag(args, "last-n", 1, 1000);
  if (lastN !== undefined) fields.lastN = lastN;
  const bucketMs = boundedFlag(args, "bucket-ms", 1, Number.MAX_SAFE_INTEGER);
  if (bucketMs !== undefined) fields.bucketMs = bucketMs;
  for (const [flagName, key] of [
    ["since", "since"],
    ["until", "until"],
    ["field", "field"],
  ] as const) {
    const value = flag(args, flagName)?.trim();
    if (value) fields[key] = value;
  }
  if (has(args, "raw")) fields.raw = true;
  return fields;
}

function boundedFlag(args: Args, name: string, min: number, max: number): number | undefined {
  const raw = flag(args, name);
  if (raw === undefined) return undefined;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min || value > max)
    throw new Error(`--${name} must be an integer between ${min} and ${max}.`);
  return value;
}

function payloadFor(action: string, args: Args): Record<string, unknown> {
  if (action === "list") return { action: "list" };
  if (action === "create") return createFields(args);
  if (action === "history") return historyFields(args);
  const routineId = args.positional[1];
  if (!routineId)
    throw new Error(`Usage: graft watchers ${action === "remove" ? "remove" : action} <watcherId>`);
  return {
    action: action === "remove" || action === "delete" ? "delete" : action,
    routineId,
    ...(action === "run" && has(args, "wait") ? { wait: true } : {}),
  };
}

async function runWatchers(host: DaemonHost, args: Args): Promise<number> {
  const action = args.positional[0] ?? "list";
  if (!ACTIONS.has(action)) throw new Error(WATCHERS_HELP);
  if (action === "events") return watcherEvents(args);
  const value = await callRoutine(host, payloadFor(action, args));
  if (has(args, "json") || (action === "run" && has(args, "wait")))
    process.stdout.write(JSON.stringify(value, null, 2) + "\n");
  else if (action === "history") printHistory(value);
  else
    for (const item of Array.isArray(value) ? value : [value])
      process.stdout.write(routineLine(item) + "\n");
  return 0;
}

function printHistory(value: unknown): void {
  const result = (value ?? {}) as {
    watcher?: { title?: string; routineId?: string };
    kind?: string;
    count?: number;
    entries?: Array<Record<string, unknown>>;
    points?: Array<Record<string, unknown>>;
    buckets?: Array<Record<string, unknown>>;
  };
  const title = result.watcher?.title ?? result.watcher?.routineId ?? "watcher";
  const id = result.watcher?.routineId ? ` (${result.watcher.routineId})` : "";
  if (!result.count) {
    process.stdout.write(
      `No history yet for watcher "${title}"${id}. It records an entry each time its check runs.\n`,
    );
    return;
  }
  if (result.kind === "entries") printHistoryLines(result.entries, historyEntryLine);
  else if (result.kind === "points") printHistoryLines(result.points, historyPointLine);
  else printHistoryLines(result.buckets, historyBucketLine);
}

function printHistoryLines(
  items: Array<Record<string, unknown>> | undefined,
  format: (item: Record<string, unknown>) => string,
): void {
  for (const item of items ?? []) process.stdout.write(format(item) + "\n");
}

function historyEntryLine(entry: Record<string, unknown>): string {
  const parts = [
    String(entry.at ?? entry.ts ?? ""),
    String(entry.outcome ?? ""),
    formatHistoryValues(entry.values),
  ];
  if (entry.error) parts.push(`error=${String(entry.error)}`);
  if (entry.summary) parts.push(`summary=${JSON.stringify(entry.summary)}`);
  if (entry.diff !== undefined) parts.push(`diff=${JSON.stringify(entry.diff)}`);
  return parts.filter(Boolean).join(" · ");
}

function formatHistoryValues(values: unknown): string {
  if (!values || typeof values !== "object" || Array.isArray(values)) return "";
  return Object.entries(values as Record<string, unknown>)
    .map(([key, value]) => `${key}=${typeof value === "string" ? value : JSON.stringify(value)}`)
    .join(" ");
}

function historyPointLine(point: Record<string, unknown>): string {
  return [
    String(point.at ?? point.ts ?? ""),
    String(point.outcome ?? ""),
    `${String(point.field ?? "")}=${String(point.value ?? point.valueNum ?? point.valueText ?? "")}`,
  ]
    .filter(Boolean)
    .join(" · ");
}

function historyBucketLine(bucket: Record<string, unknown>): string {
  return [
    new Date(Number(bucket.bucketStart ?? 0)).toISOString(),
    `count=${String(bucket.count ?? "")}`,
    `min=${String(bucket.min ?? "—")}`,
    `max=${String(bucket.max ?? "—")}`,
    `mean=${String(bucket.mean ?? "—")}`,
  ].join(" · ");
}

export function watchersCommands(host: DaemonHost): Command[] {
  const command = (name: string, hidden: boolean): Command => ({
    name,
    group: "Automate",
    summary: "create, list, run, pause, resume, remove watchers or read their events",
    help: WATCHERS_HELP,
    ...(hidden ? { hidden: true } : {}),
    run: (args) => runWatchers(host, args),
  });
  return [command("watchers", false), command("automation", true), command("routine", true)];
}
