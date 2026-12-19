import { randomUUID } from "node:crypto";
import { WaitRegistry, type RoutineRecord } from "@graft/domain";
import { appendEventLog } from "@graft/location";
import { scrubSecretText, scrubSecrets } from "@graft/protocol";
import { AttentionQueue, type AttentionEntry, type PendingTab } from "./attention-queue.js";
import { humanRequestFromEntry } from "./human-request.js";
import { sharedQueue } from "./routine-webhook.js";
import type { WebhookQueue } from "./webhook-queue.js";

// Wires the "Waiting on you" queue into the daemon: it follows the browsers' pending hand-offs,
// and each new one is pinged once. A hand-off in a routine's run (a scheduled watcher, a Tripwire
// sweep) posts `handoff.requested` to that routine's webhook when it has one, every hand-off goes
// to the event log (`graft mcp` serves it as graft/handoff.requested) and to the daemon's log, so a
// phone or chat notifier can tell the user once. The run itself keeps waiting and resumes by
// itself when the user solves it; nothing here retries or cancels it.

const SYNC_MS = 2_000;

export interface AttentionBrowser {
  pendingTabs(): PendingTab[];
  answerHandoff(clientInstanceId: string, tabId: number, answer: "done" | "cancelled"): boolean;
}

export interface AttentionRuntimeDeps {
  directory: string;
  /** Owning host name for live tab references; generic (for example GRAFT_HOST_NAME). */
  host?: string;
  browser: AttentionBrowser;
  routines: () => readonly Pick<
    RoutineRecord,
    "routineId" | "title" | "chatId" | "webhook" | "ownerPrincipal"
  >[];
  ownerForChat?: (chatId: string) => string | undefined;
  waitingChats?: () => ReadonlyMap<string, { message: string }>;
  queue?: WebhookQueue;
  /** Optional out-of-band notifier (webhook, ntfy, Pushover) called once per new hand-off. */
  notify?: (entry: AttentionEntry, at: Date) => Promise<void> | void;
  log?: (line: string) => void;
  now?: () => Date;
}

/** The `handoff.requested` body a routine's webhook receives. */
export function handoffEvent(entry: AttentionEntry, at: Date): Record<string, unknown> {
  const request = entry.request ?? humanRequestFromEntry(entry);
  return scrubSecrets({
    event: "handoff.requested",
    id: entry.id,
    requestId: entry.id,
    request,
    routineId: entry.routineId ?? null,
    title: entry.routineTitle ?? null,
    chatId: entry.chatId ?? null,
    tabId: entry.tabId,
    url: entry.url,
    message: entry.message,
    kind: entry.kind,
    since: entry.since,
    ...(entry.order ? { order: entry.order } : {}),
    ...(entry.previousTotal ? { previousTotal: entry.previousTotal } : {}),
    firedAt: at.toISOString(),
  }) as Record<string, unknown>;
}

type PingDeps = Pick<
  AttentionRuntimeDeps,
  "directory" | "routines" | "queue" | "notify" | "log" | "now"
>;

function enqueueRoutineWebhook(
  entry: AttentionEntry,
  deps: PingDeps,
  body: Record<string, unknown>,
): void {
  const routine = entry.routineId
    ? deps.routines().find((item) => item.routineId === entry.routineId)
    : undefined;
  if (!routine?.webhook?.url) return;
  (deps.queue ?? sharedQueue()).add({
    id: randomUUID(),
    url: routine.webhook.url,
    secret: routine.webhook.secret ?? null,
    body: JSON.stringify(body),
  });
}

function handoffLogLine(entry: AttentionEntry): string {
  // Logs and titles are scrubbed too: a waiting tab's URL/message can carry a token or OTP.
  const safeMessage = scrubSecretText(entry.message).slice(0, 120);
  const routine = entry.routineId ? ` routine ${entry.routineId}` : "";
  return `[graft] handoff.requested ${entry.id}${routine}: ${safeMessage} (${safeLogUrl(entry.url)})`;
}

async function notifyHandoff(
  entry: AttentionEntry,
  at: Date,
  deps: PingDeps,
  log: (line: string) => void,
): Promise<void> {
  if (!deps.notify) return;
  try {
    await Promise.resolve(deps.notify(entry, at));
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    log(`[graft] handoff notify failed: ${scrubSecretText(message).slice(0, 300)}`);
  }
}

/** Pings one new hand-off: the routine's webhook (if set), the event log and the daemon log. */
export async function pingHandoff(entry: AttentionEntry, deps: PingDeps): Promise<void> {
  const at = (deps.now ?? (() => new Date()))();
  const body = handoffEvent(entry, at);
  enqueueRoutineWebhook(entry, deps, body);
  const log = deps.log ?? ((line: string) => console.error(line));
  log(handoffLogLine(entry));
  await appendEventLog(deps.directory, {
    kind: "handoff",
    ...(entry.ownerPrincipal ? { ownerPrincipal: entry.ownerPrincipal } : {}),
    browserId: entry.clientInstanceId,
    routineId: entry.routineId ?? "",
    site: siteOf(entry.url),
    title: scrubSecretText(entry.routineTitle ?? entry.message).slice(0, 120),
    value: body,
    firedAt: at.toISOString(),
  }).catch(() => undefined);
  await notifyHandoff(entry, at, deps, log);
}

function siteOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
}

function safeLogUrl(raw: string): string {
  try {
    const url = new URL(raw);
    if (url.protocol !== "http:" && url.protocol !== "https:") return "";
    url.username = "";
    url.password = "";
    url.search = "";
    url.hash = "";
    return url.toString().slice(0, 200);
  } catch {
    return scrubSecretText(raw).slice(0, 200);
  }
}

export interface AttentionRuntime {
  queue: AttentionQueue;
  /** The unified wait table this install feeds (handoff kind). */
  waits: WaitRegistry;
  /** Answers an entry for the user (Done, or dismiss): its run resumes. False when unknown. */
  resolve(id: string, answer?: "done" | "cancelled"): boolean;
  sync(): void;
  close(): void;
}

export function installAttention(deps: AttentionRuntimeDeps): AttentionRuntime {
  const waits = new WaitRegistry();
  const queue = new AttentionQueue({
    waits,
    directory: deps.directory,
    ...(deps.ownerForChat ? { ownerForChat: deps.ownerForChat } : {}),
    ...(deps.host ? { host: deps.host } : {}),
    routineFor: (chatId) => {
      const routine = deps.routines().find((item) => item.chatId === chatId);
      return routine ? { routineId: routine.routineId, title: routine.title } : undefined;
    },
    waitingChat: (message) => {
      for (const [chatId, waiting] of deps.waitingChats?.() ?? [])
        if (waiting.message && message.startsWith(waiting.message.slice(0, 200))) return chatId;
      return undefined;
    },
  });
  queue.onRequested((entry) => void pingHandoff(entry, deps).catch(() => undefined));
  const sync = () => {
    queue.sync(deps.browser.pendingTabs());
  };
  const timer = setInterval(sync, SYNC_MS);
  timer.unref?.();
  sync();
  return {
    queue,
    waits,
    sync,
    resolve: (id, answer = "done") => {
      const entry = queue.get(id);
      if (!entry) return false;
      const sent = deps.browser.answerHandoff(entry.clientInstanceId, entry.tabId, answer);
      if (sent) queue.drop(id);
      return sent;
    },
    close: () => clearInterval(timer),
  };
}
