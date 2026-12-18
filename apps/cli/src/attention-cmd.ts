import { graftDataDirectory } from "@graft/location";
import { has, type Args } from "browserkit/dist/args.js";
import { out, printJson } from "browserkit/dist/output.js";
import type { Command } from "browserkit/dist/usage.js";
import type { DaemonHost } from "./host.js";
import { failingLine, type FailingRoutine } from "./list-lines.js";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// `graft attention`: every request and watcher paused on you (a sign-in, a check, a go-ahead),
// with the tab it waits in. `resolve <id>` finishes one as Done on the tab would (or --dismiss
// cancels it), and the waiting execution resumes. With no daemon running, the list the daemon
// last wrote is shown.

export const attentionUsage = `Usage: graft attention [list] [--json]
       graft attention resolve <id> [--dismiss] [--json]

  list     the requests and watchers waiting on you: id, what they ask, the page, since when,
           and watchers whose last run failed
  resolve  mark one done (you finished the check in the tab) so its run resumes; --dismiss
           cancels it instead`;

export interface WaitingEntry {
  id: string;
  message: string;
  kind: string;
  since: string;
  tabId: number;
  url: string;
  chatId?: string;
  routineId?: string;
  routineTitle?: string;
}

function ago(since: string, now: number): string {
  const minutes = Math.max(0, Math.floor((now - Date.parse(since)) / 60_000));
  if (minutes < 60) return `${minutes}m`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

/** One line per entry: `w1a2b3c · Please sign in · github.com (tab 12) · routine Daily check · 4m`. */
export function describeWaiting(entry: WaitingEntry, now = Date.now()): string {
  let site = entry.url;
  try {
    site = new URL(entry.url).hostname.replace(/^www\./, "");
  } catch {
    // keep the raw address
  }
  const who = entry.routineId
    ? `watcher ${entry.routineTitle ?? entry.routineId}`
    : entry.chatId
      ? `request ${entry.chatId}`
      : "";
  const kind = entry.kind && entry.kind !== "handoff" ? ` [${entry.kind}]` : "";
  return [
    entry.id,
    `${entry.message || "Please take over"}${kind}`,
    `${site} (tab ${entry.tabId})`,
    who,
    ago(entry.since, now),
  ]
    .filter(Boolean)
    .join(" · ");
}

function savedList(): WaitingEntry[] {
  try {
    const value = JSON.parse(
      readFileSync(join(graftDataDirectory(), "attention.json"), "utf8"),
    ) as {
      entries?: unknown;
    };
    return Array.isArray(value.entries) ? (value.entries as WaitingEntry[]) : [];
  } catch {
    return [];
  }
}

function print(
  entries: WaitingEntry[],
  args: Args,
  offline: boolean,
  failing: FailingRoutine[] = [],
): void {
  if (has(args, "json"))
    return printJson({
      entries,
      ...(failing.length ? { failing } : {}),
      ...(offline ? { offline: true } : {}),
    });
  if (!entries.length && !failing.length) return out("Nothing is waiting on you.");
  const lines = [...entries.map((entry) => describeWaiting(entry)), ...failing.map(failingLine)];
  out(lines.join("\n"));
  if (offline) out("(Graft is not running: this is the list it last saved.)");
}

/** Watchers whose last run failed: they wait on the user too. */
async function failing(host: DaemonHost): Promise<FailingRoutine[]> {
  try {
    const client = await host.connect();
    const reply = await client.tool({
      kind: "core.tool.call",
      tool: "routine",
      session: "cli",
      arguments: { action: "failing" },
    });
    if (reply.isError === true) return [];
    const text = ((reply.content as { text?: string }[] | undefined) ?? [])
      .map((part) => part.text ?? "")
      .join("");
    const value = JSON.parse(text || "[]") as unknown;
    return Array.isArray(value) ? (value as FailingRoutine[]) : [];
  } catch {
    return [];
  }
}

async function list(host: DaemonHost, args: Args): Promise<number> {
  let reply: { entries?: unknown };
  try {
    reply = await host.waiting({ action: "list" });
  } catch {
    print(savedList(), args, true);
    return 0;
  }
  print((reply.entries as WaitingEntry[] | undefined) ?? [], args, false, await failing(host));
  return 0;
}

async function resolve(host: DaemonHost, args: Args): Promise<number> {
  const id = args.positional[1];
  if (!id) throw new Error("Usage: graft attention resolve <id> [--dismiss]");
  const answer = has(args, "dismiss") ? "cancelled" : "done";
  const reply = await host.waiting({ action: "resolve", id, answer });
  if (has(args, "json")) printJson(reply);
  else if (reply.resolved === true)
    out(answer === "done" ? `Done: ${id} resumes.` : `Dismissed: ${id}.`);
  else out(String(reply.error ?? `Nothing is waiting with id ${id}.`));
  return reply.resolved === true ? 0 : 1;
}

export function attentionCommand(host: DaemonHost): Command {
  return {
    name: "attention",
    group: "Graft",
    summary: "requests and watchers waiting on you (sign-ins, checks)",
    help: attentionUsage,
    run: (args) => {
      const action = args.positional[0] ?? "list";
      if (action === "list") return list(host, args);
      if (action === "resolve") return resolve(host, args);
      out(attentionUsage);
      return Promise.resolve(1);
    },
  };
}
