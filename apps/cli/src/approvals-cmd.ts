import { flag, has, type Args } from "browserkit/dist/args.js";
import type { Command } from "browserkit/dist/usage.js";
import {
  readConnection,
  tokenFromUrl,
  notRunning,
  type LoopbackConnection,
} from "./loopback-connections.js";
import { createHeartbeat, nextBackoffMs } from "./session-recovery.js";

// `graft approvals`: the daemon's approvals inbox from the terminal. The inbox server
// (loopback, token in its URL fragment) lists every tab paused on the user; approve
// answers "done" and deny answers "cancelled" through the same runtime resolve the
// inbox page uses, so the waiting run resumes or stops exactly as a click would.

export const APPROVALS_HELP = `Usage: graft approvals [list] [--json]
       graft approvals open
       graft approvals approve <id>
       graft approvals deny <id>
       graft approvals handback <id>
       graft approvals watch [--interval <seconds>] [--webhook <url>]

list     every tab paused on you: id, what it waits for, the page, and since when
open     print the approvals inbox link (the page behind this command)
approve  mark one done — you finished the check in its tab — so its run resumes
deny     cancel one, so its waiting run stops instead of resuming
handback return one to its live tab in /remote-view (or focus it) without resolving it
watch    stream pauses as NDJSON lines ({"ts","event":"waiting"|"resolved","id","requestId",...}) on
         stdout until Ctrl+C; --interval seconds between polls (5); --webhook POSTs each
         event as JSON to the URL (for a 24/7 agent notifying a phone), failures go to stderr

Ids come from list. Everything talks to the running daemon's
loopback approvals inbox; nothing leaves this machine except a webhook you name.`;

export interface ApprovalsDeps {
  stdout(text: string): void;
  stderr(text: string): void;
  loadConnection?(): Promise<LoopbackConnection | undefined>;
  fetchImpl?: typeof fetch;
  /** `watch` test seams: the inter-poll sleep, the stop signal, the clock, and a poll cap. */
  sleep?(ms: number, signal?: AbortSignal): Promise<void>;
  signal?: AbortSignal;
  now?(): number;
  maxPolls?: number;
}

const message = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

interface ApprovalEntry {
  id?: string;
  requestId?: string;
  site?: string;
  url?: string;
  message?: string;
  kindLabel?: string;
  since?: string;
  profile?: string;
  request?: Record<string, unknown>;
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
  const body = await approvalsRequest(deps, connection, "/approvals/action", {
    method: "POST",
    body: JSON.stringify({
      id,
      action: action === "approve" ? "approve" : action === "handback" ? "handback" : "cancel",
    }),
  });
  const viewerUrl =
    action === "handback" && body && typeof body === "object"
      ? (body as { viewerUrl?: unknown }).viewerUrl
      : undefined;
  deps.stdout(
    json
      ? `${JSON.stringify({ id, action, ...(viewerUrl ? { viewerUrl } : {}) })}\n`
      : action === "approve"
        ? `Approved ${id}: its run resumes.\n`
        : action === "handback"
          ? `Handed back ${id}${typeof viewerUrl === "string" ? `: ${viewerUrl}` : ""}.\n`
          : `Denied ${id}: its waiting run stops.\n`,
  );
  return 0;
}

interface WatchEvent {
  ts: string;
  event: "waiting" | "resolved";
  id?: string;
  requestId?: string;
  profile?: string;
  request?: Record<string, unknown>;
  site?: string;
  url?: string;
  message?: string;
  kindLabel?: string;
  since?: string;
}

function watchOptions(args: Args): { intervalMs: number; webhook?: string } {
  if (args.flags.interval === true)
    throw new Error("Usage: graft approvals watch --interval <seconds>");
  const rawInterval = flag(args, "interval") ?? "5";
  const seconds = Number(rawInterval);
  if (!Number.isFinite(seconds) || seconds <= 0 || seconds > 3600)
    throw new Error(`--interval must be seconds between 0 and 3600 (got "${rawInterval}")`);
  if (args.flags.webhook === true) throw new Error("Usage: graft approvals watch --webhook <url>");
  const webhook = flag(args, "webhook");
  if (webhook) {
    let parsed: URL;
    try {
      parsed = new URL(webhook);
    } catch {
      throw new Error(`--webhook is not a URL: ${webhook}`);
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:")
      throw new Error(`--webhook must be http(s): ${webhook}`);
  }
  return { intervalMs: Math.round(seconds * 1000), ...(webhook ? { webhook } : {}) };
}

function entryKey(entry: ApprovalEntry): string {
  return JSON.stringify([
    entry.id ?? null,
    entry.since ?? null,
    entry.message ?? null,
    entry.url ?? null,
  ]);
}

function requestIdOf(entry: ApprovalEntry): string | undefined {
  const id = entry.requestId ?? entry.id;
  return typeof id === "string" && id ? id : undefined;
}

async function postWebhook(deps: ApprovalsDeps, webhook: string, event: WatchEvent): Promise<void> {
  try {
    const fetchImpl = deps.fetchImpl ?? fetch;
    const reply = await fetchImpl(webhook, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(event),
    });
    if (!reply.ok) deps.stderr(`graft approvals watch: webhook answered HTTP ${reply.status}\n`);
  } catch (error) {
    deps.stderr(`graft approvals watch: webhook failed: ${message(error)}\n`);
  }
}

function sleepWatch(deps: ApprovalsDeps, ms: number, wake: AbortSignal): Promise<void> {
  if (deps.sleep) return deps.sleep(ms, deps.signal);
  return new Promise((resolve) => {
    const done = (): void => {
      clearTimeout(timer);
      wake.removeEventListener("abort", done);
      deps.signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    wake.addEventListener("abort", done, { once: true });
    deps.signal?.addEventListener("abort", done, { once: true });
    if (wake.aborted || deps.signal?.aborted) done();
  });
}

interface WatchState {
  deps: ApprovalsDeps;
  connection: LoopbackConnection;
  webhook?: string;
  now: () => number;
  active: Map<string, ApprovalEntry>;
}

function waitingEvent(entry: ApprovalEntry, nowMs: number): WatchEvent {
  const requestId = requestIdOf(entry);
  return {
    ts: new Date(nowMs).toISOString(),
    event: "waiting",
    ...(entry.id ? { id: entry.id } : {}),
    ...(requestId ? { requestId } : {}),
    ...(entry.profile ? { profile: entry.profile } : {}),
    ...(entry.request ? { request: entry.request } : {}),
    ...(entry.site ? { site: entry.site } : {}),
    ...(entry.url ? { url: entry.url } : {}),
    ...(entry.message ? { message: entry.message } : {}),
    ...(entry.kindLabel ? { kindLabel: entry.kindLabel } : {}),
    ...(entry.since ? { since: entry.since } : {}),
  };
}

async function emitWatchEvent(state: WatchState, event: WatchEvent): Promise<void> {
  state.deps.stdout(`${JSON.stringify(event)}\n`);
  if (state.webhook) await postWebhook(state.deps, state.webhook, event);
}

async function emitNewEntries(state: WatchState, entries: ApprovalEntry[]): Promise<void> {
  for (const entry of entries) {
    const key = entryKey(entry);
    if (state.active.has(key)) continue;
    state.active.set(key, entry);
    await emitWatchEvent(state, waitingEvent(entry, state.now()));
  }
}

async function emitResolvedEntries(state: WatchState, current: Set<string>): Promise<void> {
  for (const [key, entry] of [...state.active]) {
    if (current.has(key)) continue;
    state.active.delete(key);
    const requestId = requestIdOf(entry);
    await emitWatchEvent(state, {
      ts: new Date(state.now()).toISOString(),
      event: "resolved",
      ...(entry.id ? { id: entry.id } : {}),
      ...(requestId ? { requestId } : {}),
      ...(entry.profile ? { profile: entry.profile } : {}),
      ...(entry.request ? { request: entry.request } : {}),
    });
  }
}

/** One poll: emit waiting entries that are new, then resolved ones that vanished. */
async function pollApprovals(state: WatchState): Promise<void> {
  const snapshot = (await approvalsRequest(state.deps, state.connection, "/approvals/state")) as {
    entries?: ApprovalEntry[];
  };
  const entries = snapshot.entries ?? [];
  await emitNewEntries(state, entries);
  await emitResolvedEntries(state, new Set(entries.map(entryKey)));
}

function watchDone(deps: ApprovalsDeps, polls: number): boolean {
  if (deps.signal?.aborted) return true;
  return deps.maxPolls !== undefined && polls >= deps.maxPolls;
}

/**
 * `watch`: poll the inbox and stream each newly-waiting (and newly-resolved) entry as one
 * NDJSON line on stdout, optionally POSTing the same JSON to a webhook. Poll failures retry
 * with capped backoff instead of dying, and a laptop wake (heartbeat gap) cuts the current
 * sleep short so the next poll happens at once. Ctrl+C (the signal) exits 0.
 */
async function watchApprovals(
  args: Args,
  deps: ApprovalsDeps,
  connection: LoopbackConnection,
): Promise<number> {
  const { intervalMs, webhook } = watchOptions(args);
  const state: WatchState = {
    deps,
    connection,
    now: deps.now ?? Date.now,
    active: new Map<string, ApprovalEntry>(),
    ...(webhook ? { webhook } : {}),
  };
  let failures = 0;
  let polls = 0;
  // A wake aborts the in-flight sleep; the heartbeat's own beat needs no probe here because
  // the poll that follows the cut sleep is the probe. The controller is replaced after every
  // sleep, so each wake cuts exactly the sleep it interrupts.
  let wakeController = new AbortController();
  const heartbeat = deps.sleep
    ? undefined
    : createHeartbeat({
        intervalMs,
        onHeartbeat: () => undefined,
        onWake: () => wakeController.abort(),
      });
  try {
    while (!deps.signal?.aborted) {
      let delayMs = intervalMs;
      try {
        await pollApprovals(state);
        failures = 0;
      } catch (error) {
        if (deps.signal?.aborted) break;
        delayMs = nextBackoffMs(failures++, { baseMs: intervalMs, maxMs: 30_000 });
        deps.stderr(`graft approvals watch: ${message(error)} (retrying in ${delayMs}ms)\n`);
      }
      polls++;
      if (watchDone(deps, polls)) break;
      await sleepWatch(deps, delayMs, wakeController.signal);
      wakeController = new AbortController();
    }
    return 0;
  } finally {
    heartbeat?.stop();
  }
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
    if (action === "approve" || action === "deny" || action === "handback")
      return await resolveApproval(deps, connection, action, id, json);
    if (action === "watch") {
      try {
        return await watchApprovals(args, deps, connection);
      } catch (error) {
        const text = message(error);
        if (/^(Usage:|--interval must|--webhook)/.test(text)) {
          deps.stderr(`${text}\n`);
          return 2;
        }
        throw error;
      }
    }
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
    group: "Control",
    summary: "tabs paused on you: list, open the inbox, approve or deny by id, or watch them",
    help: APPROVALS_HELP,
    run: async (args) => {
      const controller = new AbortController();
      const stop = (): void => controller.abort();
      process.once("SIGINT", stop);
      process.once("SIGTERM", stop);
      try {
        return await runApprovals(args, {
          stdout: (text) => process.stdout.write(text),
          stderr: (text) => process.stderr.write(text),
          signal: controller.signal,
        });
      } finally {
        process.removeListener("SIGINT", stop);
        process.removeListener("SIGTERM", stop);
      }
    },
  };
}
