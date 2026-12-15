import { has, type Args } from "browserkit/dist/args.js";
import type { Command } from "browserkit/dist/usage.js";
import {
  readConnection,
  tokenFromUrl,
  notRunning,
  type LoopbackConnection,
} from "./loopback-connections.js";

// `graft approvals`: the daemon's approvals inbox from the terminal. The inbox server
// (loopback, token in its URL fragment) lists every tab paused on the user; approve
// answers "done" and deny answers "cancelled" through the same runtime resolve the
// inbox page uses, so the waiting run resumes or stops exactly as a click would.

export const APPROVALS_HELP = `Usage: graft approvals [list] [--json]
       graft approvals open
       graft approvals approve <id>
       graft approvals deny <id>

list     every tab paused on you: id, what it waits for, the page, and since when
open     print the approvals inbox link (the page behind this command)
approve  mark one done — you finished the check in its tab — so its run resumes
deny     cancel one, so its waiting run stops instead of resuming

Ids come from list (or graft attention). Everything talks to the running daemon's
loopback approvals inbox; nothing leaves this machine.`;

export interface ApprovalsDeps {
  stdout(text: string): void;
  stderr(text: string): void;
  loadConnection?(): Promise<LoopbackConnection | undefined>;
  fetchImpl?: typeof fetch;
}

const message = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

interface ApprovalEntry {
  id?: string;
  site?: string;
  url?: string;
  message?: string;
  kindLabel?: string;
  since?: string;
}

function entryLine(entry: ApprovalEntry): string {
  const parts = [entry.id ?? "?", entry.message || "Waiting on you"];
  const where = entry.site || entry.url || "";
  if (where) parts.push(where);
  if (entry.kindLabel) parts.push(entry.kindLabel);
  if (entry.since) parts.push(`since ${entry.since}`);
  return parts.join("  ");
}

async function approvalsRequest(
  deps: ApprovalsDeps,
  connection: LoopbackConnection,
  path: string,
  init?: RequestInit,
): Promise<unknown> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const token = tokenFromUrl(connection.url);
  const reply = await fetchImpl(`${connection.origin}${path}`, {
    ...init,
    headers: {
      ...(init?.headers ?? {}),
      "x-graft-approvals-token": token,
      ...(init?.body ? { "content-type": "application/json" } : {}),
    },
  });
  const text = await reply.text();
  if (!reply.ok) {
    let detail = text;
    try {
      detail = (JSON.parse(text) as { error?: string }).error ?? text;
    } catch {
      // keep the raw body as the detail
    }
    throw new Error(`approvals inbox answered HTTP ${reply.status}: ${detail.trim()}`);
  }
  return text ? JSON.parse(text) : null;
}

async function loadOrFail(deps: ApprovalsDeps): Promise<LoopbackConnection | undefined> {
  const connection = await (deps.loadConnection ?? (() => readConnection("approvals")))();
  if (!connection) deps.stderr(`${notRunning("approvals")}\n`);
  return connection;
}

async function listApprovals(
  deps: ApprovalsDeps,
  connection: LoopbackConnection,
  json: boolean,
): Promise<number> {
  const snapshot = (await approvalsRequest(deps, connection, "/approvals/state")) as {
    entries?: ApprovalEntry[];
  };
  const entries = snapshot.entries ?? [];
  if (json) deps.stdout(`${JSON.stringify(snapshot, null, 2)}\n`);
  else if (!entries.length) deps.stdout("Nothing is waiting on you.\n");
  else deps.stdout(entries.map(entryLine).join("\n") + "\n");
  return 0;
}

async function resolveApproval(
  deps: ApprovalsDeps,
  connection: LoopbackConnection,
  action: string,
  id: string | undefined,
  json: boolean,
): Promise<number> {
  if (!id) {
    deps.stderr(`Usage: graft approvals ${action} <id>\n`);
    return 2;
  }
  await approvalsRequest(deps, connection, "/approvals/action", {
    method: "POST",
    body: JSON.stringify({ id, action: action === "approve" ? "approve" : "cancel" }),
  });
  deps.stdout(
    json
      ? `${JSON.stringify({ id, action })}\n`
      : action === "approve"
        ? `Approved ${id}: its run resumes.\n`
        : `Denied ${id}: its waiting run stops.\n`,
  );
  return 0;
}

/** Runs the command; 2 for usage, 1 for a failed call, 0 when the answer printed. */
export async function runApprovals(args: Args, deps: ApprovalsDeps): Promise<number> {
  const [action, id] = args.positional;
  const json = has(args, "json");
  try {
    const connection = await loadOrFail(deps);
    if (!connection) return 1;
    if (action === undefined || action === "list")
      return await listApprovals(deps, connection, json);
    if (action === "open") {
      deps.stdout(`${connection.url}\n`);
      return 0;
    }
    if (action === "approve" || action === "deny")
      return await resolveApproval(deps, connection, action, id, json);
    deps.stderr(`${APPROVALS_HELP}\n`);
    return 2;
  } catch (error) {
    deps.stderr(`graft approvals: ${message(error)}\n`);
    return 1;
  }
}

export function approvalsCommand(): Command {
  return {
    name: "approvals",
    group: "Browser",
    summary: "tabs paused on you: list, open the inbox, approve or deny by id",
    help: APPROVALS_HELP,
    run: (args) =>
      runApprovals(args, {
        stdout: (text) => process.stdout.write(text),
        stderr: (text) => process.stderr.write(text),
      }),
  };
}
