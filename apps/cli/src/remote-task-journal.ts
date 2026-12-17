// Durable client-side task journal for remote write handoffs. Every `graft tab send` records an
// intent before the remote request, a definitive result when the remote answers, and
// outcome-unknown when the socket drops or times out after the request may have reached the
// remote. Entries carry only ids, remote name, counts/status, checked-action receipts, live tab
// references and the last verified/uncertain step: no tokens, URLs, titles or note text. A retry
// of the same request id is answered by the remote receipt ledger, never by repeating a write.
import { appendFile, chmod, mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  CheckedActionReceiptSchema,
  ContinuationStepSchema,
  ContinuationUncertainSchema,
  LiveTabGroupRefSchema,
  LiveTabRefSchema,
  RemoteTaskJournalEntrySchema,
  scrubSecretText,
  type CheckedActionExpect,
  type CheckedActionReceipt,
  type ContinuationProfile,
  type ContinuationStep,
  type ContinuationUncertain,
  type LiveTabGroupRef,
  type LiveTabRef,
  type RemoteTaskJournalEntry,
  type RemoteTaskKind,
  type RemoteTaskPhase,
} from "@graft/protocol";
import { dataDirectory } from "./client.js";

export type { RemoteTaskJournalEntry, RemoteTaskKind, RemoteTaskPhase };

export interface RemoteTaskEvent {
  taskId: string;
  kind: RemoteTaskKind;
  phase: RemoteTaskPhase;
  remote: string;
  requestId: string;
  host?: string;
  profile?: ContinuationProfile;
  summary?: Record<string, number | boolean | string>;
  error?: string;
  actionReceipt?: CheckedActionReceipt;
  lastVerifiedStep?: ContinuationStep;
  uncertain?: ContinuationUncertain;
  liveTabs?: LiveTabRef[];
  liveGroups?: LiveTabGroupRef[];
}

export interface RemoteTaskReplayState {
  blocked: boolean;
  requestId?: string;
  lastVerifiedStep?: ContinuationStep;
  uncertain?: ContinuationUncertain;
}

export function remoteTaskJournalPath(dataDir: string = dataDirectory()): string {
  return join(dataDir, "remote-task-journal.jsonl");
}

function cleanError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return scrubSecretText(message).replace(/\s+/g, " ").trim().slice(0, 300);
}

function cleanText(value: unknown, max: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = scrubSecretText(value).replace(/\s+/g, " ").trim().slice(0, max);
  return text || undefined;
}

const EXPECT_KINDS = new Set(["visible", "hidden", "text", "url"]);

function expectKind(raw: Record<string, unknown>): CheckedActionExpect["kind"] | undefined {
  const kind = typeof raw.kind === "string" ? raw.kind : "";
  return EXPECT_KINDS.has(kind) ? (kind as CheckedActionExpect["kind"]) : undefined;
}

function validExpectFields(
  kind: string,
  selector: string | undefined,
  contains: string | undefined,
): boolean {
  if (kind !== "url" && !selector) return false;
  return (kind !== "text" && kind !== "url") || Boolean(contains);
}

function sanitizeExpect(value: unknown): CheckedActionExpect | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  const kind = expectKind(raw);
  if (!kind) return undefined;
  const selector = cleanText(raw.selector, 300);
  const contains = cleanText(raw.contains, 1000);
  if (!validExpectFields(kind, selector, contains)) return undefined;
  return {
    kind,
    ...(selector ? { selector } : {}),
    ...(contains ? { contains } : {}),
    ...(raw.exact === true ? { exact: true } : {}),
  };
}

function sanitizeReceipt(value: unknown): CheckedActionReceipt | undefined {
  const parsed = CheckedActionReceiptSchema.safeParse(value);
  if (!parsed.success) return undefined;
  const receipt = parsed.data;
  const next = cleanText(receipt.next, 500);
  // The journal keeps the receipt verdict, never a page-text delta that may hold private data.
  const rest: Record<string, unknown> = { ...receipt };
  delete rest.delta;
  return CheckedActionReceiptSchema.parse({
    ...rest,
    ...(next ? { next } : {}),
  });
}

function sanitizeStep(value: unknown): ContinuationStep | undefined {
  const parsed = ContinuationStepSchema.safeParse(value);
  if (!parsed.success) return undefined;
  const step = parsed.data;
  const receipt = step.receipt ? sanitizeReceipt(step.receipt) : undefined;
  const postcondition = step.postcondition ? sanitizeExpect(step.postcondition) : undefined;
  return ContinuationStepSchema.parse({
    id: cleanText(step.id, 80) ?? "step",
    ...(step.action ? { action: step.action } : {}),
    ...(step.idempotent !== undefined ? { idempotent: step.idempotent } : {}),
    status: step.status,
    ...(receipt ? { receipt } : {}),
    ...(postcondition ? { postcondition } : {}),
    ...(cleanText(step.at, 60) ? { at: cleanText(step.at, 60) } : {}),
  });
}

function sanitizeUncertain(value: unknown): ContinuationUncertain | undefined {
  const parsed = ContinuationUncertainSchema.safeParse(value);
  if (!parsed.success) return undefined;
  const uncertain = parsed.data;
  const receipt = uncertain.receipt ? sanitizeReceipt(uncertain.receipt) : undefined;
  const postcondition = uncertain.postcondition
    ? sanitizeExpect(uncertain.postcondition)
    : undefined;
  return ContinuationUncertainSchema.parse({
    outcome: "outcome-unknown",
    stepId: cleanText(uncertain.stepId, 80) ?? "remote-write",
    reason: cleanText(uncertain.reason, 300) ?? "remote outcome unknown",
    next: uncertain.next,
    ...(receipt ? { receipt } : {}),
    ...(postcondition ? { postcondition } : {}),
    ...(cleanText(uncertain.at, 60) ? { at: cleanText(uncertain.at, 60) } : {}),
  });
}

function sanitizeLiveTab(value: unknown): LiveTabRef | undefined {
  const parsed = LiveTabRefSchema.safeParse(value);
  if (!parsed.success) return undefined;
  const tab = parsed.data;
  return LiveTabRefSchema.parse({
    host: cleanText(tab.host, 120) ?? "host",
    profile: {
      id: cleanText(tab.profile.id, 100) ?? "profile",
      ...(cleanText(tab.profile.name, 80) ? { name: cleanText(tab.profile.name, 80) } : {}),
    },
    tabId: tab.tabId,
    ...(tab.groupId !== undefined ? { groupId: tab.groupId } : {}),
  });
}

function sanitizeLiveGroup(value: unknown): LiveTabGroupRef | undefined {
  const parsed = LiveTabGroupRefSchema.safeParse(value);
  if (!parsed.success) return undefined;
  const group = parsed.data;
  const tabs = group.tabs.map(sanitizeLiveTab).filter((tab): tab is LiveTabRef => Boolean(tab));
  return LiveTabGroupRefSchema.parse({
    host: cleanText(group.host, 120) ?? "host",
    profile: {
      id: cleanText(group.profile.id, 100) ?? "profile",
      ...(cleanText(group.profile.name, 80) ? { name: cleanText(group.profile.name, 80) } : {}),
    },
    groupId: group.groupId,
    tabs,
  });
}

function sanitizeSummary(
  summary: Record<string, number | boolean | string> | undefined,
): Record<string, number | boolean | string> | undefined {
  if (!summary) return undefined;
  return Object.fromEntries(
    Object.entries(summary).map(([key, value]) => [
      cleanText(key, 60) ?? "field",
      typeof value === "string" ? (cleanText(value, 120) ?? "") : value,
    ]),
  );
}

function sanitizeProfile(
  profile: ContinuationProfile | undefined,
): ContinuationProfile | undefined {
  if (!profile) return undefined;
  const name = cleanText(profile.name, 80);
  return {
    id: cleanText(profile.id, 100) ?? "profile",
    ...(name ? { name } : {}),
  };
}

function sanitizeEntryCore(event: RemoteTaskEvent): Record<string, unknown> {
  const host = cleanText(event.host, 120);
  const profile = sanitizeProfile(event.profile);
  const summary = sanitizeSummary(event.summary);
  return {
    ...(host ? { host } : {}),
    ...(profile ? { profile } : {}),
    ...(summary ? { summary } : {}),
    ...(event.error ? { error: cleanError(event.error) } : {}),
  };
}

function sanitizeEntryChecks(event: RemoteTaskEvent): Record<string, unknown> {
  const actionReceipt = event.actionReceipt ? sanitizeReceipt(event.actionReceipt) : undefined;
  const lastVerifiedStep = event.lastVerifiedStep
    ? sanitizeStep(event.lastVerifiedStep)
    : undefined;
  const uncertain = event.uncertain ? sanitizeUncertain(event.uncertain) : undefined;
  return {
    ...(actionReceipt ? { actionReceipt } : {}),
    ...(lastVerifiedStep ? { lastVerifiedStep } : {}),
    ...(uncertain ? { uncertain } : {}),
  };
}

function sanitizeEntryRefs(event: RemoteTaskEvent): Record<string, unknown> {
  const liveTabs = event.liveTabs
    ?.map(sanitizeLiveTab)
    .filter((tab): tab is LiveTabRef => Boolean(tab));
  const liveGroups = event.liveGroups
    ?.map(sanitizeLiveGroup)
    .filter((group): group is LiveTabGroupRef => Boolean(group));
  return {
    ...(liveTabs?.length ? { liveTabs } : {}),
    ...(liveGroups?.length ? { liveGroups } : {}),
  };
}

function sanitizeEntryDetails(event: RemoteTaskEvent): Record<string, unknown> {
  return {
    ...sanitizeEntryCore(event),
    ...sanitizeEntryChecks(event),
    ...sanitizeEntryRefs(event),
  };
}

function sanitizeEntry(event: RemoteTaskEvent, ts: string): RemoteTaskJournalEntry {
  return RemoteTaskJournalEntrySchema.parse({
    version: 1,
    ts,
    taskId: cleanText(event.taskId, 120) ?? "task",
    kind: event.kind,
    phase: event.phase,
    remote: cleanText(event.remote, 120) ?? "remote",
    requestId: event.requestId,
    ...sanitizeEntryDetails(event),
  });
}

export async function appendRemoteTaskEvent(
  event: RemoteTaskEvent,
  dataDir: string = dataDirectory(),
): Promise<void> {
  try {
    await mkdir(dataDir, { recursive: true, mode: 0o700 });
    const path = remoteTaskJournalPath(dataDir);
    const ts = new Date().toISOString();
    let entry: RemoteTaskJournalEntry;
    try {
      entry = sanitizeEntry(event, ts);
    } catch {
      entry = RemoteTaskJournalEntrySchema.parse({
        version: 1,
        ts,
        taskId: cleanText(event.taskId, 120) ?? "task",
        kind: event.kind,
        phase: event.phase,
        remote: cleanText(event.remote, 120) ?? "remote",
        requestId: event.requestId,
        ...(event.error ? { error: cleanError(event.error) } : {}),
      });
    }
    await appendFile(path, JSON.stringify(entry) + "\n", { mode: 0o600 });
    if (process.platform !== "win32") await chmod(path, 0o600).catch(() => undefined);
  } catch {
    // A journal failure must never block the user's command or leak a secret.
  }
}

export async function readRemoteTaskJournal(
  limit = 100,
  dataDir: string = dataDirectory(),
): Promise<RemoteTaskJournalEntry[]> {
  let text: string;
  try {
    text = await readFile(remoteTaskJournalPath(dataDir), "utf8");
  } catch {
    return [];
  }
  return text
    .split(/\r?\n/)
    .filter(Boolean)
    .flatMap((line) => {
      try {
        const parsed = RemoteTaskJournalEntrySchema.safeParse(JSON.parse(line));
        return parsed.success ? [parsed.data] : [];
      } catch {
        return [];
      }
    })
    .slice(-Math.max(1, limit));
}

/** Latest journal phase for one task (or request), preserving its last verified step/receipt. */
export function remoteTaskState(
  entries: readonly RemoteTaskJournalEntry[],
  key: { taskId?: string; requestId?: string },
): {
  phase?: RemoteTaskPhase;
  requestId?: string;
  lastVerifiedStep?: ContinuationStep;
  uncertain?: ContinuationUncertain;
  actionReceipt?: CheckedActionReceipt;
} {
  const matching = entries.filter(
    (entry) =>
      (key.taskId === undefined || entry.taskId === key.taskId) &&
      (key.requestId === undefined || entry.requestId === key.requestId),
  );
  const latest = matching.at(-1);
  if (!latest) return {};
  const step = [...matching].reverse().find((entry) => entry.lastVerifiedStep)?.lastVerifiedStep;
  const receipt = [...matching].reverse().find((entry) => entry.actionReceipt)?.actionReceipt;
  return {
    phase: latest.phase,
    requestId: latest.requestId,
    ...(step ? { lastVerifiedStep: step } : {}),
    ...(latest.uncertain ? { uncertain: latest.uncertain } : {}),
    ...(receipt ? { actionReceipt: receipt } : {}),
  };
}

function fallbackUncertain(
  latest: RemoteTaskJournalEntry,
  step: ContinuationStep | undefined,
): ContinuationUncertain {
  const postcondition = step?.postcondition;
  return {
    outcome: "outcome-unknown",
    stepId: step?.id ?? latest.kind,
    reason: latest.error ?? "the previous remote write has an uncertain outcome",
    next: postcondition ? "inspect_postcondition" : "ask_human",
    at: latest.ts,
    ...(postcondition ? { postcondition } : {}),
  };
}

/** True when the latest journal entry for a remote is an unresolved outcome-unknown write. */
export function replayStateForRemote(
  entries: readonly RemoteTaskJournalEntry[],
  remote: string,
): RemoteTaskReplayState {
  const relevant = entries.filter((entry) => entry.remote === remote);
  const latest = relevant.at(-1);
  if (!latest || latest.phase !== "outcome-unknown") return { blocked: false };
  const lastVerifiedStep = [...relevant]
    .reverse()
    .find((entry) => entry.lastVerifiedStep)?.lastVerifiedStep;
  const uncertain = latest.uncertain ?? fallbackUncertain(latest, lastVerifiedStep);
  return {
    blocked: true,
    requestId: latest.requestId,
    ...(lastVerifiedStep ? { lastVerifiedStep } : {}),
    uncertain,
  };
}

/** Refuses a blind new write after outcome-unknown; the same id or an inspected outcome may proceed. */
export function assertRemoteReplayAllowed(input: {
  entries: readonly RemoteTaskJournalEntry[];
  remote: string;
  requestId?: string;
  outcomeChecked?: boolean;
}): RemoteTaskReplayState {
  const state = replayStateForRemote(input.entries, input.remote);
  if (!state.blocked) return state;
  if (input.requestId && input.requestId === state.requestId) return state;
  if (input.outcomeChecked) return state;
  const next =
    state.uncertain?.next === "inspect_postcondition"
      ? "inspect the postcondition first"
      : "ask the human to confirm the remote result";
  throw new Error(
    `OUTCOME_UNKNOWN: the previous write to ${input.remote} (request ${state.requestId ?? "?"}) ` +
      `has an uncertain outcome; ${next}. Reuse --request-id ${state.requestId ?? "<id>"} for an ` +
      "idempotent receipt replay, or pass --outcome-checked after inspecting.",
  );
}
