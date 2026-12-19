import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { WaitRegistry } from "@graft/domain";
import type { CheckoutOrder, HumanRequest } from "@graft/protocol";
import { humanRequestFromEntry } from "./human-request.js";

// "Waiting on you": every chat, routine or scheduled sweep paused on the user (a sign-in, a check,
// a go-ahead), kept by the daemon instead of an opaque error or a silent hang. The browsers report
// each tab's pending hand-off; this queue turns them into entries with a stable id, writes them to
// attention.json (so `graft attention` reads them even while the daemon is busy), clears an entry
// the moment its hand-off ends (the user finished the check, clicked Done, or dismissed it) and,
// once per new entry, tells listeners: the routine hand-off ping and the event log.

export const ATTENTION_FILE = "attention.json";

export interface AttentionEntry {
  id: string;
  state: "waiting";
  message: string;
  /** auth, captcha, cliff-edge, or handoff for a plain hand-off. */
  kind: string;
  since: string;
  tabId: number;
  url: string;
  clientInstanceId: string;
  chatId?: string;
  routineId?: string;
  routineTitle?: string;
  /** Server-attributed event routing only; never supplied by the browser or viewer. */
  ownerPrincipal?: string;
  /** Optional structured checkout summary shown on /approvals. */
  order?: CheckoutOrder;
  /** The previously approved total when this request proposes a changed total. */
  previousTotal?: string;
  /** Browser profile name, when the daemon knows it; the profile id is clientInstanceId. */
  profile?: string;
  /** Owning host name: another host refuses to drive this live tab. */
  host?: string;
  /** Live tab group on the owning host, when the waiting tab belongs to one. */
  groupId?: number;
  groupTitle?: string;
  /** Expected page/account state verified again on hand-back. */
  expected?: { url?: string; origin?: string; account?: string; confirmation?: string };
  /** Cliff-edge commitment label ("Pay $42.10"), when the request carries one. */
  actionLabel?: string;
  /** Request link/request expiry, when the request was created with one. */
  expiresAt?: string;
  /** The one typed request emitted by approvals, NDJSON, MCP and remote-view. */
  request?: HumanRequest;
}

/** A tab's pending hand-off as a browser's inventory reports it. */
export interface PendingTab {
  clientInstanceId: string;
  tabId: number;
  url: string;
  profile?: string | undefined;
  host?: string | undefined;
  groupId?: number | undefined;
  groupTitle?: string | undefined;
  expected?: { url?: string; origin?: string; account?: string; confirmation?: string } | undefined;
  handoff: {
    message: string;
    startedAt: number;
    kind?: string | undefined;
    chatId?: string | undefined;
    order?: CheckoutOrder | undefined;
    previousTotal?: string | undefined;
    actionLabel?: string | undefined;
    expectedAccount?: string | undefined;
    confirmation?: string | undefined;
    expectedUrl?: string | undefined;
    expectedOrigin?: string | undefined;
  };
}

export interface AttentionRoutine {
  routineId: string;
  title: string;
}

export interface AttentionDeps {
  directory: string;
  /** Owning host name stamped on requests so another host refuses to drive its live tab. */
  host?: string;
  /** The routine whose run uses this chat, if any. */
  routineFor?: (chatId: string) => AttentionRoutine | undefined;
  ownerForChat?: (chatId: string) => string | undefined;
  /** A chat's open cell waiting on the user: the chat a tab row does not name. */
  waitingChat?: (message: string) => string | undefined;
  write?: (path: string, text: string) => Promise<void>;
  /** The unified wait table: each entry opens a handoff record, answered through signal(). */
  waits?: WaitRegistry;
}

export function attentionId(
  tab: Pick<PendingTab, "clientInstanceId" | "tabId" | "handoff">,
): string {
  const key = `${tab.clientInstanceId}|${tab.tabId}|${tab.handoff.startedAt}`;
  // 21 chars: stable across surfaces and valid as an opaque remote-view request id (16..64).
  return "w" + createHash("sha256").update(key).digest("hex").slice(0, 20);
}

async function writeAtomic(path: string, text: string): Promise<void> {
  const temporary = `${path}.${process.pid}.tmp`;
  await writeFile(temporary, text, { mode: 0o600 });
  await rename(temporary, path);
}

export class AttentionQueue {
  #entries = new Map<string, AttentionEntry>();
  #listeners = new Set<(entry: AttentionEntry) => void>();
  /** Ids already announced: an entry answered by hand that a browser still reports is not new. */
  #announced = new Set<string>();
  #writing: Promise<unknown> = Promise.resolve();

  constructor(private readonly deps: AttentionDeps) {}

  list(): AttentionEntry[] {
    return [...this.#entries.values()].sort((a, b) => a.since.localeCompare(b.since));
  }

  get(id: string): AttentionEntry | undefined {
    return this.#entries.get(id);
  }

  /** Called once for each entry that newly starts waiting. */
  onRequested(listener: (entry: AttentionEntry) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /** Brings the queue in line with what the browsers report now; returns the new entries. */
  sync(tabs: readonly PendingTab[]): AttentionEntry[] {
    const next = new Map<string, AttentionEntry>();
    const added: AttentionEntry[] = [];
    for (const tab of tabs) {
      const id = attentionId(tab);
      const entry = this.#entries.get(id) ?? this.#entry(id, tab);
      next.set(id, entry);
      if (!this.#entries.has(id)) added.push(entry);
    }
    const changed = added.length > 0 || next.size !== this.#entries.size;
    const departed = [...this.#entries.keys()].filter((id) => !next.has(id));
    this.#entries = next;
    this.#syncWaits(added, departed);
    if (changed) void this.#save();
    const fresh = added.filter((entry) => !this.#announced.has(entry.id));
    for (const entry of fresh) {
      this.#announced.add(entry.id);
      for (const listener of this.#listeners) listener(entry);
    }
    if (this.#announced.size > 500)
      this.#announced = new Set([...this.#announced].filter((id) => next.has(id)));
    return fresh;
  }

  /** Ends an entry by hand (the CLI or the side panel answered it); true when it was waiting. */
  drop(id: string): boolean {
    const had = this.#entries.delete(id);
    if (had) {
      void this.#save();
      void this.deps.waits?.signal(id, { via: "drop" });
    }
    return had;
  }

  /** Mirrors queue membership into the unified wait table (open new, signal departed). */
  #syncWaits(added: readonly AttentionEntry[], departed: readonly string[]): void {
    for (const entry of added)
      this.deps.waits?.open({
        id: entry.id,
        kind: "handoff",
        subjectId: `tab:${entry.clientInstanceId}:${entry.tabId}`,
        createdAt: Date.parse(entry.since),
      });
    for (const id of departed) void this.deps.waits?.signal(id, { via: "sync" });
  }

  #entry(id: string, tab: PendingTab): AttentionEntry {
    const reported = tab.handoff.chatId;
    const chatId = reported ?? this.deps.waitingChat?.(tab.handoff.message);
    // Message matching is a UI hint, never evidence for routing private events.
    const owner = reported ? this.deps.ownerForChat?.(reported) : undefined;
    const routine = chatId ? this.deps.routineFor?.(chatId) : undefined;
    const entry: AttentionEntry = {
      id,
      state: "waiting",
      message: tab.handoff.message.slice(0, 500),
      kind: tab.handoff.kind ?? "handoff",
      since: new Date(tab.handoff.startedAt).toISOString(),
      tabId: tab.tabId,
      url: tab.url.slice(0, 2000),
      clientInstanceId: tab.clientInstanceId,
      ...tabBindingFields(tab, this.deps.host),
      ...chatFields(chatId, routine),
      ...(owner ? { ownerPrincipal: owner } : {}),
      ...orderFields(tab),
      ...handoffExpectationFields(tab),
    };
    entry.request = humanRequestFromEntry(entry);
    return entry;
  }

  #save(): Promise<unknown> {
    const text = JSON.stringify({ version: 1, entries: this.list() }, null, 2) + "\n";
    const path = join(this.deps.directory, ATTENTION_FILE);
    const write = this.deps.write ?? writeAtomic;
    this.#writing = this.#writing
      .then(() => mkdir(this.deps.directory, { recursive: true }))
      .then(() => write(path, text))
      .catch(() => undefined);
    return this.#writing;
  }

  /** Waits for the last write (tests, shutdown). */
  flushed(): Promise<unknown> {
    return this.#writing;
  }
}

function tabBindingFields(
  tab: PendingTab,
  defaultHost: string | undefined,
): Partial<AttentionEntry> {
  const host = tab.host ?? defaultHost;
  const expected = expectedFieldsOf(tab);
  return {
    ...(tab.profile ? { profile: tab.profile } : {}),
    ...(host ? { host } : {}),
    ...(tab.groupId !== undefined ? { groupId: tab.groupId } : {}),
    ...(tab.groupTitle ? { groupTitle: tab.groupTitle.slice(0, 120) } : {}),
    ...(expected ? { expected } : {}),
  };
}

function expectedFieldsOf(tab: PendingTab): AttentionEntry["expected"] | undefined {
  const fields: Array<[string, string | undefined]> = [
    ["url", tab.expected?.url ?? tab.handoff.expectedUrl],
    ["origin", tab.expected?.origin ?? tab.handoff.expectedOrigin],
    ["account", tab.expected?.account ?? tab.handoff.expectedAccount],
    ["confirmation", tab.expected?.confirmation ?? tab.handoff.confirmation],
  ];
  const expected: Record<string, string> = {};
  for (const [key, value] of fields) if (value) expected[key] = value;
  return Object.keys(expected).length ? expected : undefined;
}

function handoffExpectationFields(tab: PendingTab): Partial<AttentionEntry> {
  return {
    ...(tab.handoff.actionLabel ? { actionLabel: tab.handoff.actionLabel.slice(0, 80) } : {}),
  };
}

function chatFields(
  chatId: string | undefined,
  routine: AttentionRoutine | undefined,
): Partial<AttentionEntry> {
  return {
    ...(chatId ? { chatId } : {}),
    ...(routine ? { routineId: routine.routineId, routineTitle: routine.title } : {}),
  };
}

function orderFields(tab: PendingTab): Partial<AttentionEntry> {
  return {
    ...(tab.handoff.order ? { order: tab.handoff.order } : {}),
    ...(tab.handoff.previousTotal ? { previousTotal: tab.handoff.previousTotal } : {}),
  };
}

/** The queue as the daemon last wrote it: `graft attention` with no daemon running reads this. */
export function readAttentionFile(directory: string): AttentionEntry[] {
  try {
    const value = JSON.parse(readFileSync(join(directory, ATTENTION_FILE), "utf8")) as {
      entries?: unknown;
    };
    return Array.isArray(value.entries) ? (value.entries as AttentionEntry[]) : [];
  } catch {
    return [];
  }
}
