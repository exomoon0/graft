import { stepTrace, takeActionTiming } from "./native-browser-action-timing.js";
import { settleWithin } from "./settle-within.js";
import { recordStep } from "./evidence/step-record.js";
import { enrichTimeoutResult, progressSteps, retrySafetyFields } from "./code-runtime-progress.js";
import {
  addNote,
  cancelForTab,
  cellResultFields,
  describeCellError,
  interruptCell,
  isSubmitLike,
  restedTabIds,
  takeInternal,
  type CellOutcome,
} from "./code-runtime-cell.js";
import { removeAgentCursor } from "./native-browser-cursor.js";
import type { StepEvent } from "@browserkit/protocol";
import { runEffect, type KernelChecks } from "./kernel.js";
import { cellEffects } from "./code-runtime-effects.js";
import {
  BrowserCodeCancelSchema,
  BrowserCodeReplySchema,
  BrowserCodeRunSchema,
  BrowserCodeStageSchema,
  BrowserStepSchema,
  handoffMeta,
  type BrowserCodeRun,
  type BrowserCodeStage,
  type BrowserStep,
  type BrowserTargetKey,
  type HandoffMeta,
} from "@browserkit/protocol";
import { errorCode, targetIdentity } from "./native-browser-common.js";
import { bindRealmSocket, handleRealmFrame, realmLinked, toRealm } from "./code-realm-link.js";
import { parseInOffscreen } from "./native-browser-google.js";
import { stepFailure } from "./code-step-errors.js";
import { mayHaveLanded, refusedEffect, sentActionEffect } from "./native-browser-effect.js";
import { jobs } from "./code-runtime-jobs.js";
import { finishJob, cancelJobs, loseJob } from "./code-runtime-job-control.js";
import { executeLocalBrowserStep } from "./native-browser-executor.js";
import { noteIsolatedBridgeSocket } from "./native-browser-isolated-contexts.js";
import { agentTypedIn, noteAgentText } from "./native-browser-password-lock.js";
import { scrubError } from "./native-browser-secrets.js";
import { releaseCall, releaseStep, sealCallResult, sealStepResult } from "./code-runtime-seal.js";
import { browserRun, browserSessionOwner } from "./native-browser-session.js";
import { sendToBridge as send } from "./code-runtime-socket.js";
import { currentInventoryTabs } from "./native-inventory-client.js";
import { notePreviewActivity } from "./native-browser-preview.js";
import {
  captureTypedPassword,
  failedSave,
  finishVaultCapture,
  VAULT_PENDING,
  MANAGER_DID_NOT_SAVE,
  retryVaultSave,
  SAVE_IN_CHROME,
  SAVED_AFTER_UNLOCK,
  unlockToSave,
  UNSAVED_LOGIN_NOTE,
  UNSAVED_LOGIN_SAVED,
  VAULT_SAVED,
  vaultCandidate,
} from "./native-browser-vault.js";
import {
  NO_RULES,
  assertAllowed,
  hopCheck,
  combinedRules,
  guardTab,
  releaseTabs,
  type SiteRules,
} from "./native-browser-site-rules.js";
import { answeredHandoff, handleHandoffAnswer, handOffToUser } from "./native-browser-handoff.js";
import { engineDebug } from "./native-debug-log.js";
import { presentBrowserTask, presentsBrowserTask } from "./native-browser-layout.js";
import { engineConfig } from "./engine-config.js";
import { agentTabSummary, keepStepsTabs, unusedAgentTabs } from "./native-browser-tab-cleanup.js";
import { closedTabsNote } from "./native-browser-tab-ownership.js";
import { setOwnerTitle } from "./native-browser-owner.js";
import type { BrowserIdentity } from "./native-worker-identity.js";
import { uploadPaths } from "./code-upload-paths.js";
import { recorderOf } from "./native-browser-network.js";
import { stepWriteNote } from "./write-requests.js";

const MAX_STEPS = 1000;
const MAX_TRACE = 256;

export interface Cell {
  run: BrowserCodeRun;
  socket: WebSocket;
  identity: BrowserIdentity;
  operationId: string;
  allowed: Map<string, BrowserTargetKey>;
  opened: Map<string, BrowserTargetKey>;
  steps: Record<string, unknown>[];
  /** Finished steps, shared by the model line, the timeline and the ledger. */
  events: StepEvent[];
  count: number;
  calls: Map<string, { resolve: (value: unknown) => void; reject: (error: Error) => void }>;
  sequence: number;
  progressTimer: ReturnType<typeof setTimeout> | undefined;
  waitingForUser: boolean;
  done: boolean;
  /** Sites the machine says are off limits for this cell, asked once. */
  siteRules?: Promise<SiteRules>;
  /** Tabs holding a block rule for this cell, lifted when it finishes. */
  guarded: Set<number>;
  /** Popup count when the cell started, so its tab line says what this cell parked. */
  popupsAtStart: number;
  /** When the cell began; its result carries the total ms. */
  startedAt?: number;
}
const cells = new Map<string, Cell>();

/** Handles browser.code.* frames from Core. Returns false for anything else. */
export function handleBrowserCodeMessage(
  identity: BrowserIdentity,
  socket: WebSocket,
  candidate: unknown,
): boolean {
  bindRealmSocket(socket);
  // Code cells enter here, not via the executor pump: isolated-context browser-level calls
  // delegate to the bridge over this socket, so it is noted on every code frame too.
  noteIsolatedBridgeSocket(socket);
  if (handleRealmFrame(socket, candidate, realmEvent)) return true;
  if (handleHandoffAnswer(candidate)) return true;
  const run = BrowserCodeRunSchema.safeParse(candidate);
  if (run.success) {
    void startCell(identity, socket, run.data);
    return true;
  }
  const reply = BrowserCodeReplySchema.safeParse(candidate);
  if (reply.success) {
    const owner = cells.get(reply.data.cellId) ?? jobs.get(reply.data.cellId);
    const waiter = owner?.calls.get(reply.data.callId);
    owner?.calls.delete(reply.data.callId);
    if (reply.data.error !== undefined) waiter?.reject(new Error(reply.data.error));
    else waiter?.resolve(reply.data.value);
    return true;
  }
  const cancel = BrowserCodeCancelSchema.safeParse(candidate);
  if (cancel.success) {
    const cell = cells.get(cancel.data.cellId);
    const reset = cancel.data.reset === true;
    if (!cell) return true;
    if (reset) {
      void resetRealm(cell.run.chatId);
      finish(cell, {
        output: "",
        error: "RUN_RESET: browser workflow cancelled; runtime reset",
        reset: true,
      });
    } else interruptCell(cell.run.chatId, cell.run.cellId);
    return true;
  }
  return false;
}

/** The pill's ■ on a tab: abort the cell driving it (see cancelForTab). */
export function cancelCellForTab(tabId: number): boolean {
  return cancelForTab(cells.values(), jobs.values(), tabId, interruptCell, cancelJobs);
}

/** A dropped link reconnected: running cells and jobs answer on the new socket. */
export function rebindBrowserCodeSocket(socket: WebSocket): void {
  bindRealmSocket(socket);
  for (const cell of cells.values()) cell.socket = socket;
  for (const job of jobs.values()) if (job.status === "running") job.socket = socket;
}

// The realm host's reset handler answers at once. No answer for this long means the realms'
// thread is blocked (a synchronous loop in some realm); every chat in it is already stuck.
const RESET_ANSWER_MS = 15_000;

/**
 * Drops one chat's REPL realm (session closed or runtime reset). The local Graft process hosts a
 * realm per chat, and its `reset` handler removes only this chat's realms. A host that is merely
 * busy still answers, and the other chats keep running. Only a host that cannot answer for
 * RESET_ANSWER_MS is restarted: its thread is blocked by a synchronous loop, so every chat in it
 * is already stuck, and restarting it is the only way to get any chat working again.
 */
export async function resetRealm(chatId: string): Promise<void> {
  cancelJobs(chatId);
  if (!realmLinked()) return;
  const answered = await Promise.race([
    toRealm({ kind: "reset", chatId }).then(
      () => true,
      // No host listening: nothing is hung, so nothing to restart.
      () => true,
    ),
    new Promise<boolean>((done) => setTimeout(done, RESET_ANSWER_MS, false)),
  ]);
  if (!answered) await toRealm({ kind: "restart" }).catch(() => undefined);
}

async function startCell(identity: BrowserIdentity, socket: WebSocket, run: BrowserCodeRun) {
  setOwnerTitle(run.chatId, run.ownerTitle);
  const allowed = new Map(run.targets.map((target) => [targetIdentity(target), target]));
  const cell: Cell = {
    run,
    socket,
    identity,
    operationId: crypto.randomUUID(),
    allowed,
    opened: new Map(),
    guarded: new Set(),
    steps: [],
    events: [],
    count: 0,
    calls: new Map(),
    sequence: 0,
    progressTimer: undefined,
    waitingForUser: false,
    done: false,
    popupsAtStart: agentTabSummary(run.chatId).popups,
  };
  cell.startedAt = Date.now();
  cells.set(run.cellId, cell);
  browserRun(run.chatId, true);
  // The caller's proof the connection carried the run; without it, it fails fast and reconnects.
  sendStage(cell, "received");
  try {
    const result = (await toRealm({
      kind: "cell",
      cellId: run.cellId,
      chatId: run.chatId,
      code: run.code,
      timeoutMs: run.timeoutMs,
      attached: run.targets[0],
    })) as CellOutcome | undefined;
    if (result) await enrichTimeoutResult(cell, result).catch(() => undefined);
    finish(
      cell,
      result ?? {
        output: "",
        error: "INTERNAL: browser runtime did not respond; runtime reset",
        reset: true,
      },
    );
  } catch (error) {
    finish(cell, {
      output: "",
      error: String(error instanceof Error ? error.message : error),
      reset: true,
    });
  }
}

function finish(cell: Cell, result: CellOutcome): void {
  if (cell.done) return;
  cell.done = true;
  if (cell.progressTimer) clearTimeout(cell.progressTimer);
  // A cell that failed never waits for the hand-offs it started: they end with it.
  if (result.error) endStartedHandoffs(cell.run.cellId);
  finalize(cell, result);
}

/** The writes the cell's tabs sent while it ran, as a short note (empty when none). */
function writesOf(cell: Cell, used: Set<number>): string {
  return stepWriteNote(new Set([...used, ...cell.guarded]), cell.startedAt ?? 0, recorderOf);
}

function finalize(cell: Cell, result: CellOutcome): void {
  if (cells.delete(cell.run.cellId)) browserRun(cell.run.chatId, false);
  // The cell is over: its cursor, glow and pill leave its tabs now. First and failure-isolated,
  // so nothing below throws the teardown away; a tab another live cell drives keeps its own.
  try {
    const others = [
      ...cells.values(),
      ...[...jobs.values()].filter((job) => job.status === "running"),
    ];
    for (const tabId of restedTabIds(cell, others)) {
      try {
        void removeAgentCursor(tabId);
      } catch (error) {
        engineDebug("cursor", "rest-failed", {
          tabId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  } catch (error) {
    engineDebug("cursor", "rest-failed", {
      cellId: cell.run.cellId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
  void releaseTabs(cell.guarded);
  // A failed cell's opened tabs stay with the chat until the normal end-of-run tidy.
  if (result.error) keepStepsTabs(cell.run.chatId, cell.steps);
  for (const waiter of cell.calls.values()) waiter.reject(new Error("Browser cell finished"));
  const used = new Set<number>();
  for (const entry of cell.steps) {
    const target = (entry.action as { target?: { tabId?: unknown } } | undefined)?.target;
    if (typeof target?.tabId === "number") used.add(target.tabId);
  }
  const tabs = currentInventoryTabs();
  const live = new Set(tabs.map((tab) => tab.target.tabId));
  const unused = [...cell.opened.values()].filter(
    (tab) => !used.has(tab.tabId) && live.has(tab.tabId),
  );
  const urlOf = new Map(tabs.map((tab) => [tab.target.tabId, tab.url]));
  const popupsUnused = unusedAgentTabs(cell.run.chatId).filter((tab) => live.has(tab.tabId));
  const note =
    unused.length || popupsUnused.length
      ? `\nNote: ${unused.length + popupsUnused.length} tab${unused.length + popupsUnused.length === 1 ? "" : "s"} you opened were never used (${[
          ...unused.map((tab) => `${tab.tabId} ${urlOf.get(tab.tabId) ?? ""}`),
          ...popupsUnused.map((tab) => `${tab.tabId} ${tab.url}`),
        ].join(", ")}); page.close() or browser.closeTab() closes them.`
      : "";
  const closedNote = closedTabsNote(cell.run.chatId, cell.startedAt ?? 0);
  send(cell.socket, {
    kind: "browser.code.result",
    cellId: cell.run.cellId,
    ...retrySafetyFields(cell.steps, Boolean(result.error)),
    ...cellResultFields(result, note + closedNote + writesOf(cell, used)),
    ...(result.reset ? { reset: true } : {}),
    steps: cell.steps.slice(-MAX_TRACE),
    ms: Math.max(0, Date.now() - (cell.startedAt ?? Date.now())),
    opened: [...cell.opened.values()],
    openedUnused: unused,
    popupsUnused,
    tabStats: (() => {
      const summary = agentTabSummary(cell.run.chatId);
      return { ...summary, popups: Math.max(0, summary.popups - cell.popupsAtStart) };
    })(),
  });
}

// The realm host relays calls from a cell's realm. Only frames on the extension's own link to the
// local Graft process reach this; the answer has the shape the realm's __call expects.
async function realmEvent(message: Record<string, unknown>): Promise<unknown> {
  if (message.kind === "jobDone" || message.kind === "jobLost") {
    (message.kind === "jobDone" ? finishJob : loseJob)(message);
    return { ok: true };
  }
  if (message.kind === "stage") {
    const cell = cells.get(String(message.cellId));
    const stage = BrowserCodeStageSchema.safeParse(message.stage);
    if (cell && stage.success) sendStage(cell, stage.data);
    return { ok: true };
  }
  if (message.kind !== "call") return { error: "UNSUPPORTED: realm event" };
  const cellId = String(message.cellId);
  const cell = cells.get(cellId) ?? jobs.get(cellId);
  if (!cell) return { error: "RUN_RESET: browser cell is no longer active" };
  return serve(cell, message.request).then(
    (value) => ({ value }),
    (error: unknown) => ({ error: describeCellError(error) }),
  );
}

// Non-step requests are kernel effects (code-runtime-effects.ts): the kernel authorizes the tab
// and checks the site each one names before it runs.
const EFFECTS = cellEffects({
  callCore,
  handoff,
  fetchHops: async (cell) => hopCheck(await siteRulesFor(cell)),
});
const CHECKS: KernelChecks<Cell> = {
  authorize: (cell, target) => authorizedTarget(cell, target).tabId,
  guardTab: (cell, tabId) => guardCellTab(cell, tabId),
  guardSite: async (cell, site) => assertAllowed(await siteRulesFor(cell), site),
};

async function serveCall(cell: Cell, raw: Record<string, unknown> | null): Promise<unknown> {
  const value = releaseCall(cell.run.chatId, raw);
  const done = value ? await runEffect(EFFECTS, CHECKS, cell, value) : undefined;
  return sealCallResult(cell.run.chatId, raw, done ? done.value : await callCore(cell, value));
}

function siteRulesFor(cell: Cell): Promise<SiteRules> {
  cell.siteRules ??= callCore(cell, { siteRules: true })
    .catch(() => NO_RULES)
    .then(combinedRules);
  return cell.siteRules;
}

async function guardCellTab(cell: Cell, tabId: number): Promise<void> {
  await guardTab(tabId, await siteRulesFor(cell));
  cell.guarded.add(tabId);
}

/** A step that goes somewhere, or acts in a tab, stays off blocked sites. */
async function enforceSites(cell: Cell, step: BrowserStep): Promise<void> {
  const rules = await siteRulesFor(cell);
  assertAllowed(rules, (step as { url?: unknown }).url);
  const params = step.op === "cdp" && step.method === "Page.navigate" ? step.params : undefined;
  assertAllowed(rules, (params as { url?: unknown } | undefined)?.url); // a raw Page.navigate
  const target = (step as { target?: { tabId?: unknown } }).target;
  if (typeof target?.tabId === "number") await guardCellTab(cell, target.tabId);
}

async function serve(cell: Cell, request: unknown): Promise<unknown> {
  const value = request as Record<string, unknown> | null;
  if (value?.domParse === "google" || value?.domParse === "article" || value?.domParse === "oembed")
    return parseInOffscreen(value);
  if (!value || typeof value.op !== "string") return serveCall(cell, value);
  const internal = takeInternal(value);
  const step = releaseStep(cell.run.chatId, await prepare(cell, value));
  authorize(cell, step);
  await enforceSites(cell, step);
  noteAgentText(step);
  const entry: Record<string, unknown> = {
    index: cell.steps.length,
    action: step,
    disposition: "running",
    tStart: Date.now(),
    ...(internal ? { internal: true } : {}),
  };
  cell.steps.push(entry);
  progress(cell);
  const stepTab = "target" in step ? step.target.tabId : undefined;
  if (stepTab !== undefined) takeActionTiming(stepTab);
  let resultTab: number | undefined;
  if (isSubmitLike(step) && "target" in step) await beforeSubmit(cell, step.target.tabId);
  try {
    const { chatId, toolCallId } = cell.run;
    const ran = executeLocalBrowserStep(cell.identity, chatId, toolCallId, cell.operationId, step);
    const result = await sealStepResult(chatId, step, ran);
    if (result.kind === "tab") {
      await guardCellTab(cell, result.tab.target.tabId);
      const key = targetIdentity(result.tab.target);
      cell.allowed.set(key, result.tab.target);
      cell.opened.set(key, result.tab.target);
    }
    Object.assign(entry, { disposition: "completed", result });
    if ("target" in step) hideTypedPassword(cell, step.target.tabId);
    const tabId = (resultTab =
      result.kind === "tab"
        ? result.tab.target.tabId
        : "target" in step
          ? step.target.tabId
          : undefined);
    if (tabId !== undefined) {
      if (isSubmitLike(step) && "target" in step) await vaultAfterSubmit(cell, step.target, result);
      void notePreviewActivity(cell.run.chatId, tabId);
      // Only work in a tab (not reads) brings its chat and the tab together in Split View.
      if (presentsBrowserTask(step.op) && !("present" in step && step.present === false))
        void presentBrowserTask(cell.run.chatId, tabId);
    }
    recordScreenshot(cell, step, result);
    return result;
  } catch (error) {
    // An input step that did not run is refused, with its code as evidence. One that was sent and
    // then failed or timed out has an unknown effect: report that it may have landed and attach no
    // next-step hint, so the agent does not click or type the same action a second time.
    const effect = INPUT_OPS.has(step.op)
      ? mayHaveLanded(errorCode(error))
        ? sentActionEffect(errorCode(error))
        : refusedEffect(errorCode(error))
      : undefined;
    Object.assign(entry, {
      disposition: "failed",
      code: describeCellError(error),
      ...(effect ? { effect: effect.effect, evidence: effect.evidence } : {}),
    });
    throw await scrubError(await stepFailure(step, error));
  } finally {
    entry.tEnd = Date.now();
    entry.ms = Math.max(0, Number(entry.tEnd) - Number(entry.tStart ?? entry.tEnd));
    const tabId = resultTab ?? stepTab;
    if (tabId !== undefined)
      Object.assign(entry, await stepTrace(tabId, INPUT_OPS.has(step.op)).catch(() => ({})));
    recordStep(cell.events, {
      cellId: cell.run.cellId,
      chatId: cell.run.chatId,
      index: typeof entry.index === "number" ? entry.index : cell.events.length,
      step,
      entry,
    });
    progress(cell);
  }
}

/** Keeps a password a person typed, so the run can tell whether Chrome saved it. */
async function beforeSubmit(_cell: Cell, tabId: number): Promise<void> {
  // Probing attaches the debugger, which costs a click its popup: skip tabs the agent typed nothing
  // in (a person's login during a hand-off is caught by the hand-off itself).
  if (agentTypedIn(tabId) && !vaultCandidate(tabId))
    await captureTypedPassword(tabId).catch(() => undefined);
  // Keyboard typing carries the value in its step; the trace never keeps a password.
  hideTypedPassword(_cell, tabId);
}

/**
 * Replaces the password a step typed (fill, keyboard.type, pressSequentially, paste) with a marker
 * in the trace. The value is learned when the submit probes the form, so this runs over the steps
 * already recorded, not only the current one.
 */
function hideTypedPassword(cell: Cell, tabId: number): void {
  const secret = vaultCandidate(tabId)?.password;
  if (!secret) return;
  const holds = (text: string) => text === secret || (secret.length >= 4 && text.includes(secret));
  for (const entry of cell.steps) {
    if (entry.disposition === "running") continue;
    const action = entry.action as Record<string, unknown> | undefined;
    if (!action) continue;
    for (const field of ["value", "keys", "text"])
      if (typeof action[field] === "string" && holds(action[field]))
        action[field] = "[hidden password]";
  }
}

/**
 * Saves a login the agent typed once its form went through. The capture waits for the page's own
 * answer (a form that stays a few seconds before it moves still counts), because the host call
 * that saves belongs to this cell: returning first and saving later lost slow successes when the
 * cell was already gone. When no password manager took it, only Chrome's own "Save password?"
 * prompt can keep it, and agent code cannot click browser UI, so the kernel asks the user itself
 * and no model can skip it. With no manager set up the answer is instant: the click waits for the
 * user and its note says how it went.
 */
async function vaultAfterSubmit(
  cell: Cell,
  target: { tabId: number },
  result: unknown,
): Promise<void> {
  if (!vaultCandidate(target.tabId)) return;
  const outcome = await finishVaultCapture(target.tabId, (request) =>
    callCore(cell, request),
  ).catch(() => undefined);
  engineDebug("vault", "after-submit-outcome", { tab: target.tabId, outcome });
  if (outcome === "saved") return addNote(result, VAULT_SAVED);
  if (outcome === "pending") return addNote(result, VAULT_PENDING);
  if (outcome === "failed") return addNote(result, await askToUnlock(cell, target));
  if (outcome !== "unsaved") return;
  // Wait at most 20s for Chrome's save prompt so an away user does not hold the run until timeout.
  await handoff(cell, { target, message: SAVE_IN_CHROME, start: true }).catch(() => undefined);
  const run = startedHandoffs.get(target.tabId)?.run;
  const asked = run ? await settleWithin(run, SAVE_PROMPT_WAIT_MS) : "failed";
  if (asked !== "done") startedHandoffs.delete(target.tabId);
  addNote(result, asked === "done" ? UNSAVED_LOGIN_SAVED : UNSAVED_LOGIN_NOTE);
}
const SAVE_PROMPT_WAIT_MS = 20_000;

/**
 * The password manager is set up but could not save (locked, or its CLI did not answer). Chrome's
 * prompt is off while a manager is set up, so the login would be lost: the kernel asks the user to
 * unlock it and saves it again on Done.
 */
async function askToUnlock(cell: Cell, target: { tabId: number }): Promise<string> {
  const provider = failedSave(target.tabId);
  engineDebug("vault", "ask-unlock", { tab: target.tabId, provider });
  if (!provider) return MANAGER_DID_NOT_SAVE;
  const asked = await handoff(cell, { target, message: unlockToSave(provider) }).catch(
    () => "cancelled",
  );
  if (asked !== "done") return MANAGER_DID_NOT_SAVE;
  const saved = await retryVaultSave(target.tabId, (request) => callCore(cell, request));
  return saved ? SAVED_AFTER_UNLOCK : MANAGER_DID_NOT_SAVE;
}

/**
 * A login the user finished themselves during a hand-off (the agent asked them to sign in) is
 * saved like one the agent made; with no manager, Chrome's own prompt already asked them.
 */
async function saveUserLogin(cell: Cell, target: { tabId: number }): Promise<void> {
  if (vaultCandidate(target.tabId)?.source !== "user") return;
  const outcome = await finishVaultCapture(target.tabId, (request) =>
    callCore(cell, request),
  ).catch(() => undefined);
  if (outcome === "failed") await askToUnlock(cell, target);
}

// Steps whose trace entries carry input timing, pixel ratio included.
const INPUT_OPS = new Set([
  "click",
  "hold",
  "fill",
  "press",
  "scroll",
  "navigate",
  "openTab",
  "pointer",
  "keys",
]);

// A hand-off started ahead ({start}: before a click that opens a passkey, 2FA or payment prompt
// the page then blocks on) keeps waiting after its cell; the next bu.handoff on the tab waits for it.
const startedHandoffs = new Map<
  number,
  {
    token: object;
    run: Promise<"done" | "cancelled">;
    cellId: string;
    protect: { meta: HandoffMeta; field?: unknown };
  }
>();
// A started hand-off nobody waits for ends on its own after this long.
const STARTED_LIMIT_MS = 10 * 60_000;

function endStartedHandoffs(cellId: string): void {
  for (const [tabId, started] of startedHandoffs)
    if (started.cellId === cellId) startedHandoffs.delete(tabId);
}

async function handoff(cell: Cell, request: object): Promise<unknown> {
  const { message, start, cancel, spotlight, field } = request as {
    message?: unknown;
    field?: unknown;
    start?: unknown;
    cancel?: unknown;
    spotlight?: { x: number; y: number; width: number; height: number };
  };
  const meta = handoffMeta(request);
  const target = authorizedTarget(cell, (request as { target?: unknown }).target);
  const pending = startedHandoffs.get(target.tabId);
  if (cancel === true) {
    startedHandoffs.delete(target.tabId);
    return { cancelled: Boolean(pending) };
  }
  if (pending && start !== true)
    return waitForStarted(cell, target.tabId, pending.run, pending.protect);
  const protect = { meta, ...(field !== undefined ? { field } : {}) };
  void notePreviewActivity(cell.run.chatId, target.tabId);
  // The user needs to see the tab: pair it beside its Chat in Split View, whatever the view setting.
  void presentBrowserTask(cell.run.chatId, target.tabId, true);
  const text = String(message ?? "").slice(0, 500) || "Please take over, then click Done.";
  const entry: Record<string, unknown> = {
    index: cell.steps.length,
    action: {
      op: "handoff",
      message: text,
      target,
      ...(start === true ? { start: true } : {}),
      ...meta,
    },
    disposition: "running",
  };
  cell.steps.push(entry);
  const box = spotlight && Number.isFinite(spotlight.x) ? spotlight : undefined;
  if (start === true) {
    const token = {};
    const run = handOffToUser(
      target.tabId,
      text,
      () => startedHandoffs.get(target.tabId)?.token === token,
      box,
      meta,
    );
    startedHandoffs.set(target.tabId, { token, run, cellId: cell.run.cellId, protect });
    setTimeout(() => {
      if (startedHandoffs.get(target.tabId)?.token === token) startedHandoffs.delete(target.tabId);
    }, STARTED_LIMIT_MS);
    void run.then(
      (outcome) =>
        Object.assign(entry, { disposition: outcome === "done" ? "completed" : "failed" }),
      (error: unknown) =>
        Object.assign(entry, { disposition: "failed", code: describeCellError(error) }),
    );
    return { started: true };
  }
  setWaiting(cell, true);
  try {
    const outcome = await handOffToUser(target.tabId, text, () => !cell.done, box, meta);
    Object.assign(entry, { disposition: outcome === "done" ? "completed" : "failed" });
    // The user already answered: a detached debugger while saving their login never fails it.
    if (outcome === "done") await saveUserLogin(cell, target).catch(() => undefined);
    return await answeredHandoff(target.tabId, outcome, protect);
  } catch (error) {
    Object.assign(entry, { disposition: "failed", code: describeCellError(error) });
    throw error;
  } finally {
    setWaiting(cell, false);
  }
}

async function waitForStarted(
  cell: Cell,
  tabId: number,
  run: Promise<"done" | "cancelled">,
  protect: { meta: HandoffMeta; field?: unknown },
): Promise<"done" | "cancelled" | { answer: string }> {
  setWaiting(cell, true);
  try {
    const outcome = await run;
    if (outcome === "done") await saveUserLogin(cell, { tabId });
    return await answeredHandoff(tabId, outcome, protect);
  } finally {
    setWaiting(cell, false);
    if (startedHandoffs.get(tabId)?.run === run) startedHandoffs.delete(tabId);
  }
}

/** A target from a local request, held to the same ownership rules as browser steps. */
function authorizedTarget(cell: Cell, target: unknown): BrowserTargetKey {
  const parsed = BrowserStepSchema.safeParse({ op: "observe", kind: "semantic", target });
  if (!parsed.success || parsed.data.op !== "observe") throw new Error("INVALID_TARGET");
  authorize(cell, parsed.data);
  return parsed.data.target;
}

/** One line saying how far the cell got; Core names it if the deadline fires. */
function sendStage(cell: Cell, stage: BrowserCodeStage): void {
  if (cell.done) return;
  send(cell.socket, {
    kind: "browser.code.progress",
    cellId: cell.run.cellId,
    steps: progressSteps(cell.steps, MAX_TRACE),
    stage,
  });
}

// Sent at once rather than throttled: Core pauses or restarts the cell deadline on it.
function setWaiting(cell: Cell, waiting: boolean): void {
  cell.waitingForUser = waiting;
  if (cell.done) return;
  send(cell.socket, {
    kind: "browser.code.progress",
    cellId: cell.run.cellId,
    steps: progressSteps(cell.steps, MAX_TRACE),
    waitingForUser: waiting,
  });
}

async function prepare(cell: Cell, value: Record<string, unknown>): Promise<BrowserStep> {
  if (++cell.count > MAX_STEPS)
    throw new Error(
      `INVALID_INPUT: one cell may run ${MAX_STEPS} browser steps; split the work across cells. That is a per-run step cap, not a site problem: tell the user the job is long and carry on in a new step.`,
    );
  if (value.op === "openTab" && !value.clientInstanceId)
    value.clientInstanceId = cell.identity.clientInstanceId;
  // A quiet tab and a cell that named its space are explicit choices and keep them. Anything
  // else leaves the space unset for the tabMode placement in openTab: the user's window and
  // its agent group by default, never a window of its own unless the mode says so.
  if (value.op === "openTab" && value.space === undefined && value.background !== true) {
    if (value.quiet === true) value.space = "window";
    else if (cell.run.space) value.space = cell.run.space;
  }
  if (value.op === "upload" && Array.isArray(value.files))
    value.files = uploadPaths(await callCore(cell, { validateUpload: value.files }));
  const parsed = BrowserStepSchema.safeParse(value);
  if (parsed.success) return parsed.data;
  // The model's arguments did not fit the step: name the field, so it can fix that one.
  const issues = parsed.error.issues
    .map((issue) => (issue.path.length ? `${issue.path.join(".")}: ` : "") + issue.message)
    .join("; ");
  throw new Error(`INVALID_INPUT: ${String(value.op)} ${issues}`.slice(0, 400));
}

function authorize(cell: Cell, step: BrowserStep): void {
  if (step.op === "listTabs" || step.op === "openTab") return;
  const target = step.target;
  if (target.clientInstanceId !== cell.identity.clientInstanceId) throw new Error("TARGET_LOST");
  const key = targetIdentity(target);
  if (cell.allowed.has(key) || browserSessionOwner(target.tabId) === cell.run.chatId) return;
  // Any open tab is the agent's to use, no attaching needed: the first step in it attaches it.
  // A blocked site still answers SITE_BLOCKED (enforceSites runs next).
  if (!currentInventoryTabs().some((tab) => targetIdentity(tab.target) === key))
    throw new Error(`TARGET_LOST: tab ${target.tabId} is not open; browser.tabs() lists open tabs`);
  cell.allowed.set(key, target);
  cell.opened.set(key, target);
}

function recordScreenshot(cell: Cell, step: BrowserStep, result: unknown): void {
  if (step.op !== "cdp" || step.method !== "Page.captureScreenshot") return;
  const data = (result as { data?: { value?: { data?: unknown } } }).data?.value?.data;
  if (typeof data !== "string") return;
  const format = (step.params as { format?: string } | undefined)?.format;
  cell.steps.push({
    result: {
      kind: "screenshot",
      screenshotId: crypto.randomUUID(),
      dataBase64: data,
      mimeType: format === "jpeg" ? "image/jpeg" : format === "webp" ? "image/webp" : "image/png",
    },
  });
}

function callCore(cell: Cell, request: unknown): Promise<unknown> {
  const callId = String(++cell.sequence);
  return new Promise((resolve, reject) => {
    cell.calls.set(callId, { resolve, reject });
    if (
      !send(cell.socket, { kind: "browser.code.call", cellId: cell.run.cellId, callId, request })
    ) {
      cell.calls.delete(callId);
      reject(
        new Error(
          cell.socket.readyState === WebSocket.OPEN
            ? "TOO_LARGE: this call carries over 3.5 MB; split the data into smaller pieces"
            : "BROWSER_OFFLINE",
        ),
      );
    }
  });
}

function progress(cell: Cell): void {
  if (cell.progressTimer) return;
  cell.progressTimer = setTimeout(() => {
    cell.progressTimer = undefined;
    if (cell.done) return;
    send(cell.socket, {
      kind: "browser.code.progress",
      cellId: cell.run.cellId,
      steps: progressSteps(cell.steps, MAX_TRACE),
    });
  }, 150);
}
