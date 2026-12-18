// Durable client-side task journal for remote write handoffs. Every `graft tab send` records an
// intent before the remote request, a definitive result when the remote answers, and
// outcome-unknown when the socket drops or times out after the request may have reached the
// remote. Entries carry only ids, remote name, counts/status, checked-action receipts, live tab
// references and the last verified/uncertain step: no tokens, URLs, titles or note text. A retry
// of the same request id is answered by the remote receipt ledger, never by repeating a write.
import {
  appendFile,
  chmod,
  mkdir,
  open,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { checkedStepStatus, journalEvidenceStatus } from "./receipt-util.js";
import { join } from "node:path";
import {
  CheckedActionReceiptSchema,
  ContinuationStepSchema,
  ContinuationUncertainSchema,
  LiveTabGroupRefSchema,
  LiveTabRefSchema,
  ExecutionReceiptStatusSchema,
  RemoteTaskIndexSchema,
  RemoteTaskJournalEntrySchema,
  RemoteTaskOperationSchema,
  scrubSecretText,
  type CheckedActionExpect,
  type CheckedActionReceipt,
  type ContinuationProfile,
  type ContinuationStep,
  type ContinuationUncertain,
  type LiveTabGroupRef,
  type LiveTabRef,
  type ExecutionReceiptStatus,
  type RemoteTaskIndex,
  type RemoteTaskJournalEntry,
  type RemoteTaskKind,
  type RemoteTaskOperation,
  type RemoteTaskOperationState,
  type RemoteTaskPhase,
} from "@graft/protocol";
import { dataDirectory } from "./client.js";

export type {
  RemoteTaskIndex,
  RemoteTaskJournalEntry,
  RemoteTaskKind,
  RemoteTaskOperation,
  RemoteTaskOperationState,
  RemoteTaskPhase,
};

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
  receiptStatus?: ExecutionReceiptStatus;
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
    status: checkedStepStatus(step.status, receipt),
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

const MAX_RESOLVED_OPERATIONS = 2000;
const UNRESOLVED_STATES = new Set<RemoteTaskOperationState>([
  "prepared",
  "dispatched",
  "outcome_unknown",
]);

const indexQueues = new Map<string, Promise<unknown>>();
function serializeIndex<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const previous = indexQueues.get(key) ?? Promise.resolve();
  const next = previous.then(fn, fn);
  indexQueues.set(
    key,
    next.catch(() => undefined),
  );
  return next;
}

export function remoteTaskIndexPath(dataDir: string = dataDirectory()): string {
  return join(dataDir, "remote-task-index.json");
}

function indexLockPath(dataDir: string): string {
  return join(dataDir, "remote-task-index.lock");
}

function journalUnavailable(error: unknown): Error {
  return new Error(
    `JOURNAL_UNAVAILABLE: the remote task journal could not be persisted or read; failing closed. ${cleanError(error)}`,
    { cause: error },
  );
}

function indexCorrupt(detail: string, cause?: unknown): Error {
  return new Error(
    `REMOTE_TASK_INDEX_CORRUPT: the remote task index is unreadable; failing closed. ${cleanError(detail)}`,
    cause === undefined ? undefined : { cause },
  );
}

async function acquireIndexLock(dataDir: string): Promise<() => Promise<void>> {
  const path = indexLockPath(dataDir);
  const deadline = Date.now() + 8_000;
  for (;;) {
    try {
      const handle = await open(path, "wx", 0o600);
      await handle.writeFile(JSON.stringify({ pid: process.pid, at: new Date().toISOString() }));
      await handle.close();
      return () => rm(path, { force: true }).catch(() => undefined);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      try {
        const info = await stat(path);
        if (Date.now() - info.mtimeMs > 15_000) {
          await rm(path, { force: true }).catch(() => undefined);
          continue;
        }
      } catch {
        // The holder released it between our open and stat; retry.
      }
      if (Date.now() > deadline)
        throw new Error("the remote task index lock stayed held by another process", {
          cause: error,
        });
      await new Promise((done) => setTimeout(done, 10 + Math.floor(Math.random() * 20)));
    }
  }
}

async function readIndexFile(dataDir: string): Promise<RemoteTaskIndex> {
  let text: string;
  try {
    text = await readFile(remoteTaskIndexPath(dataDir), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { version: 1, operations: {} };
    throw journalUnavailable(error);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch (error) {
    throw indexCorrupt(error instanceof Error ? error.message : "not valid JSON", error);
  }
  const checked = RemoteTaskIndexSchema.safeParse(parsed);
  if (!checked.success) throw indexCorrupt("schema validation failed");
  return checked.data;
}

function pruneIndex(index: RemoteTaskIndex): void {
  const entries = Object.entries(index.operations);
  if (entries.length <= MAX_RESOLVED_OPERATIONS) return;
  const unresolved = entries.filter(([, op]) => UNRESOLVED_STATES.has(op.state));
  const resolved = entries
    .filter(([, op]) => !UNRESOLVED_STATES.has(op.state))
    .sort((left, right) => right[1].updatedAt.localeCompare(left[1].updatedAt))
    .slice(0, MAX_RESOLVED_OPERATIONS);
  index.operations = Object.fromEntries([...unresolved, ...resolved]);
}

async function writeIndexFile(dataDir: string, index: RemoteTaskIndex): Promise<void> {
  const path = remoteTaskIndexPath(dataDir);
  const temporary = `${path}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`;
  await writeFile(temporary, JSON.stringify(index, null, 2) + "\n", { mode: 0o600 });
  await rename(temporary, path);
  if (process.platform !== "win32") await chmod(path, 0o600).catch(() => undefined);
}

function operationFor(
  event: RemoteTaskEvent,
  state: RemoteTaskOperationState,
  ts: string,
): RemoteTaskOperation {
  const receiptStatus = ExecutionReceiptStatusSchema.safeParse(
    journalEvidenceStatus(event) ?? event.receiptStatus,
  );
  const base = {
    version: 1 as const,
    ts,
    updatedAt: ts,
    taskId: cleanText(event.taskId, 120) ?? "task",
    kind: event.kind,
    remote: cleanText(event.remote, 120) ?? "remote",
    requestId: event.requestId,
    state,
    ...(receiptStatus?.success ? { receiptStatus: receiptStatus.data } : {}),
  };
  try {
    return RemoteTaskOperationSchema.parse({ ...base, ...sanitizeEntryDetails(event) });
  } catch {
    return RemoteTaskOperationSchema.parse({
      ...base,
      ...(event.error ? { error: cleanError(event.error) } : {}),
    });
  }
}

const PHASE_BY_STATE: Record<RemoteTaskOperationState, RemoteTaskPhase | undefined> = {
  prepared: "intent",
  dispatched: undefined,
  confirmed: "result",
  failed_before_dispatch: "result",
  outcome_unknown: "outcome-unknown",
  reconciled: "reconciled",
};

function entryFromOperation(
  operation: RemoteTaskOperation,
  phase: RemoteTaskPhase,
  ts: string,
): RemoteTaskJournalEntry {
  const rest: Record<string, unknown> = { ...operation };
  delete rest.updatedAt;
  delete rest.state;
  delete rest.receiptStatus;
  return RemoteTaskJournalEntrySchema.parse({ ...rest, version: 1, ts, phase });
}

async function appendHistory(dataDir: string, entry: RemoteTaskJournalEntry): Promise<void> {
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  const path = remoteTaskJournalPath(dataDir);
  await appendFile(path, JSON.stringify(entry) + "\n", { mode: 0o600 });
  if (process.platform !== "win32") await chmod(path, 0o600).catch(() => undefined);
}

async function withIndexLock<T>(dataDir: string, fn: () => Promise<T>): Promise<T> {
  return serializeIndex(dataDir, async () => {
    await mkdir(dataDir, { recursive: true, mode: 0o700 });
    const release = await acquireIndexLock(dataDir);
    try {
      return await fn();
    } finally {
      await release();
    }
  });
}

/**
 * Records one durable per-operation state transition in the index and (for intent/result/
 * outcome-unknown/reconciled) appends the secret-free history line. Any persistence failure
 * throws JOURNAL_UNAVAILABLE so callers fail closed instead of dispatching blind.
 */
export async function recordRemoteTaskState(
  event: RemoteTaskEvent,
  state: RemoteTaskOperationState,
  dataDir: string = dataDirectory(),
): Promise<RemoteTaskJournalEntry | undefined> {
  try {
    const checkedStatus = journalEvidenceStatus(event);
    if (state === "confirmed" && checkedStatus && checkedStatus !== "verified")
      state = "outcome_unknown";
    const ts = new Date().toISOString();
    const operation = operationFor(event, state, ts);
    const phase = PHASE_BY_STATE[state];
    const entry = phase ? entryFromOperation(operation, phase, ts) : undefined;
    return await withIndexLock(dataDir, async () => {
      if (entry) await appendHistory(dataDir, entry);
      const index = await readIndexFile(dataDir);
      index.operations[operation.requestId] = operation;
      pruneIndex(index);
      await writeIndexFile(dataDir, index);
      return entry;
    });
  } catch (error) {
    if (
      error instanceof Error &&
      /^(JOURNAL_UNAVAILABLE|REMOTE_TASK_INDEX_CORRUPT):/.test(error.message)
    )
      throw error;
    throw journalUnavailable(error);
  }
}

export async function prepareRemoteTask(
  event: RemoteTaskEvent,
  dataDir: string = dataDirectory(),
): Promise<RemoteTaskJournalEntry | undefined> {
  return recordRemoteTaskState(event, "prepared", dataDir);
}

export async function markRemoteTaskDispatched(
  event: RemoteTaskEvent,
  dataDir: string = dataDirectory(),
): Promise<RemoteTaskJournalEntry | undefined> {
  return recordRemoteTaskState(event, "dispatched", dataDir);
}

export async function completeRemoteTask(
  event: RemoteTaskEvent,
  state: Extract<
    RemoteTaskOperationState,
    "confirmed" | "failed_before_dispatch" | "outcome_unknown" | "reconciled"
  >,
  dataDir: string = dataDirectory(),
): Promise<RemoteTaskJournalEntry | undefined> {
  return recordRemoteTaskState(event, state, dataDir);
}

/** Legacy append API: maps the old phase vocabulary onto the durable operation state index. */
export async function appendRemoteTaskEvent(
  event: RemoteTaskEvent,
  dataDir: string = dataDirectory(),
): Promise<void> {
  const state: RemoteTaskOperationState =
    event.phase === "intent"
      ? "prepared"
      : event.phase === "dispatched"
        ? "dispatched"
        : event.phase === "outcome-unknown"
          ? "outcome_unknown"
          : event.phase === "reconciled"
            ? "reconciled"
            : event.summary?.ok === false
              ? "failed_before_dispatch"
              : "confirmed";
  await recordRemoteTaskState(event, state, dataDir);
}

export async function readRemoteTaskIndex(
  dataDir: string = dataDirectory(),
): Promise<RemoteTaskIndex> {
  return readIndexFile(dataDir);
}

/** Reconciles every unresolved operation for a remote after an explicit outcome inspection. */
export async function reconcileRemoteTasks(
  remote: string,
  dataDir: string = dataDirectory(),
  reason = "outcome inspected",
): Promise<number> {
  try {
    return await withIndexLock(dataDir, async () => {
      const index = await readIndexFile(dataDir);
      const ts = new Date().toISOString();
      let count = 0;
      for (const operation of Object.values(index.operations)) {
        if (operation.remote !== remote || !UNRESOLVED_STATES.has(operation.state)) continue;
        const updated: RemoteTaskOperation = {
          ...operation,
          state: "reconciled",
          updatedAt: ts,
          error: cleanError(reason),
        };
        delete updated.uncertain;
        index.operations[operation.requestId] = updated;
        await appendHistory(dataDir, entryFromOperation(updated, "reconciled", ts));
        count += 1;
      }
      if (count) await writeIndexFile(dataDir, index);
      return count;
    });
  } catch (error) {
    if (
      error instanceof Error &&
      /^(JOURNAL_UNAVAILABLE|REMOTE_TASK_INDEX_CORRUPT):/.test(error.message)
    )
      throw error;
    throw journalUnavailable(error);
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

function fallbackUncertainOperation(
  operation: RemoteTaskOperation,
  step: ContinuationStep | undefined,
): ContinuationUncertain {
  const postcondition = step?.postcondition;
  return {
    outcome: "outcome-unknown",
    stepId: step?.id ?? operation.kind,
    reason: operation.error ?? "the previous remote write has an uncertain outcome",
    next: postcondition ? "inspect_postcondition" : "ask_human",
    at: operation.updatedAt,
    ...(postcondition ? { postcondition } : {}),
  };
}

function latestVerifiedStepForRemote(
  operations: readonly RemoteTaskOperation[],
  remote: string,
): ContinuationStep | undefined {
  return operations
    .filter((operation) => operation.remote === remote && operation.lastVerifiedStep)
    .sort((left, right) => left.updatedAt.localeCompare(right.updatedAt))
    .at(-1)?.lastVerifiedStep;
}

/** Unresolved operations for a remote from the durable per-operation index (never only .at(-1)). */
export function replayStateForRemoteIndex(
  index: RemoteTaskIndex,
  remote: string,
): RemoteTaskReplayState {
  const operations = Object.values(index.operations);
  const unresolved = operations
    .filter((operation) => operation.remote === remote && UNRESOLVED_STATES.has(operation.state))
    .sort(
      (left, right) =>
        left.updatedAt.localeCompare(right.updatedAt) || left.ts.localeCompare(right.ts),
    );
  const latest = unresolved.at(-1);
  if (!latest) return { blocked: false };
  const lastVerifiedStep =
    latest.lastVerifiedStep ?? latestVerifiedStepForRemote(operations, remote);
  const uncertain = latest.uncertain ?? fallbackUncertainOperation(latest, lastVerifiedStep);
  return {
    blocked: true,
    requestId: latest.requestId,
    ...(lastVerifiedStep ? { lastVerifiedStep } : {}),
    uncertain,
  };
}

/** True when any per-request operation for a remote is unresolved in the journal entries. */
export function replayStateForRemote(
  entries: readonly RemoteTaskJournalEntry[],
  remote: string,
): RemoteTaskReplayState {
  const relevant = entries.filter((entry) => entry.remote === remote);
  const latestByRequest = new Map<string, RemoteTaskJournalEntry>();
  for (const entry of relevant) latestByRequest.set(entry.requestId, entry);
  const unresolved = [...latestByRequest.values()].filter(
    (entry) =>
      entry.phase === "outcome-unknown" || entry.phase === "intent" || entry.phase === "dispatched",
  );
  const latest = unresolved.at(-1);
  if (!latest) return { blocked: false };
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

function replayError(remote: string, state: RemoteTaskReplayState): Error {
  const next =
    state.uncertain?.next === "inspect_postcondition"
      ? "inspect the postcondition first"
      : "ask the human to confirm the remote result";
  return new Error(
    `OUTCOME_UNKNOWN: the previous write to ${remote} (request ${state.requestId ?? "?"}) ` +
      `has an uncertain outcome; ${next}. Reuse --request-id ${state.requestId ?? "<id>"} for an ` +
      "idempotent receipt replay, or pass --outcome-checked after inspecting.",
  );
}

/** Refuses a blind new write after any unresolved operation; same id or inspection may proceed. */
export function assertRemoteReplayAllowedIndex(input: {
  index: RemoteTaskIndex;
  remote: string;
  requestId?: string;
  outcomeChecked?: boolean;
}): RemoteTaskReplayState {
  const state = replayStateForRemoteIndex(input.index, input.remote);
  if (!state.blocked) return state;
  const unresolved = Object.values(input.index.operations).filter(
    (operation) => operation.remote === input.remote && UNRESOLVED_STATES.has(operation.state),
  );
  if (input.requestId && unresolved.some((operation) => operation.requestId === input.requestId))
    return state;
  if (input.outcomeChecked) return state;
  throw replayError(input.remote, state);
}

/** Entries-only replay guard kept for compatibility; scans every request, not just the last. */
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
  const unresolved = input.entries.filter(
    (entry) =>
      entry.remote === input.remote &&
      (entry.phase === "outcome-unknown" ||
        entry.phase === "intent" ||
        entry.phase === "dispatched"),
  );
  if (input.requestId && unresolved.some((entry) => entry.requestId === input.requestId))
    return state;
  throw replayError(input.remote, state);
}

export function findRemoteTaskOperation(
  index: RemoteTaskIndex,
  requestId: string,
): RemoteTaskOperation | undefined {
  return index.operations[requestId];
}

export function priorVerifiedStepForTask(
  index: RemoteTaskIndex,
  taskId: string,
): ContinuationStep | undefined {
  return Object.values(index.operations)
    .filter((operation) => operation.taskId === taskId && operation.lastVerifiedStep)
    .sort((left, right) => left.updatedAt.localeCompare(right.updatedAt))
    .at(-1)?.lastVerifiedStep;
}
