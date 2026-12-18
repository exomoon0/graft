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

export const attentionUsage = `Usage: graft attention [list|check [<id>]] [--json]
       graft attention open [<id>]
       graft attention takeover <id>
       graft attention handback <id>
       graft attention approve <id>
       graft attention deny <id>
       graft attention resolve <id> [--dismiss] [--json]

  list      the requests and watchers waiting on you: id, what they ask, the page, since when,
            and automations whose last run failed; --json carries each unified HumanRequest
  check     inspect one request (or the list) without changing it
  open      open the request's live-tab link (or the list without an id)
  takeover  take control of the live tab (human takes control; pauses the agent)
  handback  return control to the agent (human returns control)
  approve   mark one done so its run resumes (alias: resolve)
  deny      cancel one so its waiting run stops (alias: resolve --dismiss)`;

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
  /** The one typed HumanRequest shared by approvals, NDJSON, MCP and remote-view. */
  request?: Record<string, unknown>;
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
  } catch (error) {
    if (host.hasRemoteTarget()) throw error;
    print(savedList(), args, true);
    return 0;
  }
  print((reply.entries as WaitingEntry[] | undefined) ?? [], args, false, await failing(host));
  return 0;
}

const REQUEST_ACTIONS = new Set(["open", "takeover", "handback", "approve", "deny", "check"]);

function viewerLink(reply: Record<string, unknown>): string | undefined {
  const result = reply.result;
  if (result && typeof result === "object") {
    const url = (result as { viewerUrl?: unknown }).viewerUrl;
    if (typeof url === "string" && url) return url;
  }
  const url = reply.viewerUrl;
  return typeof url === "string" && url ? url : undefined;
}

function handbackText(id: string | undefined, reply: Record<string, unknown>): string {
  const result = reply.result;
  const released =
    result && typeof result === "object" && (result as { released?: unknown }).released === false;
  return `Handed back ${id} to the agent${released ? " (no human lease held)" : ""}.`;
}

function takeoverText(id: string | undefined, reply: Record<string, unknown>): string {
  const link = viewerLink(reply);
  return `Took over ${id}${link ? `: ${link}` : ""}.`;
}

const ACTION_TEXTS: Record<
  string,
  (id: string | undefined, reply: Record<string, unknown>) => string
> = {
  approve: (id) => `Done: ${id} resumes.`,
  deny: (id) => `Denied: ${id}.`,
  handback: handbackText,
  takeover: takeoverText,
  open: (id, reply) => viewerLink(reply) ?? `Opened ${id ?? "waiting requests"}.`,
  check: (_id, reply) => JSON.stringify(reply.result ?? reply.entries ?? reply, null, 2),
};

function requestActionText(
  action: string,
  id: string | undefined,
  reply: Record<string, unknown>,
): string {
  const format = ACTION_TEXTS[action];
  return format ? format(id, reply) : JSON.stringify(reply);
}

async function requestAction(
  host: DaemonHost,
  args: Args,
  action: "open" | "takeover" | "handback" | "approve" | "deny" | "check",
): Promise<number> {
  const id = args.positional[1];
  if (!id && action !== "open" && action !== "check") {
    throw new Error(`Usage: graft attention ${action} <id> [--json]`);
  }
  const client = await host.connect();
  const reply = await client.approvals({ action, ...(id ? { id } : {}) });
  if (reply.ok !== true) throw new Error(String(reply.error ?? `attention ${action} failed`));
  if (has(args, "json")) {
    printJson(reply);
    return 0;
  }
  out(requestActionText(action, id, reply));
  return 0;
}

async function resolve(host: DaemonHost, args: Args): Promise<number> {
  return requestAction(host, args, has(args, "dismiss") ? "deny" : "approve");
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
      if (REQUEST_ACTIONS.has(action))
        return requestAction(
          host,
          args,
          action as "open" | "takeover" | "handback" | "approve" | "deny" | "check",
        );
      out(attentionUsage);
      return Promise.resolve(1);
    },
  };
}
